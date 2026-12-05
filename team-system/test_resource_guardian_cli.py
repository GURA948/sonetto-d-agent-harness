"""P1 CLI contract: JSON output, exit codes, byte stability, policy parity."""
from __future__ import annotations

import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import resource_guardian  # noqa: E402
from test_resource_guardian import build_fixture, snapshot  # noqa: E402

HERE = Path(__file__).resolve().parent
CLI = HERE / 'resource_guardian_cli.py'
PLUGIN = HERE.parent / 'harness' / 'plugins' / 'sonetto-resource-guardian' / 'guardian.mjs'


def run_cli(*args: str) -> subprocess.CompletedProcess:
    return subprocess.run([sys.executable, '-B', str(CLI), *args], cwd=HERE,
                          capture_output=True, text=True, timeout=30, check=False)


class CliTest(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name) / 'projects' / 'p1'
        build_fixture(self.root)

    def tearDown(self) -> None:
        self.temporary.cleanup()

    def test_preview_and_facts_are_read_only_json(self):
        before = snapshot(self.root)
        preview = run_cli('preview', str(self.root))
        self.assertEqual(preview.returncode, 0, preview.stderr)
        report = json.loads(preview.stdout)
        self.assertEqual(report['status'], 'preview')
        self.assertEqual([row['id'] for row in report['candidates']],
                         ['dev/req-settled/process-req-settled'])
        facts = run_cli('facts', str(self.root))
        self.assertEqual(facts.returncode, 0, facts.stderr)
        payload = json.loads(facts.stdout)
        self.assertEqual(payload['tasks'], {'active': 2, 'pendingRecovery': 1})
        self.assertEqual(before, snapshot(self.root))

    def test_cleanup_plan_apply_and_wrong_plan(self):
        quarantine = Path(self.temporary.name) / 'quarantine'
        quarantine.mkdir()
        planned = run_cli('cleanup-plan', str(self.root), '--quarantine', str(quarantine))
        self.assertEqual(planned.returncode, 0, planned.stderr)
        plan = json.loads(planned.stdout)
        self.assertEqual(plan['status'], 'plan')
        before = snapshot(self.root)
        applied = run_cli('cleanup-apply', str(self.root), '--quarantine', str(quarantine),
                          '--plan-id', plan['planId'])
        self.assertEqual(applied.returncode, 0, applied.stderr)
        self.assertEqual(json.loads(applied.stdout)['status'], 'applied')
        self.assertFalse((self.root / 'actors' / 'dev' / 'rc5' / 'process-req-settled').exists())
        wrong = run_cli('cleanup-apply', str(self.root), '--quarantine', str(quarantine),
                        '--plan-id', '0' * 64)
        self.assertEqual(wrong.returncode, 2, wrong.stderr)
        self.assertEqual(json.loads(wrong.stdout)['status'], 'stale-plan')
        batch_path = Path(json.loads(applied.stdout)['batch'])
        restore = ('cleanup-restore', str(self.root), '--quarantine', str(quarantine), '--batch')
        self.assertEqual(run_cli(*restore, str(batch_path)).returncode, 2)
        alias = batch_path.with_name('20261129T120000Z-a1b2c3')
        alias.symlink_to(batch_path, target_is_directory=True)
        self.assertEqual(run_cli(*restore, alias.name).returncode, 2)

        neighbor = self.root.with_name('p2')
        build_fixture(neighbor)
        neighbor_before = snapshot(neighbor)
        rejected = run_cli('cleanup-restore', str(neighbor), '--quarantine', str(quarantine),
                           '--batch', batch_path.name)
        self.assertEqual(rejected.returncode, 2, rejected.stdout)
        self.assertEqual(json.loads(rejected.stdout)['reason'], 'manifest-project-mismatch')
        self.assertEqual(snapshot(neighbor), neighbor_before)

        restored = run_cli(*restore, batch_path.name)
        self.assertEqual(restored.returncode, 0, restored.stdout)
        self.assertEqual(json.loads(restored.stdout)['status'], 'restored')
        self.assertEqual(snapshot(self.root), before)

    def test_preview_uses_the_recovery_root_flag(self):
        storage = Path(self.temporary.name) / 'storages'
        tasks = storage / 'sonetto_task_recovery' / 'tasks'
        tasks.mkdir(parents=True)
        (tasks / 'task-1.json').write_text(json.dumps({
            'version': 1,
            'record': {'taskId': 'task-1', 'parentId': 'sess-dev', 'childId': 'child-1',
                       'phase': 'needs-attention', 'createdAt': 1, 'updatedAt': 2},
        }), encoding='utf-8')
        result = run_cli('preview', str(self.root), '--recovery-root', str(storage))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)['candidates'], [])

    def test_check_reports_a_decision_without_touching_the_project(self):
        result = run_cli('check')
        self.assertEqual(result.returncode, 0, result.stderr)
        payload = json.loads(result.stdout)
        self.assertIn(payload['status'], ('ok', 'degraded', 'unsupported'))
        self.assertIn('decision', payload)
        self.assertIn('allowNecessary', payload['decision'])

    def test_unconfirmable_project_exits_two(self):
        empty = Path(self.temporary.name) / 'empty'
        empty.mkdir()
        result = run_cli('preview', str(empty))
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertEqual(json.loads(result.stdout)['status'], 'unconfirmable')

    def test_plugin_policy_matches_adapter_on_the_same_facts(self):
        if shutil.which('node') is None or not PLUGIN.exists():
            self.skipTest('node or plugin unavailable')
        facts = resource_guardian.collect(self.root)
        program = f"""
import {{ readFileSync }} from 'node:fs';
import {{ pathToFileURL }} from 'node:url';
const {{ createGuardian }} = await import(pathToFileURL({json.dumps(str(PLUGIN))}).href);
const facts = JSON.parse(readFileSync(0, 'utf8'));
const guardian = createGuardian({{ config: {{ cleanup: {{ scratchRoots: facts.roots }} }}, leases: async () => facts.leases }});
process.stdout.write(JSON.stringify(await guardian.cleanup()));
"""
        result = subprocess.run(['node', '--input-type=module', '-e', program],
                                input=json.dumps(facts), capture_output=True, text=True,
                                timeout=30, check=False)
        self.assertEqual(result.returncode, 0, result.stderr)
        native = json.loads(result.stdout)
        python_ids = [row['id'] for row in resource_guardian.preview(self.root)['candidates']]
        self.assertEqual([row['id'] for row in native['candidates']], python_ids)
        self.assertEqual(native['status'], 'preview')


if __name__ == '__main__':
    unittest.main()
