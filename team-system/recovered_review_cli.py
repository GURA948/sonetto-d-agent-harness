#!/usr/bin/env python3
"""Read-only preflight, or one explicit settlement, for a retained original review."""
import argparse
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))

import generation_store
import live_project
import role_profiles


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('project', help='project directory (environments/teams/<group>/projects/<key>)')
    parser.add_argument('issue', help='Paperclip issue id of the retained work order')
    parser.add_argument('--phase', default='initial')
    parser.add_argument('--settle', action='store_true',
                        help='perform the settlement after preflight; default is read-only preflight')
    parser.add_argument('--shallow', action='store_true', help='skip the physical journal inspection')
    args = parser.parse_args()
    project = Path(args.project).resolve(strict=True)
    route = role_profiles.read_route(project)
    task = generation_store.current_task(project)
    root = generation_store.task_root(project, task)
    assignment = json.loads((root / 'plan-initial.json').read_bytes())
    if args.settle:
        approval = live_project.recovered_review(root, route, args.issue, args.phase, assignment, task)
        print(json.dumps({'settled': approval is not None, 'approval': approval}, ensure_ascii=False))
        return 0 if approval is not None else 1
    report = live_project.recovered_review_preflight(root, route, args.issue, args.phase, assignment, task,
                                                     inspect=not args.shallow)
    print(json.dumps(report, ensure_ascii=False))
    return 0 if report.get('ready') else 2


if __name__ == '__main__':
    raise SystemExit(main())
