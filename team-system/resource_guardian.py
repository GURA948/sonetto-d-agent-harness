"""Read-only facts for the Sonetto Resource Guardian P1 adapter.

This module never writes, creates, deletes, signals or schedules anything. It
reads exactly one product generation and reports which per-turn process
directories have complete terminal evidence:

* ``product-task.json`` selects the generation
* ``actors/<role>/rc5/ledger.json`` records the operation stage
* ``process-<uuid>/exit.json`` records the CLI result (gateway mode only)
* ``turn-<issue>-<role>*.json`` binds the rc.5 request to its issue
* ``release-<phase>.json`` proves the task was delivered

The authoritative cleanup policy stays in the DSH plugin
(``harness/plugins/sonetto-resource-guardian``). This adapter only supplies
conservative facts and a preview for operators; a missing receipt, release or
exit record is never treated as settled.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import re
import stat

MAX_ACTORS = 20
MAX_OPERATIONS = 200
MAX_PROCESS_DIRS = 200
MAX_RECEIPTS = 200
MAX_RELEASES = 50
MAX_RECOVERY_RECORDS = 500
MAX_JSON_BYTES = 2 * 1024 * 1024
MAX_EXIT_BYTES = 64 * 1024

REQUEST_ID = re.compile(r'^[A-Za-z0-9_-]{1,128}$')
STAGES = ('intent', 'bound', 'complete')


class Unconfirmable(Exception):
    """The generation cannot be read safely; callers must not guess."""

    def __init__(self, reason: str, detail: str = '') -> None:
        super().__init__(reason)
        self.reason = reason
        self.detail = detail


def _lstat(path: Path):
    try:
        return os.lstat(path)
    except OSError:
        return None


def _regular_file(path: Path, limit: int):
    info = _lstat(path)
    if info is None or not stat.S_ISREG(info.st_mode) or info.st_size > limit:
        return None
    return info


def _directory(path: Path) -> bool:
    info = _lstat(path)
    return info is not None and stat.S_ISDIR(info.st_mode)


def _load_json(path: Path, limit: int = MAX_JSON_BYTES):
    if _regular_file(path, limit) is None:
        return None
    try:
        return json.loads(path.read_bytes())
    except (OSError, ValueError, UnicodeDecodeError):
        return None


def resolve_generation(project_root: Path) -> dict:
    """Resolve the task's generation without creating links or directories."""
    try:
        root = Path(project_root).resolve(strict=True)
    except OSError as error:
        raise Unconfirmable('missing-project', str(error)) from error
    if not _directory(root):
        raise Unconfirmable('missing-project', str(root))
    task = _load_json(root / 'product-task.json')
    if not isinstance(task, dict):
        raise Unconfirmable('missing-task', 'product-task.json is absent or invalid')
    generation = task.get('generation', 1)
    if type(generation) is not int or generation < 1:
        raise Unconfirmable('invalid-generation', str(generation))
    generation_root = root / 'generations' / f'{root.name}-g{generation}'
    if _directory(generation_root):
        return {'project': root, 'task': task, 'generation': generation, 'root': generation_root}
    if generation == 1 and _directory(root):
        return {'project': root, 'task': task, 'generation': generation, 'root': root}
    raise Unconfirmable('missing-generation', str(generation_root))


def _actor_bases(root: Path) -> list[tuple[str, Path]]:
    actors = root / 'actors'
    bases: list[tuple[str, Path]] = []
    try:
        entries = sorted(os.scandir(actors), key=lambda entry: entry.name)
    except OSError:
        return bases
    for entry in entries:
        if len(bases) >= MAX_ACTORS:
            break
        if not entry.is_dir(follow_symlinks=False):
            continue
        base = Path(entry.path) / 'rc5'
        if _directory(base):
            bases.append((entry.name, base))
    return bases


def _turn_receipts(root: Path) -> dict[str, dict]:
    """Index ``turn-*.json`` by rc5 request id. Missing duplicates fail closed."""
    index: dict[str, dict] = {}
    ambiguous: set[str] = set()
    try:
        entries = sorted(os.scandir(root), key=lambda entry: entry.name)
    except OSError:
        return index
    seen = 0
    for entry in entries:
        if seen >= MAX_RECEIPTS:
            break
        if not entry.is_file(follow_symlinks=False) or not entry.name.startswith('turn-'):
            continue
        if not entry.name.endswith('.json'):
            continue
        seen += 1
        receipt = _load_json(Path(entry.path))
        if not isinstance(receipt, dict):
            continue
        request = receipt.get('rc5RequestId')
        issue = receipt.get('issue')
        if not isinstance(request, str) or not REQUEST_ID.match(request):
            continue
        if not isinstance(issue, str) or not issue:
            continue
        session = receipt.get('sessionId')
        if not isinstance(session, str) or not session:
            session = None
        if request in index:
            ambiguous.add(request)
            continue
        index[request] = {'issue': issue, 'sessionId': session, 'path': entry.path}
    for request in ambiguous:
        index.pop(request, None)
    return index


def _released_issues(root: Path) -> set[str]:
    issues: set[str] = set()
    try:
        entries = sorted(os.scandir(root), key=lambda entry: entry.name)
    except OSError:
        return issues
    seen = 0
    for entry in entries:
        if seen >= MAX_RELEASES:
            break
        if not entry.is_file(follow_symlinks=False) or not entry.name.startswith('release-'):
            continue
        if not entry.name.endswith('.json'):
            continue
        seen += 1
        release = _load_json(Path(entry.path))
        if isinstance(release, dict) and isinstance(release.get('issue'), str):
            issues.add(release['issue'])
    return issues


def _inside(base: Path, candidate: Path) -> bool:
    try:
        relative = candidate.relative_to(base)
    except ValueError:
        return False
    return relative != Path('.')


def _process_dirs(base: Path) -> list[Path]:
    found: list[Path] = []
    try:
        entries = sorted(os.scandir(base), key=lambda entry: entry.name)
    except OSError:
        return found
    for entry in entries:
        if len(found) >= MAX_PROCESS_DIRS:
            break
        if entry.name.startswith('process-') and entry.is_dir(follow_symlinks=False):
            found.append(Path(entry.path))
    return found


def _excluded(identifier: str, reason: str, detail: str = '') -> dict:
    return {'id': identifier, 'reason': reason, 'detail': detail}


def load_recovery_attention(root) -> set[str]:
    """Read the DSH recovery tasks table and return session ids needing attention.

    Layout: ``<root>/sonetto_task_recovery/tasks/<taskId>.json`` with
    ``{version: 1, record: {phase, parentId, childId, ...}}``. A malformed
    record or unexpected version fails closed instead of guessing that the
    task is safe.
    """
    base = Path(root)
    info = _lstat(base)
    if info is None or not stat.S_ISDIR(info.st_mode):
        raise Unconfirmable('recovery-ledger-missing', str(base))
    unit = base if base.name == 'sonetto_task_recovery' else base / 'sonetto_task_recovery'
    if not _directory(unit):
        return set()
    tasks = unit / 'tasks'
    if not _directory(tasks):
        return set()
    attention: set[str] = set()
    seen = 0
    try:
        entries = sorted(os.scandir(tasks), key=lambda entry: entry.name)
    except OSError as error:
        raise Unconfirmable('recovery-ledger-unreadable', str(error)) from error
    for entry in entries:
        if seen >= MAX_RECOVERY_RECORDS:
            raise Unconfirmable('recovery-ledger-exceeds-window', f'{seen} records')
        if not entry.is_file(follow_symlinks=False) or not entry.name.endswith('.json'):
            continue
        seen += 1
        document = _load_json(Path(entry.path), MAX_JSON_BYTES)
        if not isinstance(document, dict) or document.get('version') != 1:
            raise Unconfirmable('recovery-record-invalid', entry.name)
        record = document.get('record')
        if not isinstance(record, dict):
            raise Unconfirmable('recovery-record-invalid', entry.name)
        if record.get('phase') != 'needs-attention':
            continue
        for key in ('parentId', 'childId'):
            value = record.get(key)
            if isinstance(value, str) and value:
                attention.add(value)
    return attention


def _evaluate(base: Path, role: str, request: str, operation: dict, process: Path,
              receipts: dict[str, dict], released: set[str],
              attention: set[str]) -> tuple[dict | None, dict | None]:
    identifier = f'{role}/{request}/{process.name}'
    if not REQUEST_ID.match(request):
        return None, _excluded(identifier, 'unknown-request', 'invalid request id')
    stage = operation.get('stage')
    if stage != 'complete':
        return None, _excluded(identifier, 'bound' if stage == 'bound' else 'intent' if stage == 'intent'
                               else 'unknown-stage', f'stage={stage!r}')
    receipt = receipts.get(request)
    if receipt is None:
        return None, _excluded(identifier, 'missing-turn-receipt', 'no turn-*.json binds this request')
    if receipt.get('sessionId') in attention:
        return None, _excluded(identifier, 'needs-attention', 'recovery ledger marks this session needs-attention')
    if receipt['issue'] not in released:
        return None, _excluded(identifier, 'needs-attention', f'issue {receipt["issue"]} has no release-*.json')
    exit_record = _load_json(process / 'exit.json', MAX_EXIT_BYTES)
    if not isinstance(exit_record, dict):
        return None, _excluded(identifier, 'missing-exit-evidence', 'process-<uuid>/exit.json is absent')
    if exit_record.get('requestId') != request:
        return None, _excluded(identifier, 'unknown-request', 'exit.json requestId does not match the ledger')
    status = exit_record.get('status')
    if type(status) is not int or status != 0:
        return None, _excluded(identifier, 'exit-not-clean', f'status={status!r}')
    if not _inside(base, process):
        return None, _excluded(identifier, 'outside-root', str(process))
    return {
        'id': identifier,
        'state': 'settled',
        'active': False,
        'recovery': 'none',
        'retained': False,
        'shared': False,
        'scratchPath': str(process),
        'root': str(base),
        'sizeBytes': None,
    }, None


def collect(project_root, recovery_root=None) -> dict:
    """Return facts for one generation. Never writes or follows task links."""
    generation = resolve_generation(Path(project_root))
    root = generation['root']
    attention = load_recovery_attention(recovery_root) if recovery_root is not None else set()
    receipts = _turn_receipts(root)
    released = _released_issues(root)
    leases: list[dict] = []
    excluded: list[dict] = []
    roots: list[str] = []
    active = 0
    pending_recovery = 0
    operations_seen = 0
    for role, base in _actor_bases(root):
        roots.append(str(base))
        ledger = _load_json(base / 'ledger.json')
        operations = ledger.get('operations') if isinstance(ledger, dict) else None
        if not isinstance(operations, dict):
            excluded.append(_excluded(f'{role}/ledger', 'ledger-invalid', 'ledger.json is absent or invalid'))
            continue
        if len(operations) > MAX_OPERATIONS:
            raise Unconfirmable('ledger-exceeds-window', f'{role}: {len(operations)} operations')
        processes = _process_dirs(base)
        attributed: set[str] = set()
        for request, operation in operations.items():
            operations_seen += 1
            if not isinstance(operation, dict):
                excluded.append(_excluded(f'{role}/{request}', 'unknown-stage', 'operation is not an object'))
                continue
            if operation.get('stage') != 'complete':
                active += 1
            for process in processes:
                exit_record = _load_json(process / 'exit.json', MAX_EXIT_BYTES)
                if not isinstance(exit_record, dict) or exit_record.get('requestId') != request:
                    continue
                attributed.add(str(process))
                lease, skip = _evaluate(base, role, request, operation, process, receipts, released, attention)
                if lease is not None:
                    leases.append(lease)
                elif skip is not None:
                    excluded.append(skip)
            if operation.get('stage') == 'complete':
                receipt = receipts.get(request)
                if receipt is None or receipt['issue'] not in released or receipt.get('sessionId') in attention:
                    pending_recovery += 1
        for process in processes:
            if str(process) in attributed:
                continue
            exit_record = _load_json(process / 'exit.json', MAX_EXIT_BYTES)
            identifier = f'{role}/{process.name}'
            if not isinstance(exit_record, dict):
                excluded.append(_excluded(identifier, 'missing-exit-evidence',
                                          'process-<uuid>/exit.json is absent; the directory cannot be attributed'))
            else:
                excluded.append(_excluded(identifier, 'unknown-request',
                                          'exit.json requestId does not match any ledger operation'))
    return {
        'status': 'ok',
        'project': str(generation['project']),
        'generation': generation['generation'],
        'root': str(root),
        'roots': roots,
        'task': generation['task'],
        'tasks': {'active': active, 'pendingRecovery': pending_recovery},
        'leases': leases,
        'excluded': excluded,
        'counts': {'operations': operations_seen, 'leases': len(leases), 'excluded': len(excluded)},
    }


def preview(project_root, recovery_root=None) -> dict:
    """Read-only preview: only fully evidenced, generation-owned process dirs."""
    try:
        facts = collect(project_root, recovery_root)
    except Unconfirmable as error:
        return {'status': 'unconfirmable', 'reason': error.reason, 'detail': error.detail,
                'candidates': [], 'excluded': []}
    candidates = [dict(lease, reason='settled-private-scratch') for lease in facts['leases']]
    return {
        'status': 'preview',
        'project': facts['project'],
        'generation': facts['generation'],
        'root': facts['root'],
        'candidates': candidates,
        'excluded': facts['excluded'],
        'tasks': facts['tasks'],
        'truncated': None,
        'note': 'preview only: no file is deleted, stopped, paused or rescheduled',
    }
