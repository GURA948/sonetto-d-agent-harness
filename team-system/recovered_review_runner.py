#!/usr/bin/env python3
"""One-shot opt-in trigger: preflight a retained review and settle it when ready."""
import argparse
from datetime import datetime, timezone
import fcntl
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))

import generation_store
import live_project
import role_profiles


def log(path, entry):
    if not path:
        return
    value = {'time': datetime.now(timezone.utc).isoformat(timespec='seconds'), **entry}
    with open(path, 'a', encoding='utf-8') as stream:
        stream.write(json.dumps(value, ensure_ascii=False) + '\n')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--project', required=True, help='project directory under environments/teams/<group>/projects/<key>')
    parser.add_argument('--issue', required=True, help='Paperclip issue id of the retained work order')
    parser.add_argument('--phase', default='initial')
    parser.add_argument('--log')
    parser.add_argument('--lock')
    parser.add_argument('--check', action='store_true', help='preflight only; never settle')
    parser.add_argument('--shallow', action='store_true', help='skip the physical journal inspection')
    args = parser.parse_args()
    lock_path = args.lock or ((args.log or '/tmp/sonetto-recovered-review') + '.lock')
    lock = open(lock_path, 'a+')
    try:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            log(args.log, {'action': 'skipped', 'reason': 'another run holds the lock', 'issue': args.issue})
            return 0
        project = Path(args.project).resolve(strict=True)
        route = role_profiles.read_route(project)
        task = generation_store.current_task(project)
        root = generation_store.task_root(project, task)
        assignment = json.loads((root / 'plan-initial.json').read_bytes())
        report = live_project.recovered_review_preflight(root, route, args.issue, args.phase, assignment, task,
                                                         inspect=not args.shallow)
        if not report.get('ready'):
            log(args.log, {'action': 'blocked', 'issue': args.issue, 'reasons': report.get('reasons')})
            return 0
        if args.check:
            log(args.log, {'action': 'ready', 'issue': args.issue, 'runId': report.get('runId')})
            return 0
        approval = live_project.recovered_review(root, route, args.issue, args.phase, assignment, task)
        if approval is None:
            log(args.log, {'action': 'skipped', 'reason': 'assignment is no longer current', 'issue': args.issue})
            return 0
        log(args.log, {'action': 'settled', 'issue': args.issue, 'runId': approval.get('runId'),
                       'sha': approval.get('sha'), 'session': approval.get('session')})
        return 0
    except Exception as exc:
        log(args.log, {'action': 'error', 'issue': args.issue, 'error': f'{type(exc).__name__}: {exc}'})
        return 1
    finally:
        fcntl.flock(lock, fcntl.LOCK_UN)
        lock.close()


if __name__ == '__main__':
    raise SystemExit(main())
