"""Git boundaries for work items with an explicit, non-overlapping file scope."""
from pathlib import PurePosixPath
import stat
import subprocess

from team import git


def output(workspace, *args):
    return subprocess.check_output(['git', '--literal-pathspecs', '-C', str(workspace), *args])


def provision(repository, workspace, branch, base):
    """Create or reopen a dedicated worktree without pruning sibling registrations."""
    if workspace.is_symlink():
        raise RuntimeError('Work-item checkout cannot be a symbolic link')
    workspace.parent.mkdir(parents=True, exist_ok=True)
    exists = subprocess.run(
        ['git', '-C', str(repository), 'show-ref', '--verify', '--quiet', f'refs/heads/{branch}'],
        check=False,
    ).returncode == 0
    if not workspace.exists():
        args = [str(workspace), branch] if exists else ['-b', branch, str(workspace), base]
        git(repository, 'worktree', 'add', *args)
    if (git(workspace, 'rev-parse', '--show-toplevel') != str(workspace.resolve()) or
            git(workspace, 'rev-parse', '--path-format=absolute', '--git-common-dir') != str((repository / '.git').resolve()) or
            git(workspace, 'symbolic-ref', 'HEAD') != f'refs/heads/{branch}'):
        raise RuntimeError('Unexpected work-item checkout')
    if subprocess.run(['git', '-C', str(workspace), 'merge-base', '--is-ancestor', base, 'HEAD'],
                      check=False).returncode:
        raise RuntimeError('Work-item checkout no longer has its authorized base')


def seal(workspace, base, paths, subject, markers):
    """Create one scoped commit or verify the same commit after a lost response."""
    allowed = set(paths)
    if not allowed or any(not path or not PurePosixPath(path).parts or
                          str(PurePosixPath(path)) != path or PurePosixPath(path).is_absolute() or
                          any(part in ('.git', '..') for part in PurePosixPath(path).parts) for path in allowed):
        raise ValueError('Invalid work-item file scope')
    head = git(workspace, 'rev-parse', 'HEAD')
    changes = output(workspace, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames')
    if head == base:
        changed = set()
        for entry in changes.split(b'\0'):
            if not entry:
                continue
            status, name = entry[:2], entry[3:].decode('utf-8')
            if status not in (b'??', b' M', b'M ', b'MM', b'A ', b'AM') or name not in allowed:
                raise RuntimeError('Unexpected work-item change outside its authorized scope or file state')
            target = workspace / name
            props = target.lstat()
            if not target.resolve().is_relative_to(workspace.resolve()) or not stat.S_ISREG(props.st_mode) or props.st_nlink != 1:
                raise RuntimeError('Work-item output must be a regular file inside its checkout')
            changed.add(name)
        if not changed:
            raise RuntimeError('Work item produced no scoped change')
        output(workspace, 'add', '--', *sorted(changed))
        git(workspace, 'commit', '-m', subject, '-m', '\n'.join(markers))
        head = git(workspace, 'rev-parse', 'HEAD')
    parents = git(workspace, 'rev-list', '--parents', '-n', '1', head).split()
    diff = output(workspace, 'diff', '--no-renames', '--name-status', '-z', base, head).split(b'\0')
    entries = list(zip(diff[0:-1:2], diff[1:-1:2]))
    if (parents != [head, base] or not entries or
            any(status not in (b'A', b'M') or name.decode('utf-8') not in allowed for status, name in entries) or
            output(workspace, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames') or
            not set(markers).issubset(git(workspace, 'log', '-1', '--format=%B').splitlines())):
        raise RuntimeError('Candidate is not a clean scoped commit for this work item')
    for _, name in entries:
        mode = output(workspace, 'ls-tree', '-z', head, '--', name.decode('utf-8')).split(b' ', 1)[0]
        if mode not in (b'100644', b'100755'):
            raise RuntimeError('Candidate includes a non-regular file')
    return head
