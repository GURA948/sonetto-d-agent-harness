"""Atomic adoption and rollback in the isolated project's Git repository."""
import re
import subprocess

from team import checked_id

STABLE_REF = 'refs/sonetto/stable'
ZERO_SHA = '0' * 40


def ref(repo, name):
    result = subprocess.run(['git', '-C', str(repo), 'rev-parse', '--verify', '--quiet', name],
                            capture_output=True, text=True, check=False)
    if result.returncode == 1:
        return None
    result.check_returncode()
    return result.stdout.strip()


def stable(repo, base):
    return ref(repo, STABLE_REF) or base


def change(repo, base, release, request, *, rollback=False):
    release_id = checked_id(release['receiptId'])
    decision = checked_id(request['decisionId'])
    sha = release['sha']
    expected = request['expectedStableSha']
    if not re.fullmatch(r'[0-9a-f]{40}', expected):
        raise ValueError('invalid stable SHA')
    prefix = f'refs/sonetto/adoptions/{release_id}'
    adopted = f'{prefix}/adopted'
    previous = f'{prefix}/previous'
    rolled_back = f'{prefix}/rolled-back'
    approval = f'{prefix}/approvals/{decision}'
    decision_ref = f'refs/sonetto/decisions/{decision}'
    current = ref(repo, STABLE_REF)

    if rollback:
        prior = ref(repo, previous)
        if ref(repo, rolled_back):
            return (ref(repo, approval) == prior and expected == sha)
        if not prior or current != sha or expected != sha or ref(repo, adopted) != sha or ref(repo, decision_ref):
            # Rollback requires its own upstream user decision.
            return False
        commands = [f'update {STABLE_REF} {prior} {sha}', f'create {rolled_back} {prior}',
                    f'create {approval} {prior}', f'create {decision_ref} {prior}']
    else:
        if ref(repo, adopted):
            return ref(repo, approval) == sha and ref(repo, previous) == expected and not ref(repo, rolled_back)
        if (current or base) != expected or expected == sha or ref(repo, decision_ref):
            return False
        commands = [f'update {STABLE_REF} {sha} {current or ZERO_SHA}', f'create {adopted} {sha}',
                    f'create {previous} {expected}', f'create {approval} {sha}', f'create {decision_ref} {sha}']
    subprocess.run(['git', '-C', str(repo), 'update-ref', '--stdin'],
                   input='\n'.join(commands) + '\n', text=True, check=True, capture_output=True)
    return True
