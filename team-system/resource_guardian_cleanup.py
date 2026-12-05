"""Quarantine-based cleanup for the Resource Guardian P3 seam.

The executor never deletes a task directory outright. ``plan`` reuses the
read-only facts, ``apply`` re-verifies every candidate and moves it into an
operator-supplied quarantine batch, and ``purge`` only removes batches that
already live inside that quarantine. A manifest makes every move reversible.
"""
from __future__ import annotations

from contextlib import ExitStack, contextmanager
import ctypes
import errno
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import sys
import time
import uuid

import resource_guardian

MAX_BATCH_ENTRIES = 100
BATCH_NAME = re.compile(r'^[0-9]{8}T[0-9]{6}Z-[a-f0-9]{6}$')
SHA256 = re.compile(r'^[a-f0-9]{64}$')


class CleanupError(Exception):
    def __init__(self, status: str, reason: str, detail: str = '') -> None:
        super().__init__(reason)
        self.status = status
        self.reason = reason
        self.detail = detail


def _is_dir(path: Path) -> bool:
    try:
        return stat.S_ISDIR(os.lstat(path).st_mode)
    except OSError:
        return False


def _sha256(path: Path) -> str | None:
    try:
        if not stat.S_ISREG(os.lstat(path).st_mode):
            return None
        return hashlib.sha256(path.read_bytes()).hexdigest()
    except OSError:
        return None


def _inside(parent: Path, candidate: Path) -> bool:
    try:
        return candidate != parent and candidate.relative_to(parent) != Path('.')
    except ValueError:
        return False


def validate_quarantine(project_root: Path, quarantine) -> Path:
    raw = Path(quarantine)
    if not raw.is_absolute():
        raise CleanupError('unconfirmable', 'quarantine-not-absolute', str(raw))
    try:
        info = os.lstat(raw)
    except OSError as error:
        raise CleanupError('unconfirmable', 'quarantine-missing', str(error)) from error
    if stat.S_ISLNK(info.st_mode):
        raise CleanupError('unconfirmable', 'quarantine-symlink', str(raw))
    if not stat.S_ISDIR(info.st_mode):
        raise CleanupError('unconfirmable', 'quarantine-not-directory', str(raw))
    root = Path(project_root).resolve(strict=True)
    target = raw.resolve(strict=True)
    if target == Path(target.anchor):
        raise CleanupError('unconfirmable', 'quarantine-volume-root', str(target))
    if root == target or _inside(root, target) or _inside(target, root):
        raise CleanupError('unconfirmable', 'quarantine-overlaps-project', str(target))
    return target


def plan(project_root, quarantine, recovery_root=None) -> dict:
    """Build a single-use plan from the read-only facts. No writes."""
    try:
        root = Path(project_root).resolve(strict=True)
        facts = resource_guardian.collect(root, recovery_root)
        target = validate_quarantine(root, quarantine)
    except resource_guardian.Unconfirmable as error:
        return {'status': 'unconfirmable', 'reason': error.reason, 'detail': error.detail,
                'candidates': [], 'planId': None}
    except CleanupError as error:
        return {'status': error.status, 'reason': error.reason, 'detail': error.detail,
                'candidates': [], 'planId': None}
    entries = []
    for lease in facts['leases']:
        process = Path(lease['scratchPath'])
        entries.append({
            'id': lease['id'],
            'path': str(process),
            'root': lease['root'],
            'exitSha256': _sha256(process / 'exit.json'),
            'sizeBytes': lease.get('sizeBytes'),
        })
    material = json.dumps(entries, sort_keys=True, separators=(',', ':'))
    plan_id = hashlib.sha256(material.encode()).hexdigest()
    return {
        'status': 'plan',
        'project': str(root),
        'generation': facts['generation'],
        'quarantine': str(target),
        'planId': plan_id,
        'candidates': entries,
        'count': len(entries),
        'note': 'plan only: nothing has been moved or deleted',
    }


def _verified(entry: dict) -> tuple[Path | None, str | None]:
    process = Path(entry['path'])
    if not _is_dir(process):
        return None, 'missing-or-not-directory'
    if not _inside(Path(entry['root']), process):
        return None, 'outside-root'
    if _sha256(process / 'exit.json') != entry['exitSha256']:
        return None, 'exit-evidence-changed'
    return process, None


def _destination_name(identifier: str) -> str:
    safe = re.sub(r'[^A-Za-z0-9_.-]+', '_', identifier)[:80]
    return safe + '-' + hashlib.sha256(identifier.encode()).hexdigest()[:8]


def apply(project_root, plan_id: str, quarantine, recovery_root=None) -> dict:
    """Re-verify a plan and move its candidates into a quarantine batch."""
    current = plan(project_root, quarantine, recovery_root)
    if current['status'] != 'plan':
        return current
    if current['planId'] != plan_id:
        return {'status': 'stale-plan', 'reason': 'plan-changed', 'moved': [],
                'expected': current['planId']}
    if len(current['candidates']) > MAX_BATCH_ENTRIES:
        return {'status': 'unconfirmable', 'reason': 'plan-too-large', 'moved': []}
    verified = []
    for entry in current['candidates']:
        process, reason = _verified(entry)
        if process is None:
            return {'status': 'stale-candidate', 'reason': reason, 'id': entry['id'], 'moved': []}
        verified.append((entry, process))
    if not verified:
        return {'status': 'empty', 'reason': 'nothing-to-move', 'moved': []}
    stamp = time.strftime('%Y%m%dT%H%M%SZ', time.gmtime()) + '-' + uuid.uuid4().hex[:6]
    batch = Path(current['quarantine']) / stamp
    batch.mkdir(mode=0o700)
    manifest = {'createdAt': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
                'project': current['project'], 'generation': current['generation'],
                'planId': plan_id, 'entries': []}
    moved = []
    for entry, process in verified:
        destination = batch / _destination_name(entry['id'])
        shutil.move(str(process), str(destination))
        manifest['entries'].append({'id': entry['id'], 'original': entry['path'],
                                    'movedTo': str(destination), 'exitSha256': entry['exitSha256']})
        moved.append({'id': entry['id'], 'from': entry['path'], 'to': str(destination)})
    (batch / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n', encoding='utf-8')
    return {'status': 'applied', 'batch': str(batch), 'moved': moved,
            'note': 'moved to quarantine; restore() or purge() decides the next step'}


@contextmanager
def _open_directory(path, parent_fd=None):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent_fd)
    try:
        yield fd
    finally:
        os.close(fd)


@contextmanager
def _open_relative_directory(root_fd, parts):
    with ExitStack() as stack:
        fd = root_fd
        for part in parts:
            fd = stack.enter_context(_open_directory(part, fd))
        yield fd


def _read_restore_file(directory, name, limit):
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    with os.fdopen(fd, 'rb') as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
            raise ValueError('invalid restore file')
        data = stream.read(limit + 1)
        if len(data) > limit:
            raise ValueError('invalid restore file')
        return data


def _restore_entries(manifest, root, batch):
    generation = manifest.get('generation')
    entries = manifest.get('entries')
    plan_id = manifest.get('planId')
    if (type(generation) is not int or not 0 < generation < 2**53
            or not isinstance(plan_id, str) or not SHA256.fullmatch(plan_id)
            or not isinstance(entries, list) or not 0 < len(entries) <= MAX_BATCH_ENTRIES):
        raise CleanupError('unconfirmable', 'manifest-invalid')

    archive = root / 'generations' / f'{root.name}-g{generation}'
    generation_root = root if generation == 1 and not os.path.lexists(archive) else archive
    sources, targets = set(), set()
    candidates = []
    for entry in entries:
        fields = ('id', 'original', 'movedTo', 'exitSha256')
        if not isinstance(entry, dict) or not all(isinstance(entry.get(key), str) for key in fields):
            raise CleanupError('unconfirmable', 'manifest-invalid')
        identifier = entry['id']
        parts = identifier.split('/')
        if (len(parts) != 3 or parts[0] in ('', '.', '..') or not resource_guardian.REQUEST_ID.fullmatch(parts[1])
                or not parts[2].startswith('process-') or '\0' in identifier):
            raise CleanupError('unconfirmable', 'manifest-invalid')
        role, request, process = parts
        source = _destination_name(identifier)
        target = generation_root / 'actors' / role / 'rc5' / process
        if (entry['movedTo'] != str(batch / source) or entry['original'] != str(target)
                or not SHA256.fullmatch(entry['exitSha256']) or source in sources or target in targets):
            raise CleanupError('unconfirmable', 'manifest-entry-mismatch', identifier)
        sources.add(source)
        targets.add(target)
        candidates.append((identifier, request, source, target, entry['exitSha256']))
    return candidates


def _check_restore_source(batch_fd, source, request, digest):
    with _open_directory(source, batch_fd) as fd:
        identity = os.fstat(fd)
        try:
            data = _read_restore_file(fd, 'exit.json', resource_guardian.MAX_EXIT_BYTES)
            exit_record = json.loads(data)
        except (OSError, ValueError) as error:
            raise CleanupError('unconfirmable', 'exit-evidence-changed') from error
        if (hashlib.sha256(data).hexdigest() != digest or not isinstance(exit_record, dict)
                or exit_record.get('requestId') != request or type(exit_record.get('status')) is not int
                or exit_record['status'] != 0):
            raise CleanupError('unconfirmable', 'exit-evidence-changed')
        return identity


def _rename_noreplace(source_fd, source, target_fd, target):
    rename = getattr(ctypes.CDLL(None, use_errno=True), 'renameat2', None)
    if rename is None:
        raise OSError(errno.ENOSYS, 'atomic no-replace rename unavailable')
    rename.argtypes = (ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint)
    rename.restype = ctypes.c_int
    if rename(source_fd, os.fsencode(source), target_fd, os.fsencode(target), 1) != 0:  # RENAME_NOREPLACE
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))


def _restore_batch(root, root_fd, batch_fd, candidates):
    restored, skipped, verified = [], [], []
    for identifier, request, source, target, digest in candidates:
        parent = target.parent.relative_to(root).parts
        try:
            identity = _check_restore_source(batch_fd, source, request, digest)
        except FileNotFoundError:
            skipped.append({'id': identifier, 'reason': 'source-missing'})
            continue
        except OSError as error:
            raise CleanupError('unconfirmable', 'source-not-directory', identifier) from error
        try:
            with _open_relative_directory(root_fd, parent):
                pass
        except FileNotFoundError:
            skipped.append({'id': identifier, 'reason': 'parent-missing'})
            continue
        except OSError as error:
            raise CleanupError('unconfirmable', 'original-parent-invalid', identifier) from error
        verified.append((identifier, parent, identity, source, target))

    for identifier, parent, identity, source, target in verified:
        try:
            with _open_relative_directory(root_fd, parent) as target_fd:
                info = os.stat(source, dir_fd=batch_fd, follow_symlinks=False)
                if not os.path.samestat(identity, info):
                    skipped.append({'id': identifier, 'reason': 'source-changed'})
                    continue
                _rename_noreplace(batch_fd, source, target_fd, target.name)
        except OSError as error:
            reasons = {errno.EEXIST: 'original-occupied', errno.EXDEV: 'cross-filesystem',
                       errno.ENOSYS: 'atomic-restore-unavailable', errno.EOPNOTSUPP: 'atomic-restore-unavailable',
                       errno.EINVAL: 'atomic-restore-unavailable', errno.ENOENT: 'restore-path-changed'}
            skipped.append({'id': identifier, 'reason': reasons.get(error.errno, 'restore-io-error')})
            continue
        restored.append({'id': identifier, 'to': str(target)})
    status = ('partial-restore' if restored else 'restore-blocked') if skipped else 'restored'
    return {'status': status, 'restored': restored, 'skipped': skipped}


def restore(batch, *, project_root=None, quarantine_root=None) -> dict:
    """Restore one explicit batch using the original generation and exit evidence."""
    try:
        if sys.platform != 'linux':
            raise CleanupError('unconfirmable', 'atomic-restore-unavailable')
        from fcntl import LOCK_EX, LOCK_NB, flock

        raw = Path(batch)
        if quarantine_root is None:
            raw = Path(os.path.abspath(raw))
        quarantine = Path(quarantine_root) if quarantine_root is not None else raw.parent
        if (not quarantine.is_absolute() or not BATCH_NAME.fullmatch(raw.name)
                or (quarantine_root is not None and raw.parts != (raw.name,))):
            raise CleanupError('unconfirmable', 'invalid-restore-batch')
        if '..' in quarantine.parts:
            raise CleanupError('unconfirmable', 'invalid-restore-batch')
        with (_open_directory('/') as volume_fd,
              _open_relative_directory(volume_fd, quarantine.parts[1:]) as quarantine_fd,
              _open_directory(raw.name, quarantine_fd) as batch_fd):
            try:
                flock(batch_fd, LOCK_EX | LOCK_NB)
            except BlockingIOError as error:
                raise CleanupError('restore-blocked', 'batch-busy') from error
            try:
                manifest = json.loads(_read_restore_file(batch_fd, 'manifest.json', resource_guardian.MAX_JSON_BYTES))
            except FileNotFoundError as error:
                raise CleanupError('unconfirmable', 'manifest-missing') from error
            except (OSError, ValueError) as error:
                raise CleanupError('unconfirmable', 'manifest-invalid') from error
            if not isinstance(manifest, dict) or not isinstance(manifest.get('project'), str):
                raise CleanupError('unconfirmable', 'manifest-invalid')
            requested = Path(project_root) if project_root is not None else Path(manifest['project'])
            if not requested.is_absolute():
                raise CleanupError('unconfirmable', 'project-not-absolute')
            root = requested.resolve(strict=True)
            if str(root) != manifest['project']:
                raise CleanupError('unconfirmable', 'manifest-project-mismatch')
            verified_quarantine = validate_quarantine(root, quarantine)
            candidates = _restore_entries(manifest, root, verified_quarantine / raw.name)
            with _open_relative_directory(volume_fd, root.parts[1:]) as root_fd:
                return _restore_batch(root, root_fd, batch_fd, candidates)
    except CleanupError as error:
        return {'status': error.status, 'reason': error.reason, 'detail': error.detail, 'restored': []}
    except OSError as error:
        return {'status': 'unconfirmable', 'reason': 'restore-path-invalid', 'detail': str(error), 'restored': []}


def purge(quarantine, older_than_seconds: int = 24 * 3600, now: float | None = None) -> dict:
    """Delete quarantine batches older than the retention window. Only there."""
    raw = Path(quarantine)
    if not raw.is_absolute():
        return {'status': 'unconfirmable', 'reason': 'quarantine-not-absolute', 'removed': []}
    try:
        info = os.lstat(raw)
    except OSError:
        return {'status': 'unconfirmable', 'reason': 'quarantine-missing', 'removed': []}
    if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode):
        return {'status': 'unconfirmable', 'reason': 'quarantine-not-directory', 'removed': []}
    root = raw.resolve(strict=True)
    if root == Path(root.anchor):
        return {'status': 'unconfirmable', 'reason': 'quarantine-volume-root', 'removed': []}
    threshold = (now if now is not None else time.time()) - older_than_seconds
    removed = []
    for entry in sorted(os.scandir(root), key=lambda item: item.name):
        if not entry.is_dir(follow_symlinks=False):
            continue
        if entry.stat(follow_symlinks=False).st_mtime >= threshold:
            continue
        try:
            if sys.platform == 'linux':
                from fcntl import LOCK_EX, LOCK_NB, flock

                with _open_directory(entry.path) as fd:
                    flock(fd, LOCK_EX | LOCK_NB)
                    shutil.rmtree(entry.path)
            else:
                shutil.rmtree(entry.path)
        except (BlockingIOError, FileNotFoundError):
            continue
        removed.append(entry.name)
    return {'status': 'purged', 'removed': removed, 'quarantine': str(root)}
