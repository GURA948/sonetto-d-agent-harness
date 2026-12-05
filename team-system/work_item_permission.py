"""Persist a work-item revocation independently of its model process."""
from contextlib import contextmanager
from fcntl import LOCK_EX, flock

from team import checked_id, load_optional, save


def revoked(root, issue):
    return (root / f'work-item-revoked-{checked_id(issue)}.json').is_file()


@contextmanager
def publication(root, issue):
    issue = checked_id(issue)
    with (root / f'work-item-authority-{issue}.lock').open('a') as lock:
        flock(lock, LOCK_EX)
        yield not revoked(root, issue)


def revoke(root, issue, generation):
    """Called under the issue's publication lock and the adapter project lock."""
    path = root / f'work-item-revoked-{checked_id(issue)}.json'
    prior = load_optional(path)
    record = {'issueId': issue, 'generation': generation}
    if prior is not None and prior != record:
        raise RuntimeError('Revocation identity changed')
    if prior is None:
        save(path, record)
    return record
