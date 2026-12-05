"""P3 cleanup contracts: plan, quarantine move, restore and retention purge."""
from __future__ import annotations

import errno
import json
import os
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import resource_guardian  # noqa: E402
import resource_guardian_cleanup as cleanup  # noqa: E402
from test_resource_guardian import add_operation, build_fixture, snapshot, write_json  # noqa: E402

PROTECTED = ('events.jsonl', 'candidate-iss-1.json', 'release-initial.json',
             'actors/dev/rc5/ledger.json', 'turn-iss-1-dev.json')


def protected_hashes(root: Path) -> dict:
    current = snapshot(root)
    return {name: current[str(Path(name))] for name in PROTECTED}


class CleanupTest(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        base = Path(self.temporary.name)
        self.project = base / 'projects' / 'p1'
        self.paths = build_fixture(self.project)
        self.quarantine = base / 'quarantine'
        self.quarantine.mkdir()

    def tearDown(self) -> None:
        self.temporary.cleanup()

    def test_apply_moves_only_the_settled_directory_and_keeps_evidence(self):
        before = protected_hashes(self.project)
        plan = cleanup.plan(self.project, self.quarantine)
        self.assertEqual(plan['status'], 'plan')
        self.assertEqual([row['id'] for row in plan['candidates']],
                         ['dev/req-settled/process-req-settled'])
        result = cleanup.apply(self.project, plan['planId'], self.quarantine)
        self.assertEqual(result['status'], 'applied', result)
        self.assertFalse(self.paths['settled'].exists())
        moved = Path(result['moved'][0]['to'])
        self.assertTrue((moved / 'tmp' / 'payload.bin').is_file())
        manifest = json.loads((Path(result['batch']) / 'manifest.json').read_text(encoding='utf-8'))
        self.assertEqual(manifest['entries'][0]['original'], str(self.paths['settled']))
        self.assertEqual(before, protected_hashes(self.project))
        for still_there in (self.paths['review'], self.paths['no_exit']):
            self.assertTrue(still_there.exists())

    def test_stale_plan_or_changed_evidence_moves_nothing(self):
        plan = cleanup.plan(self.project, self.quarantine)
        stale = cleanup.apply(self.project, '0' * 64, self.quarantine)
        self.assertEqual(stale['status'], 'stale-plan')
        self.assertTrue(self.paths['settled'].exists())
        changed = self.paths['settled'] / 'exit.json'
        changed.write_text(json.dumps({'action': 'send', 'requestId': 'req-settled', 'status': 0}) + '\n',
                           encoding='utf-8')
        refreshed = cleanup.plan(self.project, self.quarantine)
        self.assertEqual(cleanup.apply(self.project, plan['planId'], self.quarantine)['status'], 'stale-plan')
        self.assertTrue(self.paths['settled'].exists())
        self.assertNotEqual(refreshed['planId'], plan['planId'])

    def test_quarantine_must_be_outside_the_project(self):
        inside = self.project / 'trash'
        inside.mkdir()
        self.assertEqual(cleanup.plan(self.project, inside)['status'], 'unconfirmable')
        self.assertEqual(cleanup.plan(self.project, self.project / 'missing')['status'], 'unconfirmable')
        equal = cleanup.plan(self.project, self.project)
        self.assertEqual(equal['reason'], 'quarantine-overlaps-project')

    def test_restore_returns_the_original_directory(self):
        before = protected_hashes(self.project)
        plan = cleanup.plan(self.project, self.quarantine)
        result = cleanup.apply(self.project, plan['planId'], self.quarantine)
        back = cleanup.restore(result['batch'])
        self.assertEqual(back['status'], 'restored')
        self.assertTrue((self.paths['settled'] / 'tmp' / 'payload.bin').is_file())
        self.assertEqual(before, protected_hashes(self.project))

    def test_restore_reads_a_historical_generation_batch(self):
        scope = self.project / 'generations' / 'p1-g2'
        paths = build_fixture(scope)
        write_json(self.project / 'product-task.json', {'generation': 2})
        plan = cleanup.plan(self.project, self.quarantine)
        applied = cleanup.apply(self.project, plan['planId'], self.quarantine)
        self.assertEqual(applied['status'], 'applied')
        write_json(self.project / 'product-task.json', {'generation': 3})
        self.assertEqual(cleanup.restore(applied['batch'])['status'], 'restored')
        self.assertTrue(paths['settled'].is_dir())
        self.assertTrue(self.paths['settled'].is_dir())

    def test_restore_refuses_bad_evidence_before_any_move(self):
        second = add_operation(self.project, 'dev', 'req-second', 'complete')
        write_json(self.project / 'turn-iss-1-dev-second.json',
                   {'rc5RequestId': 'req-second', 'issue': 'iss-1', 'sessionId': 'sess-dev'})
        plan = cleanup.plan(self.project, self.quarantine)
        applied = cleanup.apply(self.project, plan['planId'], self.quarantine)
        records = applied['moved']
        self.assertEqual(len(records), 2)
        Path(records[1]['to'], 'exit.json').write_bytes(b'changed')

        result = cleanup.restore(applied['batch'])
        self.assertEqual(result['reason'], 'exit-evidence-changed')
        self.assertFalse(second.exists())
        self.assertFalse(self.paths['settled'].exists())
        self.assertTrue(all(Path(item['to']).is_dir() for item in records))

    def test_restore_refuses_source_and_parent_symlinks(self):
        plan = cleanup.plan(self.project, self.quarantine)
        applied = cleanup.apply(self.project, plan['planId'], self.quarantine)
        source = Path(applied['moved'][0]['to'])
        moved = source.with_name('elsewhere')
        source.rename(moved)
        source.symlink_to(moved, target_is_directory=True)
        self.assertEqual(cleanup.restore(applied['batch'])['reason'], 'source-not-directory')
        source.unlink()
        moved.rename(source)
        parent = self.paths['settled'].parent
        displaced = parent.with_name('displaced')
        parent.rename(displaced)
        parent.symlink_to(displaced, target_is_directory=True)
        self.assertEqual(cleanup.restore(applied['batch'])['reason'], 'original-parent-invalid')
        self.assertTrue(source.is_dir())
        self.assertFalse((displaced / self.paths['settled'].name).exists())

    def test_restore_preserves_source_if_destination_appears_or_is_cross_filesystem(self):
        plan = cleanup.plan(self.project, self.quarantine)
        applied = cleanup.apply(self.project, plan['planId'], self.quarantine)
        source = Path(applied['moved'][0]['to'])
        target = self.paths['settled']
        rename = cleanup._rename_noreplace

        with patch.object(cleanup, '_rename_noreplace', side_effect=OSError(errno.EXDEV, 'fixture')):
            blocked = cleanup.restore(applied['batch'])
        self.assertEqual(blocked['skipped'][0]['reason'], 'cross-filesystem')
        self.assertTrue(source.is_dir())
        self.assertFalse(target.exists())

        def competing_write(source_fd, source_name, target_fd, target_name):
            os.mkdir(target_name, dir_fd=target_fd)
            return rename(source_fd, source_name, target_fd, target_name)

        with patch.object(cleanup, '_rename_noreplace', side_effect=competing_write):
            blocked = cleanup.restore(applied['batch'])
        self.assertEqual(blocked['skipped'][0]['reason'], 'original-occupied')
        self.assertTrue(source.is_dir())
        self.assertEqual(list(target.iterdir()), [])
        target.rmdir()
        self.assertEqual(cleanup.restore(applied['batch'])['status'], 'restored')
        self.assertEqual(cleanup.restore(applied['batch'])['skipped'][0]['reason'], 'source-missing')

    def test_restore_can_retry_unmoved_entries_after_a_partial_batch(self):
        second = add_operation(self.project, 'dev', 'req-second', 'complete')
        write_json(self.project / 'turn-iss-1-dev-second.json',
                   {'rc5RequestId': 'req-second', 'issue': 'iss-1', 'sessionId': 'sess-dev'})
        plan = cleanup.plan(self.project, self.quarantine)
        applied = cleanup.apply(self.project, plan['planId'], self.quarantine)
        interrupted = Path(applied['moved'][1]['from'])
        rename = cleanup._rename_noreplace

        def one_failure(source_fd, source, target_fd, target):
            if target == interrupted.name:
                raise OSError(errno.EIO, 'fixture')
            # Even an aggressively aged batch cannot be purged while restoring.
            self.assertEqual(cleanup.purge(self.quarantine, 0, now=time.time() + 60)['removed'], [])
            return rename(source_fd, source, target_fd, target)

        with patch.object(cleanup, '_rename_noreplace', side_effect=one_failure):
            partial = cleanup.restore(applied['batch'])
        self.assertEqual(partial['status'], 'partial-restore')
        self.assertEqual(partial['skipped'][0]['reason'], 'restore-io-error')
        self.assertFalse(interrupted.exists())

        retry = cleanup.restore(applied['batch'])
        self.assertEqual(retry['restored'][0]['to'], str(interrupted))
        self.assertEqual(retry['skipped'][0]['reason'], 'source-missing')
        self.assertTrue(second.is_dir())
        self.assertTrue(self.paths['settled'].is_dir())

    def test_purge_only_removes_old_batches_inside_quarantine(self):
        old = self.quarantine / 'old-batch'
        fresh = self.quarantine / 'fresh-batch'
        old.mkdir()
        fresh.mkdir()
        (old / 'payload.bin').write_bytes(b'old')
        (fresh / 'payload.bin').write_bytes(b'fresh')
        aged = time.time() - 3 * 24 * 3600
        os.utime(old, (aged, aged))
        result = cleanup.purge(self.quarantine, older_than_seconds=24 * 3600)
        self.assertEqual(result['status'], 'purged')
        self.assertEqual(result['removed'], ['old-batch'])
        self.assertFalse(old.exists())
        self.assertTrue(fresh.exists())

    def test_facts_still_read_only_after_cleanup_plan(self):
        before = protected_hashes(self.project)
        cleanup.plan(self.project, self.quarantine)
        self.assertEqual(before, protected_hashes(self.project))


if __name__ == '__main__':
    unittest.main()
