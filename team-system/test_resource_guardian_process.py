"""P2 process-owner contracts: bounded child, recorded identity, group cleanup."""
from __future__ import annotations

import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import resource_guardian_process as process  # noqa: E402


def python(code: str):
    return [sys.executable, '-B', '-c', code]


class BoundedProcessTest(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        self.cwd = Path(self.temporary.name)

    def tearDown(self) -> None:
        self.temporary.cleanup()

    def test_records_pid_and_exit_code(self):
        result = process.run_bounded(python('raise SystemExit(3)'), cwd=self.cwd,
                                     env=os.environ.copy(), timeout=30,
                                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.assertEqual(result['status'], 3)
        self.assertIsInstance(result['pid'], int)
        self.assertGreater(result['pid'], 0)

    def test_success_is_zero(self):
        result = process.run_bounded(python('print("ok")'), cwd=self.cwd,
                                     env=os.environ.copy(), timeout=30,
                                     stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        self.assertEqual(result['status'], 0)

    def test_timeout_is_bounded_and_child_is_gone(self):
        started = time.monotonic()
        result = process.run_bounded(python('import time; time.sleep(30)'), cwd=self.cwd,
                                     env=os.environ.copy(), timeout=0.5,
                                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.assertEqual(result['status'], 'timeout')
        self.assertLess(time.monotonic() - started, 15)
        self.assertIsInstance(result['pid'], int)

    def test_spawn_error_is_reported_not_raised(self):
        result = process.run_bounded([str(self.cwd / 'missing-binary')], cwd=self.cwd,
                                     env=os.environ.copy(), timeout=5)
        self.assertEqual(result['status'], 'spawn-error')
        self.assertIsNone(result['pid'])

    @unittest.skipUnless(os.name == 'posix', 'POSIX process groups only')
    def test_timeout_terminates_the_whole_group(self):
        popen, signal_group = subprocess.Popen, os.killpg
        children = []

        def launch(*args, **kwargs):
            child = popen(*args, **kwargs)
            children.append(child)
            return child

        def signal_fixture(pgid, sig):
            self.assertEqual(pgid, children[0].pid)
            self.assertEqual(os.getpgid(pgid), pgid)
            self.assertEqual(os.getsid(pgid), pgid)
            signal_group(pgid, sig)

        with mock.patch.object(subprocess, 'Popen', side_effect=launch), \
                mock.patch.object(process.os, 'killpg', side_effect=signal_fixture) as killpg:
            result = process.run_bounded(python('import time; time.sleep(30)'), cwd=self.cwd,
                                         env=os.environ.copy(), timeout=0.5,
                                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.assertEqual(result['status'], 'timeout')
        self.assertEqual(killpg.call_args_list, [mock.call(result['pgid'], process.SIGTERM),
                                                mock.call(result['pgid'], process.SIGKILL)])
        self.assertIsNotNone(children[0].returncode)

    @unittest.skipUnless(os.name == 'posix', 'POSIX process groups only')
    def test_launch_records_the_child_session_as_its_group(self):
        result = process.run_bounded(
            python('import os; assert os.getpid() == os.getpgrp() == os.getsid(0)'),
            cwd=self.cwd, env=os.environ.copy(), timeout=30,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.assertEqual(result['status'], 0)
        self.assertEqual(result['pgid'], result['pid'])


class GroupTimeoutTest(unittest.TestCase):
    def setUp(self):
        self.calls = mock.Mock()
        self.child = mock.Mock(pid=4242, returncode=None)
        self.calls.attach_mock(self.child, 'child')
        self.killpg = self.calls.killpg
        self.enterContext(mock.patch.object(process.time, 'sleep', self.calls.sleep))
        if not hasattr(process.signal, 'SIGKILL'):
            self.enterContext(mock.patch.object(process, 'SIGKILL', 9))
        if hasattr(os, 'waitid'):
            self.enterContext(mock.patch.object(os, 'waitid', return_value=None))

    def test_escalates_before_reaping_even_when_leader_exits_on_term(self):
        remaining = {'leader', 'descendant'}

        def signal_group(pgid, sig):
            if sig == process.SIGTERM:
                remaining.discard('leader')
            else:
                remaining.clear()

        self.killpg.side_effect = signal_group
        self.child.wait.return_value = 0
        process.terminate_tree(self.child, self.child.pid, grace=0.1, killpg=self.killpg)
        self.assertEqual(remaining, set())
        self.assertEqual(self.calls.mock_calls, [
            mock.call.killpg(4242, process.SIGTERM),
            mock.call.sleep(0.1),
            mock.call.killpg(4242, process.SIGKILL),
            mock.call.child.wait(timeout=0.1),
        ])

    def test_group_signal_failures_fall_back_to_the_owned_child(self):
        for failure in ([ProcessLookupError()], [None, PermissionError()]):
            with self.subTest(failure=failure):
                self.calls.reset_mock()
                self.killpg.side_effect = failure
                process.terminate_tree(self.child, self.child.pid, grace=0.1, killpg=self.killpg)
                self.assertEqual(self.killpg.call_count, len(failure))
                self.assertEqual(self.calls.sleep.call_count, len(failure) - 1)
                self.child.kill.assert_called_once_with()
                self.child.wait.assert_called_once_with(timeout=0.1)

    def test_foreign_group_and_already_reaped_child_receive_no_group_signal(self):
        process.terminate_tree(self.child, 4243, grace=0.1, killpg=self.killpg)
        self.killpg.assert_not_called()
        self.child.kill.assert_called_once_with()
        self.calls.reset_mock()
        self.child.returncode = 0
        process.terminate_tree(self.child, self.child.pid, grace=0.1, killpg=self.killpg)
        self.assertEqual(self.calls.mock_calls, [])

    def test_final_wait_is_bounded_even_when_the_child_cannot_be_reaped(self):
        self.child.wait.side_effect = subprocess.TimeoutExpired('fixture', 0.1)
        self.child.kill.side_effect = PermissionError()
        process.terminate_tree(self.child, self.child.pid, grace=0.1, killpg=self.killpg)
        self.assertEqual(self.calls.mock_calls[-2:],
                         [mock.call.child.wait(timeout=0.1), mock.call.child.kill()])


if __name__ == '__main__':
    unittest.main()
