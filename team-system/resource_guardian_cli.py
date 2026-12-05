#!/usr/bin/env python3
"""Operator CLI for the Resource Guardian P1/P3 seams.

``facts``/``preview``/``cleanup-plan`` are read-only. ``cleanup-apply`` moves
verified, settled process directories into an operator-supplied quarantine.
``cleanup-restore`` returns a specified batch to its original project.
``cleanup-purge`` deletes old batches inside that quarantine.
Exit codes: 0 = report produced, 2 = unconfirmable/stale/blocked, 1 = usage.
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
import resource_guardian  # noqa: E402
import resource_guardian_admission as admission  # noqa: E402
import resource_guardian_cleanup as cleanup  # noqa: E402

OK_STATUS = ('ok', 'preview', 'plan', 'applied', 'empty', 'purged', 'restored', 'degraded', 'unsupported')


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(prog='resource_guardian_cli.py',
                                     description='Resource Guardian facts, preview and quarantine cleanup.')
    commands = parser.add_subparsers(dest='command', required=True)
    for name, help_text in (('facts', 'print generation, task and lease facts'),
                            ('preview', 'print the read-only cleanup preview')):
        command = commands.add_parser(name, help=help_text)
        command.add_argument('project', help='absolute project directory containing product-task.json')
        command.add_argument('--recovery-root', default=None,
                             help='DSH storages root or sonetto_task_recovery unit directory')
    check = commands.add_parser('check', help='sample host resources and print the admission decision')
    check.add_argument('--mount', action='append', default=None)
    check.add_argument('--proc-root', default='/proc',
                       help='directory containing meminfo and mountinfo (tests use a temporary root)')
    plan = commands.add_parser('cleanup-plan', help='build a single-use quarantine plan')
    plan.add_argument('project')
    plan.add_argument('--quarantine', required=True, help='absolute directory outside the project')
    plan.add_argument('--recovery-root', default=None)
    apply = commands.add_parser('cleanup-apply', help='move a verified plan into quarantine')
    apply.add_argument('project')
    apply.add_argument('--quarantine', required=True)
    apply.add_argument('--plan-id', required=True)
    apply.add_argument('--recovery-root', default=None)
    restore = commands.add_parser('cleanup-restore', help='restore one verified quarantine batch')
    restore.add_argument('project', help='original absolute project directory')
    restore.add_argument('--quarantine', required=True, help='original absolute quarantine directory')
    restore.add_argument('--batch', required=True, help='batch directory name from cleanup-apply')
    purge = commands.add_parser('cleanup-purge', help='delete old batches inside quarantine')
    purge.add_argument('--quarantine', required=True)
    purge.add_argument('--older-than-hours', type=float, default=24)
    args = parser.parse_args(argv)
    recovery = getattr(args, 'recovery_root', None) or os.environ.get('SONETTO_RECOVERY_ROOT')
    try:
        if args.command == 'facts':
            result = resource_guardian.collect(args.project, recovery)
        elif args.command == 'preview':
            result = resource_guardian.preview(args.project, recovery)
        elif args.command == 'check':
            result = admission.sample(admission.SystemIo(), tuple(args.mount or ('/',)), args.proc_root)
        elif args.command == 'cleanup-plan':
            result = cleanup.plan(args.project, args.quarantine, recovery)
        elif args.command == 'cleanup-apply':
            result = cleanup.apply(args.project, args.plan_id, args.quarantine, recovery)
        elif args.command == 'cleanup-restore':
            result = cleanup.restore(args.batch, project_root=args.project, quarantine_root=args.quarantine)
        else:
            result = cleanup.purge(args.quarantine, int(max(0.0, args.older_than_hours) * 3600))
    except resource_guardian.Unconfirmable as error:
        result = {'status': 'unconfirmable', 'reason': error.reason, 'detail': error.detail}
    except cleanup.CleanupError as error:
        result = {'status': error.status, 'reason': error.reason, 'detail': error.detail}
    except (OSError, ValueError) as error:
        result = {'status': 'error', 'reason': type(error).__name__, 'detail': str(error)}
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result.get('status') in OK_STATUS else 2


if __name__ == '__main__':
    raise SystemExit(main())
