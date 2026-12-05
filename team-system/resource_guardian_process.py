"""Bounded per-turn process execution for the Resource Guardian P2 seam.

The H4 adapter starts one CLI process per worker action. ``subprocess.run``
kills only the direct child on timeout, so grandchildren can survive. This
module keeps the same call shape but:

* starts the child in its own session/process group on POSIX;
* records ``pid`` and ``pgid`` for the caller to persist;
* on timeout terminates the whole group (TERM, then KILL after a grace);
* on Windows falls back to ``taskkill /T /F``.

It never writes files. Callers decide where to persist the returned record.
"""
from __future__ import annotations

import os
import signal
import subprocess
import time

GRACE_SECONDS = 2.0
SIGTERM = getattr(signal, 'SIGTERM', 15)
SIGKILL = getattr(signal, 'SIGKILL', SIGTERM)


def _taskkill(pid: int) -> None:
    try:
        subprocess.run(['taskkill', '/PID', str(pid), '/T', '/F'],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                       timeout=10, check=False)
    except (OSError, subprocess.SubprocessError):
        pass


def _signal_group(process: subprocess.Popen, pgid: int, sig: int, killpg) -> bool:
    if process.returncode is not None:
        return False
    try:
        if hasattr(os, 'waitid'):
            # Confirm the leader is still our child without reaping it.
            os.waitid(os.P_PID, process.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT)
        killpg(pgid, sig)
    except OSError:
        return False
    return True


def _kill_child(process: subprocess.Popen) -> None:
    try:
        process.kill()
    except OSError:
        pass


def terminate_tree(process: subprocess.Popen, pgid: int | None, grace: float = GRACE_SECONDS,
                   killpg=None) -> None:
    """Terminate the owned group before reaping its leader."""
    if process.returncode is not None:
        return
    kill = killpg if killpg is not None else getattr(os, 'killpg', None)
    group_signalled = False
    if kill is not None and pgid == process.pid and pgid > 0:
        if _signal_group(process, pgid, SIGTERM, kill):
            # Retain the leader's PID through the grace period. Its exit says
            # nothing about whether another group member ignored TERM.
            time.sleep(grace)
            group_signalled = _signal_group(process, pgid, SIGKILL, kill)
    if not group_signalled:
        if os.name == 'nt' and pgid is None:
            _taskkill(process.pid)
        else:
            _kill_child(process)
    try:
        process.wait(timeout=grace)
    except subprocess.TimeoutExpired:
        _kill_child(process)


def run_bounded(argv, *, cwd, env, timeout, stdout=None, stderr=None) -> dict:
    """Run one command with a hard timeout and a recorded process identity.

    Returns ``{"status", "pid", "pgid"}``; ``status`` is an exit code, the
    string ``"timeout"`` or ``"spawn-error"``. Output handling is left to the
    caller's ``stdout``/``stderr`` arguments.
    """
    options = {'cwd': cwd, 'env': env, 'stdin': subprocess.DEVNULL}
    if stdout is not None:
        options['stdout'] = stdout
    if stderr is not None:
        options['stderr'] = stderr
    own_group = os.name == 'posix'
    if own_group:
        options['start_new_session'] = True
    try:
        process = subprocess.Popen(argv, **options)
    except OSError as error:
        return {'status': 'spawn-error', 'pid': None, 'pgid': None, 'error': str(error)}
    # A successful setsid makes the new group ID equal to the child PID.
    pgid = process.pid if own_group else None
    try:
        process.communicate(timeout=timeout)
        status = process.returncode
    except subprocess.TimeoutExpired:
        terminate_tree(process, pgid)
        status = 'timeout'
    return {'status': status, 'pid': process.pid, 'pgid': pgid}
