"""P1 adapter contracts: read-only facts, fail-closed states, byte stability."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import stat
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import resource_guardian  # noqa: E402


def write_json(path: Path, value) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, indent=2) + '\n', encoding='utf-8')


def add_operation(root: Path, role: str, request: str, stage: str, *, exit_status=0,
                  exit_request=None, exit_record=True) -> Path:
    base = root / 'actors' / role / 'rc5'
    ledger_path = base / 'ledger.json'
    ledger = json.loads(ledger_path.read_text()) if ledger_path.exists() else {'sessionId': None, 'operations': {}}
    ledger['operations'][request] = {'stage': stage, 'agentId': f'agent-{role}', 'runId': f'run-{role}'}
    write_json(ledger_path, ledger)
    process = base / f'process-{request}'
    process.mkdir(parents=True, exist_ok=True)
    (process / 'tmp').mkdir(exist_ok=True)
    (process / 'tmp' / 'payload.bin').write_bytes(b'temporary payload')
    if exit_record:
        write_json(process / 'exit.json', {'action': 'send', 'requestId': exit_request or request,
                                           'status': exit_status})
    return process


def build_fixture(root: Path) -> dict:
    root.mkdir(parents=True, exist_ok=True)
    write_json(root / 'product-task.json', {'generation': 1, 'issue': 'iss-1'})
    settled = add_operation(root, 'dev', 'req-settled', 'complete')
    add_operation(root, 'helper', 'req-bound', 'bound')
    add_operation(root, 'planner', 'req-intent', 'intent')
    review = add_operation(root, 'dev-reviewer', 'req-review', 'complete')
    no_exit = add_operation(root, 'qa', 'req-noexit', 'complete', exit_record=False)
    add_operation(root, 'ops', 'req-unattributed', 'complete', exit_request='other-request')
    write_json(root / 'turn-iss-1-dev.json', {'rc5RequestId': 'req-settled', 'issue': 'iss-1', 'sessionId': 'sess-dev'})
    write_json(root / 'turn-iss-2-reviewer.json', {'rc5RequestId': 'req-review', 'issue': 'iss-2', 'sessionId': 'sess-review'})
    write_json(root / 'turn-iss-1-qa.json', {'rc5RequestId': 'req-noexit', 'issue': 'iss-1', 'sessionId': 'sess-qa'})
    write_json(root / 'turn-iss-1-ops.json', {'rc5RequestId': 'req-unattributed', 'issue': 'iss-1', 'sessionId': 'sess-ops'})
    write_json(root / 'release-initial.json', {'issue': 'iss-1', 'sha': 'a' * 40})
    write_json(root / 'candidate-iss-1.json', {'issue': 'iss-1', 'sha': 'a' * 40, 'owner': 'agent-dev'})
    (root / 'events.jsonl').write_text(
        json.dumps({'event': 'harness_receipt', 'rc5RequestId': 'req-settled'}) + '\n', encoding='utf-8')
    # A later generation must never be scanned while the task is on generation 1.
    other = root / 'generations' / f'{root.name}-g2' / 'actors' / 'dev' / 'rc5'
    write_json(other / 'ledger.json', {'operations': {'req-other': {'stage': 'complete'}}})
    write_json(other / 'process-req-other' / 'exit.json',
               {'action': 'send', 'requestId': 'req-other', 'status': 0})
    return {'settled': settled, 'review': review, 'no_exit': no_exit, 'other': other}


def snapshot(root: Path) -> dict:
    rows = {}
    for path in sorted(root.rglob('*')):
        relative = str(path.relative_to(root))
        info = os.lstat(path)
        if stat.S_ISLNK(info.st_mode):
            rows[relative] = ('link', os.readlink(path))
        elif stat.S_ISDIR(info.st_mode):
            rows[relative] = ('dir',)
        elif stat.S_ISREG(info.st_mode):
            rows[relative] = ('file', hashlib.sha256(path.read_bytes()).hexdigest())
        else:
            rows[relative] = ('other',)
    return rows


class AdapterTest(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name) / 'projects' / 'p1'
        self.paths = build_fixture(self.root)

    def tearDown(self) -> None:
        self.temporary.cleanup()

    def test_settled_lists_only_that_tasks_own_process_directories(self):
        result = resource_guardian.preview(self.root)
        self.assertEqual(result['status'], 'preview')
        self.assertEqual([row['id'] for row in result['candidates']],
                         ['dev/req-settled/process-req-settled'])
        self.assertEqual(result['candidates'][0]['scratchPath'], str(self.paths['settled']))
        for row in result['candidates']:
            parts = Path(row['scratchPath']).parts
            self.assertIn('actors', parts)
            self.assertIn('rc5', parts)
            self.assertTrue(Path(row['scratchPath']).name.startswith('process-'))
        self.assertNotIn(str(self.paths['other']), json.dumps(result))

    def test_active_pending_and_needs_attention_are_rejected(self):
        result = resource_guardian.preview(self.root)
        reasons = {row['id']: row['reason'] for row in result['excluded']}
        by_name = {row['id'].split('/')[-1]: row['reason'] for row in result['excluded']}
        self.assertEqual(reasons['helper/req-bound/process-req-bound'], 'bound')
        self.assertEqual(reasons['planner/req-intent/process-req-intent'], 'intent')
        self.assertEqual(reasons['dev-reviewer/req-review/process-req-review'], 'needs-attention')
        self.assertEqual(by_name['process-req-noexit'], 'missing-exit-evidence')
        self.assertEqual(by_name['process-req-unattributed'], 'unknown-request')

    def test_task_counts_and_unconfirmable_generation(self):
        facts = resource_guardian.collect(self.root)
        self.assertEqual(facts['tasks'], {'active': 2, 'pendingRecovery': 1})
        self.assertEqual(facts['generation'], 1)
        empty = Path(self.temporary.name) / 'empty'
        empty.mkdir()
        self.assertEqual(resource_guardian.preview(empty)['status'], 'unconfirmable')
        self.assertEqual(resource_guardian.preview(empty)['reason'], 'missing-task')

    def test_recovery_ledger_needs_attention_blocks_a_settled_lease(self):
        storage = Path(self.temporary.name) / 'storages'
        write_json(storage / 'sonetto_task_recovery' / 'tasks' / 'task-1.json', {
            'version': 1,
            'record': {'taskId': 'task-1', 'parentId': 'sess-dev', 'childId': 'child-1',
                       'phase': 'needs-attention', 'createdAt': 1, 'updatedAt': 2},
        })
        result = resource_guardian.preview(self.root, storage)
        self.assertEqual(result['status'], 'preview')
        self.assertEqual(result['candidates'], [])
        reason = next(row for row in result['excluded'] if row['id'] == 'dev/req-settled/process-req-settled')
        self.assertEqual(reason['reason'], 'needs-attention')
        self.assertIn('recovery ledger', reason['detail'])

    def test_recovery_ledger_notified_does_not_block(self):
        storage = Path(self.temporary.name) / 'storages'
        write_json(storage / 'sonetto_task_recovery' / 'tasks' / 'task-1.json', {
            'version': 1,
            'record': {'taskId': 'task-1', 'parentId': 'sess-dev', 'childId': 'child-1',
                       'phase': 'notified', 'createdAt': 1, 'updatedAt': 2},
        })
        result = resource_guardian.preview(self.root, storage)
        self.assertEqual([row['id'] for row in result['candidates']],
                         ['dev/req-settled/process-req-settled'])

    def test_recovery_ledger_missing_or_malformed_fails_closed(self):
        missing = Path(self.temporary.name) / 'no-storages'
        self.assertEqual(resource_guardian.preview(self.root, missing)['reason'], 'recovery-ledger-missing')
        storage = Path(self.temporary.name) / 'storages'
        tasks = storage / 'sonetto_task_recovery' / 'tasks'
        tasks.mkdir(parents=True)
        (tasks / 'bad.json').write_text('{not json', encoding='utf-8')
        self.assertEqual(resource_guardian.preview(self.root, storage)['reason'], 'recovery-record-invalid')

    def test_reading_never_changes_bytes_or_creates_entries(self):
        protected = [Path(name) for name in (
            'events.jsonl', 'candidate-iss-1.json', 'release-initial.json',
            'actors/dev/rc5/ledger.json', 'turn-iss-1-dev.json')]
        before = snapshot(self.root)
        resource_guardian.collect(self.root)
        resource_guardian.preview(self.root)
        resource_guardian.collect(self.root)
        after = snapshot(self.root)
        self.assertEqual(before, after)
        self.assertEqual(sorted(before), sorted(after))
        for name in protected:
            self.assertEqual(before[str(name)], after[str(name)], str(name))

    def test_symlinked_process_directory_is_not_read(self):
        link = self.root / 'actors' / 'dev' / 'rc5' / 'process-symlink'
        os.symlink(self.paths['settled'], link, target_is_directory=True)
        before = snapshot(self.root)
        result = resource_guardian.preview(self.root)
        self.assertEqual([row['id'] for row in result['candidates']],
                         ['dev/req-settled/process-req-settled'])
        self.assertEqual(before, snapshot(self.root))


if __name__ == '__main__':
    unittest.main()
