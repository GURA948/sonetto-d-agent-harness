"""Bounded parallel README contribution for the isolated Focus Summary workflow."""
import subprocess

import team
import work_item_git
import work_item_permission

SOURCE = 'USAGE.md'


def enabled(task):
    return (team.GROUP == 'gura-v12' and task and task.get('workflow', {}).get('mode') == 'W3'
            and (team.STATE / 'parallel-acceptance').is_file())


def current(root):
    return team.load_optional(root / 'parallel-contribution.json') or {}


def checked_text(content):
    content = content.strip()
    if not content or len(content.encode()) > 1800 or '<' in content or '\0' in content:
        raise RuntimeError('Usage contribution must be bounded plain Markdown')
    return content + '\n'


def integrate(root, workspace, core, plan_base):
    """Join the two exact commits in the core checkout before native QA."""
    def ready():
        entry = current(root)
        issue = entry.get('issue')
        if not issue or work_item_permission.revoked(root, issue):
            return None
        receipt = team.load_optional(root / f'contribution-{issue}.json')
        if not receipt:
            return None
        return receipt if team.http(f'/issues/{issue}')['status'] == 'done' else None

    appendix = team.wait_for(ready, 'authorized usage contribution', seconds=100)
    head = team.git(workspace, 'rev-parse', 'HEAD')
    if head == core:
        team.git(workspace, 'merge', '--no-ff', '-m', 'Integrate approved-scope parallel contributions', appendix['sha'])
        head = team.git(workspace, 'rev-parse', 'HEAD')
    if (team.git(workspace, 'rev-list', '--parents', '-n', '1', head).split() != [head, core, appendix['sha']] or
            sorted(team.git(workspace, 'diff', '--name-only', plan_base, head).splitlines())
            != [SOURCE, 'focus_summary.py']):
        raise RuntimeError('Integrated candidate does not match the selected work items')
    return head, appendix


def usage(repository, sha):
    return checked_text(subprocess.check_output(
        ['git', '-C', str(repository), 'show', f'{sha}:{SOURCE}'], text=True))
