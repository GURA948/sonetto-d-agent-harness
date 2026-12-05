"""Build a transient user-scope command with optional memory/task limits.

This module only builds argv. It never starts a unit: the caller must first
prove that the target descendants join the scope (``/proc/<pid>/cgroup``) and
that the limits cover them. ``MemoryMax`` is intentionally not offered here;
it is a last-resort kill switch that needs a separate decision.
"""
from __future__ import annotations

import re

UNIT = re.compile(r'^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$')
MEMORY = re.compile(r'^[1-9][0-9]*[KMG]?$')


def scope_argv(unit: str, argv, *, memory_high: str | None = None,
               tasks_max: int | None = None) -> list[str]:
    if not isinstance(unit, str) or UNIT.match(unit) is None:
        raise ValueError('invalid scope unit name')
    if not argv or not all(isinstance(item, str) and item for item in argv):
        raise ValueError('argv must be a non-empty list of strings')
    command = ['systemd-run', '--user', '--scope', '--quiet', '--collect', f'--unit={unit}']
    if memory_high is not None:
        if not isinstance(memory_high, str) or MEMORY.match(memory_high) is None:
            raise ValueError('invalid MemoryHigh value')
        command.append(f'--property=MemoryHigh={memory_high}')
    if tasks_max is not None:
        if type(tasks_max) is not int or tasks_max < 1:
            raise ValueError('invalid TasksMax value')
        command.append(f'--property=TasksMax={tasks_max}')
    return command + ['--'] + list(argv)
