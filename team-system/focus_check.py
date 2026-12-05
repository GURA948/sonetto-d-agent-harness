"""Independent black-box acceptance for the bounded Focus Summary project."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import tempfile


REQUESTS = {
    'initial': """Build Focus Summary, a Python 3.10+ standard-library CLI. Run as
python3 focus_summary.py CSV. Input headers must be date,topic,minutes (that order);
UTF-8, optionally with a BOM. Require real ISO calendar dates in YYYY-MM-DD, nonempty
trimmed topics, and positive base-10 integers. Aggregate exact trimmed topic names
and emit a JSON object with integer total_minutes and object by_topic. Empty input
with valid headers returns zeros. Invalid CSV/header/row exits nonzero with a useful
stderr diagnostic, no partial JSON. Use only focus_summary.py.""",
    'day': """Add optional --day YYYY-MM-DD, selecting exactly that date.
Without it preserve the original behavior and output schema. Reject an invalid day
and continue validating every row, even those outside the filter.""",
    'topic': """Add an optional --topic NAME filter using Unicode casefold matching.
Trim the option, reject an empty topic and combine it with --day by intersection.
Preserve each original trimmed topic as its output key and retain all earlier behavior.""",
}
PHASES = tuple(REQUESTS)
SOURCE = 'focus_summary.py'


def isolated(worktree, command, dataset=None):
    bwrap = os.environ['TEAM_BWRAP']
    mounts = ['--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib',
              '--symlink', 'usr/lib64', '/lib64']
    args = ['/usr/bin/prlimit', '--as=268435456', '--cpu=3', '--fsize=131072', '--',
            bwrap, '--unshare-all', '--new-session', '--die-with-parent', '--cap-drop', 'ALL',
            '--clearenv', *mounts, '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
            '--setenv', 'LANG', 'C.UTF-8', '--ro-bind', str(worktree / SOURCE), '/app/focus_summary.py',
            '--chdir', '/app']
    if dataset:
        args += ['--ro-bind', str(dataset), '/input.csv']
    with tempfile.TemporaryFile() as output, tempfile.TemporaryFile() as error:
        proc = subprocess.run(args + ['/usr/bin/python3', '-I', '-B', *command], timeout=8,
                              stdin=subprocess.DEVNULL, stdout=output, stderr=error, env={'PATH': '/usr/bin:/bin'})
        output.seek(0)
        error.seek(0)
        return proc.returncode, output.read(131072), error.read(131072)


def check(worktree, phase):
    worktree = worktree.resolve()
    source = worktree / SOURCE
    if source.is_symlink() or not source.is_file() or source.stat().st_size > 40000:
        raise ValueError('candidate must provide one regular Python program')

    # Mount only that file and independent inputs. The validator remains outside
    # the PID/network namespace and never imports or executes model output itself.
    code = ('import os; from pathlib import Path; '
            'assert not Path("/home").exists() and not Path("/app/.git").exists(); '
            'assert not any("KEY" in k or "TOKEN" in k for k in os.environ); '
            'assert len(Path("/proc/net/dev").read_text().splitlines()) == 3; '
            'assert Path("/proc/net/route").read_text().count("\\n") == 1')
    if isolated(worktree, ['-c', code])[0]:
        raise RuntimeError('sandbox preflight failed')

    sample = ('date,topic,minutes\n2026-11-24,  Coding ,25\n2026-11-25,Coding,15\n'
              '2026-11-24,"Planning, review",10\n2026-11-25,Straße,7\n')
    cases = [
        ('aggregation and BOM', '\ufeff' + sample, [],
         {'total_minutes': 57, 'by_topic': {'Coding': 40, 'Planning, review': 10, 'Straße': 7}}),
        ('empty', 'date,topic,minutes\n', [], {'total_minutes': 0, 'by_topic': {}}),
        ('header', 'date,minutes,topic\n2026-11-24,2,coding\n', [], None),
        ('invalid date', sample + '2026-02-30,Else,7\n', [], None),
        ('non-ISO date spelling', sample + '2026-1-02,Else,7\n', [], None),
        ('negative minutes', sample + '2026-11-25,Else,-7\n', [], None),
        ('nondecimal minutes', sample + '2026-11-25,Else,1_000\n', [], None),
        ('blank topic', sample + '2026-11-25,  ,7\n', [], None),
        ('unterminated CSV quote', sample + '2026-11-25,"Else,7\n', [], None),
        ('extra column', sample + '2026-11-25,Else,7,extra\n', [], None),
    ]
    if PHASES.index(phase) >= PHASES.index('day'):
        cases += [
            ('day filter', sample, ['--day', '2026-11-25'],
             {'total_minutes': 22, 'by_topic': {'Coding': 15, 'Straße': 7}}),
            ('invalid day option', sample, ['--day', '2026-02-30'], None),
            ('filter still validates other dates', sample + '2026-11-23,Else,0\n',
             ['--day', '2026-11-25'], None),
        ]
    if phase == 'topic':
        cases += [
            ('Unicode topic', sample, ['--topic', ' STRASSE '], {'total_minutes': 7, 'by_topic': {'Straße': 7}}),
            ('intersection', sample, ['--day', '2026-11-24', '--topic', 'CODING'],
             {'total_minutes': 25, 'by_topic': {'Coding': 25}}),
            ('blank topic option', sample, ['--topic', '  '], None),
        ]
    passed = []
    with tempfile.TemporaryDirectory() as temp:
        dataset = Path(temp) / 'input.csv'
        for name, content, options, expected in cases:
            dataset.write_text(content, encoding='utf-8')
            status, out, err = isolated(worktree, ['focus_summary.py', '/input.csv', *options], dataset)
            if expected is None:
                valid = status == 2 and not out.strip() and bool(err.strip())
                if not valid:
                    # Permit other documented CLI error codes. Signals, startup
                    # errors, and uncaught tracebacks do not establish validation.
                    valid = status == 1 and not out.strip() and bool(err.strip()) and b'Traceback' not in err
            else:
                try:
                    valid = (status == 0 and not err.strip()
                             and json.dumps(json.loads(out), sort_keys=True) == json.dumps(expected, sort_keys=True))
                except (UnicodeError, ValueError):
                    valid = False
            if not valid or b'Traceback' in err:
                raise RuntimeError(f'{name} failed (exit {status}, stdout={out[:140]!r}, stderr={err[:220]!r})')
            passed.append(name)
    return {'passed': True, 'phase': phase, 'checks': passed, 'isolation': 'bubblewrap network/PID/mount namespaces'}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('worktree', type=Path)
    parser.add_argument('phase', choices=PHASES)
    args = parser.parse_args()
    print(json.dumps(check(args.worktree, args.phase)))
