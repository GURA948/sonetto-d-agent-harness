"""Host-side admission enforcement for new work dispatches.

Mirrors the DSH plugin's thresholds (disk/inode 80/90/95 %, MemAvailable
20/10/5 %) so ``live_project.dispatch`` can refuse new work when the host is
under pressure. The plugin remains the model-facing surface; a cross-check
test keeps both implementations on the same decision for the same sample.
"""
from __future__ import annotations

import math
import os
import time

THRESHOLDS = {
    'diskUsed': {'warn': 0.8, 'severe': 0.9, 'emergency': 0.95},
    'memAvailable': {'warn': 0.2, 'severe': 0.1, 'emergency': 0.05},
}
RANK = {'ok': 0, 'warn': 1, 'unknown': 2, 'severe': 3, 'emergency': 4}
WORK_CLASSES = {'large': 'allowLarge', 'necessary': 'allowNecessary', 'normal': 'allowNonEssential'}
LARGE_KINDS = {'plan', 'replan', 'implement'}


class AdmissionDenied(RuntimeError):
    """A new dispatch was refused by the resource decision."""

    def __init__(self, work_class: str, decision: dict) -> None:
        self.work_class = work_class
        self.decision = decision
        reason = decision.get('reasons', [{}])[0].get('detail', decision.get('level'))
        super().__init__(f'resource admission denied for {work_class}: {reason}')


def level_usage(ratio) -> str:
    if not isinstance(ratio, (int, float)) or isinstance(ratio, bool) or not math.isfinite(ratio) or ratio < 0 or ratio > 1:
        return 'unknown'
    if ratio >= THRESHOLDS['diskUsed']['emergency']:
        return 'emergency'
    if ratio >= THRESHOLDS['diskUsed']['severe']:
        return 'severe'
    return 'warn' if ratio >= THRESHOLDS['diskUsed']['warn'] else 'ok'


def level_available(ratio) -> str:
    if not isinstance(ratio, (int, float)) or isinstance(ratio, bool) or not math.isfinite(ratio) or ratio < 0 or ratio > 1:
        return 'unknown'
    if ratio < THRESHOLDS['memAvailable']['emergency']:
        return 'emergency'
    if ratio < THRESHOLDS['memAvailable']['severe']:
        return 'severe'
    return 'warn' if ratio < THRESHOLDS['memAvailable']['warn'] else 'ok'


def parse_meminfo(text: str) -> dict:
    fields = {}
    for line in text.splitlines():
        parts = line.split()
        if len(parts) >= 2 and parts[0] in ('MemTotal:', 'MemAvailable:', 'SwapTotal:', 'SwapFree:'):
            try:
                fields[parts[0].rstrip(':')] = int(parts[1]) * 1024
            except ValueError:
                return {'status': 'unknown', 'reason': 'invalid-memory-fields'}
    total, available = fields.get('MemTotal'), fields.get('MemAvailable')
    if not isinstance(total, int) or not isinstance(available, int):
        return {'status': 'unknown', 'reason': 'missing-memory-fields'}
    if total <= 0 or available < 0 or available > total:
        return {'status': 'unknown', 'reason': 'inconsistent-memory-fields'}
    return {'status': 'ok', 'totalBytes': total, 'availableBytes': available,
            'availableRatio': available / total}


def parse_mountinfo(text: str) -> set[str]:
    points = set()
    for line in text.splitlines():
        parts = line.split()
        if len(parts) < 5:
            continue
        point = parts[4].replace('\\040', ' ').replace('\\011', '\t')
        points.add(os.path.normpath(point))
    return points


def _disk(path: str, stats) -> dict:
    blocks = getattr(stats, 'f_blocks', 0)
    free = getattr(stats, 'f_bfree', 0)
    available = getattr(stats, 'f_bavail', 0)
    if blocks <= 0 or free < 0 or available < 0 or free > blocks or available > blocks:
        return {'path': path, 'status': 'unknown', 'reason': 'inconsistent-statvfs'}
    used = blocks - free
    denominator = used + available
    if denominator <= 0:
        return {'path': path, 'status': 'unknown', 'reason': 'inconsistent-statvfs'}
    ratio = used / denominator
    files = getattr(stats, 'f_files', None)
    free_files = getattr(stats, 'f_ffree', None)
    if type(files) is int and type(free_files) is int and files > 0 and 0 <= free_files <= files:
        inode_ratio = (files - free_files) / files
        inodes = {'status': 'ok', 'usedRatio': inode_ratio, 'level': level_usage(inode_ratio)}
    else:
        inodes = {'status': 'unsupported', 'reason': 'statfs-does-not-report-inodes'}
    return {'path': path, 'status': 'ok', 'usedRatio': ratio, 'level': level_usage(ratio),
            'inodes': inodes}


def decide(report: dict) -> dict:
    reasons = []
    level = 'ok'

    def bump(next_level: str, reason: dict | None = None) -> None:
        nonlocal level
        if RANK[next_level] > RANK[level]:
            level = next_level
        if reason is not None:
            reasons.append(reason)

    if report.get('status') == 'unsupported':
        bump('unknown', {'code': 'unsupported', 'detail': report.get('reason', 'unsupported')})
    for mount in report.get('mounts', []):
        if mount.get('status') != 'ok':
            bump('unknown', {'code': 'mount-unknown', 'detail': f'{mount.get("path")}: {mount.get("reason")}'})
            continue
        if mount.get('level') != 'ok':
            bump(mount['level'], {'code': f'disk-{mount["level"]}',
                                  'detail': f'{mount["path"]}: {mount["usedRatio"] * 100:.2f}% used'})
        inodes = mount.get('inodes', {})
        if inodes.get('status') == 'ok' and inodes['level'] != 'ok':
            bump(inodes['level'], {'code': f'inodes-{inodes["level"]}',
                                   'detail': f'{mount["path"]}: {inodes["usedRatio"] * 100:.2f}% inodes used'})
    memory = report.get('memory', {'status': 'unknown'})
    if memory.get('status') != 'ok':
        bump('unknown', {'code': 'memory-unknown', 'detail': memory.get('reason', 'MemAvailable unavailable')})
    elif memory.get('level') != 'ok':
        bump(memory['level'], {'code': f'memory-{memory["level"]}',
                               'detail': f'MemAvailable {memory["availableRatio"] * 100:.2f}%'})
    return {'level': level,
            'allowLarge': level not in ('severe', 'emergency', 'unknown'),
            'allowNecessary': True,
            'allowNonEssential': level != 'emergency',
            'reasons': reasons}


def sample(io, mounts=('/',), proc_root='/proc', *, workspace_root=None) -> dict:
    proc = os.path.normpath(proc_root)
    meminfo_path = os.path.join(proc, 'meminfo')
    mountinfo_path = os.path.join(proc, 'self', 'mountinfo')
    if not os.path.exists(mountinfo_path):
        mountinfo_path = os.path.join(proc, 'mountinfo')
    if io.platform() != 'linux':
        report = {'status': 'unsupported', 'reason': 'linux-only',
                  'mounts': [{'path': path, 'status': 'unsupported', 'reason': 'linux-only'} for path in mounts],
                  'memory': {'status': 'unsupported'}}
        report['decision'] = decide(report)
        return report
    try:
        memory = parse_meminfo(io.read_file(meminfo_path))
    except OSError as error:
        memory = {'status': 'unknown', 'reason': f'read-{getattr(error, "errno", "error")}'}
    try:
        table = parse_mountinfo(io.read_file(mountinfo_path))
        table_status = 'ok' if table else 'unknown'
    except OSError:
        table, table_status = set(), 'unknown'
    results = []
    for path in mounts:
        key = os.path.normpath(path)
        if key != os.path.normpath('/'):
            if table_status != 'ok':
                results.append({'path': key, 'status': 'unknown', 'reason': 'mount-table-unavailable'})
                continue
            if key not in table:
                results.append({'path': key, 'status': 'not-mounted', 'reason': 'path-is-not-a-mount'})
                continue
        results.append(_sample_path(io, key))
    if workspace_root is not None:
        root = os.path.abspath(workspace_root)
        repository = os.path.join(root, 'repository')
        paths = [root, repository]
        try:
            # A generation can link to the actual shared repository on another
            # filesystem. A broken link still needs a failed sample.
            os.lstat(repository)
        except FileNotFoundError:
            paths = [root]
        except OSError:
            # Let sampling report the inaccessible path.
            pass
        sampled = {row['path'] for row in results if row['status'] == 'ok'}
        for path in paths:
            if path not in sampled:
                # statvfs resolves the running namespace's filesystem for the
                # actual path, even when mountinfo is unavailable.
                results.append(_sample_path(io, path))
    if memory.get('status') == 'ok':
        memory = dict(memory, level=level_available(memory['availableRatio']))
    report = {'status': 'ok' if all(row['status'] == 'ok' for row in results) and memory.get('status') == 'ok'
              else 'degraded', 'mounts': results, 'memory': memory}
    report['decision'] = decide(report)
    return report


def _sample_path(io, path):
    try:
        return _disk(path, io.statvfs(path))
    except OSError as error:
        return {'path': path, 'status': 'unknown', 'reason': f'statvfs-{getattr(error, "errno", "error")}'}


class SystemIo:
    @staticmethod
    def platform() -> str:
        return os.sys.platform

    @staticmethod
    def read_file(path: str) -> str:
        with open(path, encoding='utf-8') as stream:
            return stream.read()

    @staticmethod
    def statvfs(path: str):
        return os.statvfs(path)

    @staticmethod
    def now() -> float:
        return time.time()


def class_for_kind(kind: str) -> str:
    """New planning/implementation is large; supporting turns are necessary."""
    return 'large' if kind in LARGE_KINDS else 'necessary'


def evaluate(*, io=None, mounts=('/',), proc_root='/proc', workspace_root=None) -> dict:
    return sample(io or SystemIo(), mounts, proc_root, workspace_root=workspace_root)['decision']


def require_dispatch(root, work_class: str, *, io=None, mounts=('/',), proc_root='/proc') -> dict:
    """Raise AdmissionDenied unless the class is allowed; otherwise return the decision."""
    if work_class not in WORK_CLASSES:
        raise ValueError(f'unknown work class: {work_class}')
    decision = evaluate(io=io, mounts=mounts, proc_root=proc_root, workspace_root=root)
    if not decision[WORK_CLASSES[work_class]]:
        raise AdmissionDenied(work_class, decision)
    return decision
