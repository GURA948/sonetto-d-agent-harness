"""P4 scope builder contracts: argv only, no unit is started here."""
from __future__ import annotations

from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import resource_guardian_scope as scope  # noqa: E402


class ScopeTest(unittest.TestCase):
    def test_builds_a_literal_user_scope(self):
        argv = scope.scope_argv('sonetto-task-1', ['node', 'worker.mjs'],
                                memory_high='512M', tasks_max=64)
        self.assertEqual(argv[:5], ['systemd-run', '--user', '--scope', '--quiet', '--collect'])
        self.assertIn('--unit=sonetto-task-1', argv)
        self.assertIn('--property=MemoryHigh=512M', argv)
        self.assertIn('--property=TasksMax=64', argv)
        self.assertEqual(argv[argv.index('--') + 1:], ['node', 'worker.mjs'])

    def test_limits_are_optional(self):
        argv = scope.scope_argv('sonetto-task-2', ['true'])
        self.assertNotIn('--property=MemoryHigh=512M', argv)
        self.assertEqual(argv[-2:], ['--', 'true'])

    def test_rejects_bad_unit_arguments(self):
        for unit in ('', '../escape', 'a b', '-leading', 'x' * 129):
            with self.assertRaises(ValueError):
                scope.scope_argv(unit, ['true'])

    def test_rejects_bad_limits_and_empty_argv(self):
        with self.assertRaises(ValueError):
            scope.scope_argv('ok', ['true'], memory_high='512MB')
        with self.assertRaises(ValueError):
            scope.scope_argv('ok', ['true'], memory_high='0M')
        with self.assertRaises(ValueError):
            scope.scope_argv('ok', ['true'], tasks_max=0)
        with self.assertRaises(ValueError):
            scope.scope_argv('ok', [])


if __name__ == '__main__':
    unittest.main()
