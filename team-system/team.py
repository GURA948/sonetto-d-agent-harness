#!/usr/bin/env python3
"""Single-team Sonetto routing and Paperclip Process worker for the portal demo."""
import argparse
import hashlib
import hmac
from http.client import HTTPConnection, HTTPException
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import sqlite3
import subprocess
import sys
import time
import urllib.error
import urllib.request
from urllib.parse import urlsplit
import uuid

import harness

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
GROUP = os.environ.get('TEAM_GROUP', 'portal')
if not re.fullmatch(r'[a-z][a-z0-9-]{0,30}', GROUP):
    raise ValueError('invalid group name')
STATE = ROOT / 'environments' / 'teams' / GROUP
BASE = f"http://127.0.0.1:{int(os.environ.get('TEAM_PORT', '33117'))}/api"
KEY = os.environ.get('PAPERCLIP_API_KEY')
AGENT = os.environ.get('PAPERCLIP_AGENT_ID')
RUN = os.environ.get('PAPERCLIP_RUN_ID')
HEARTBEAT = {'heartbeat': {'enabled': True, 'wakeOnDemand': True, 'intervalSec': 0}}
VALID_ROLES = ('gura', 'developer', 'helper', 'reviewer')


def http(path, data=None, method=None, agent=True):
    headers = {'Content-Type': 'application/json'}
    if agent and KEY:
        headers.update(Authorization=f'Bearer {KEY}')
        headers['X-Paperclip-Run-Id'] = RUN
    req = urllib.request.Request(BASE + path, headers=headers, method=method,
                                 data=None if data is None else json.dumps(data).encode())
    try:
        with urllib.request.urlopen(req, timeout=20) as response:
            return json.load(response)
    except urllib.error.HTTPError as exc:
        raise RuntimeError(f'{req.get_method()} {path} {exc.code}: {exc.read().decode()}') from exc


def guardian_resume_configured():
    return (os.environ.get('SONETTO_GUARDIAN_NATIVE_WAIT') == '1'
            and bool(os.environ.get('SONETTO_GUARDIAN_RESUME_BOARD_TOKEN_FILE'))
            and bool(os.environ.get('SONETTO_GUARDIAN_RESUME_ATTESTATION_FILE')))


class GuardianBoardError(RuntimeError):
    def __init__(self, status):
        super().__init__('Paperclip Guardian request was not confirmed')
        self.status = status


def guardian_resume_attestation(key, issue, wait_run, data):
    fields = [data[name] for name in ('projectId', 'taskId', 'generation', 'requestId', 'sourceTurnId', 'expiresAt')]
    payload = json.dumps(['sonetto.guardian.resume.v1', issue, wait_run, *fields],
                         ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    return hmac.new(key, payload, hashlib.sha256).hexdigest()


def guardian_board_http(path, data=None):
    if KEY or AGENT or RUN or not guardian_resume_configured():
        raise GuardianBoardError(403)
    try:
        token = Path(os.environ['SONETTO_GUARDIAN_RESUME_BOARD_TOKEN_FILE']).read_text(encoding='ascii').strip()
    except (OSError, UnicodeError) as error:
        raise GuardianBoardError(403) from error
    if not re.fullmatch(r'pcp_board_[a-f0-9]{48}', token):
        raise GuardianBoardError(403)
    endpoint = urlsplit(BASE)
    if endpoint.scheme != 'http' or endpoint.hostname != '127.0.0.1' or endpoint.path != '/api':
        raise GuardianBoardError(403)
    headers = {'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'}
    if data is not None and path.endswith('/resume'):
        _, _, issue, _, wait_run, _ = path.split('/')
        try:
            secret = Path(os.environ['SONETTO_GUARDIAN_RESUME_ATTESTATION_FILE']).read_text(encoding='ascii').strip()
            if not re.fullmatch(r'[a-f0-9]{64}', secret):
                raise ValueError('Invalid Guardian attestation key')
            headers['X-Sonetto-Guardian-Attestation'] = guardian_resume_attestation(bytes.fromhex(secret), issue, wait_run, data)
        except (OSError, UnicodeError, ValueError) as error:
            raise GuardianBoardError(403) from error
    conn = HTTPConnection('127.0.0.1', endpoint.port, timeout=3)
    try:
        conn.request('GET' if data is None else 'POST', '/api' + path,
                     body=None if data is None else json.dumps(data), headers=headers)
        with conn.getresponse() as response:
            if not 200 <= response.status < 300:
                raise GuardianBoardError(response.status)
            return json.loads(response.read(262145).decode('utf-8'))
    except (OSError, HTTPException, UnicodeError, ValueError) as error:
        raise GuardianBoardError(503) from error
    finally:
        conn.close()


def save(path, value):
    tmp = path.with_name(path.name + '.' + uuid.uuid4().hex + '.tmp')
    tmp.write_text(json.dumps(value, indent=2) + '\n')
    tmp.replace(path)


def checked_id(value):
    return str(uuid.UUID(value))


def project_root(key):
    return STATE / 'projects' / checked_id(key)


def git(cwd, *args):
    return subprocess.check_output(['git', '-C', str(cwd), *args], text=True).strip()


def load_optional(path):
    return json.loads(path.read_text()) if path.exists() else None


def wait_for(callback, description, seconds=85):
    expires = time.monotonic() + seconds
    while time.monotonic() < expires:
        result = callback()
        if result:
            return result
        time.sleep(1)
    raise TimeoutError(description)


def event(root, name, **facts):
    path = root / 'events.jsonl'
    line = json.dumps({'event': name, 'time': time.time(), **facts})
    with path.open('a') as file:
        file.write(line + '\n')
    print(line, flush=True)


def agent_spec(key, role, manager=None, *, live=False):
    body = {
        'name': role, 'role': 'ceo' if role == 'gura' else 'engineer',
        'adapterType': 'process', 'runtimeConfig': HEARTBEAT,
        'adapterConfig': {'command': sys.executable,
                          'args': [str(HERE / ('live_project.py' if live else 'team.py')), 'process', key, role],
                          'cwd': str(project_root(key)), 'timeoutSec': 275 if live else 95,
                          'env': {'TEAM_GROUP': GROUP, 'TEAM_PORT': BASE.split(':')[-1].split('/')[0]}},
    }
    if manager:
        body['reportsTo'] = manager
    if role == 'gura':
        body['permissions'] = {'canCreateAgents': True}
        if live and os.environ.get('SONETTO_GUARDIAN_NATIVE_WAIT') == '1':
            body['adapterConfig']['sonettoGuardianResourceWait'] = True
            body['adapterConfig']['env']['SONETTO_GUARDIAN_NATIVE_WAIT'] = '1'
    return body


def create_agent(company, key, role, manager=None, *, live=False):
    if role not in VALID_ROLES or KEY:
        raise RuntimeError('only the local group provisioner may register host process configurations')
    return http(f'/companies/{company}/agents', agent_spec(key, role, manager, live=live))['id']


def new_issue(root, route, phase, actor, parent=None, blocked_by=None):
    key = root.name
    body = {'projectId': route['project'], 'title': f'[{key}] {phase}',
            'description': json.dumps({'phase': phase, 'module': 'api/portal.py'}),
            'assigneeAgentId': actor, 'status': 'todo',
            'idempotencyKey': f'{key}:{phase}'}
    if parent:
        body['parentId'] = parent
    if blocked_by:
        body['blockedByIssueIds'] = [blocked_by]
    issue = http(f"/companies/{route['company']}/issues", body)
    event(root, 'issue_dispatched', phase=phase, issue=issue['id'], actor=actor)
    return issue['id']


def run_actor(root, issue, actor, cwd, prompt, actions=(), answer='completed'):
    result = harness.run(root, actor, 'assistant' if actor == 'sonetto' else 'worker',
                         cwd, issue, prompt, list(actions), answer, VALID_ROLES)
    event(root, 'harness_receipt', **result)
    return result


def mirror_messages(root, issue, role):
    database = root / 'messages.sqlite'
    if not database.exists():
        return
    with sqlite3.connect(database) as connection:
        rows = connection.execute(
            'SELECT id, recipient, body, reply_to FROM messages WHERE sender=? AND issue=? ORDER BY rowid',
            (role, issue)).fetchall()
    for message, recipient, body, reply in rows:
        key = str(uuid.uuid5(uuid.NAMESPACE_URL, message + ':' + issue))
        http(f'/issues/{issue}/comments', {'body': f'Peer message {message} → {recipient}; reply to {reply or "—"}\n\n{body}',
                                           'clientRequestId': key})
        event(root, 'peer_message_mirrored', message=message, recipient=recipient, replyTo=reply)


def command(*parts):
    return ('pi_bash', {'command': shlex.join([str(p) for p in parts]), 'timeout': 20})


def manager(root, issue, route):
    plan = {'helper': 'advise', 'developer': 'implement', 'reviewer': 'review'}
    outcome = run_actor(root, issue, 'gura', root, 'Plan the portal work and assign separate development and review roles.',
                        answer=json.dumps(plan))
    parsed = json.loads(outcome['text'])
    if parsed != plan:
        raise RuntimeError('unsupported plan for this demonstration')
    save(root / 'provision-request.json', {'gura': AGENT, 'planIssue': issue, 'roles': list(parsed)})
    new_route = wait_for(lambda: load_optional(root / 'provision-result.json'), 'group role provisioning', 35)
    actors = new_route['actors']
    route['actors'] = actors
    route['owners'] = {'api/portal.py': actors['developer']}
    route['planIssue'] = issue
    save(root / 'route.json', route)
    advice = new_issue(root, route, 'advise', actors['helper'], issue)
    implement = new_issue(root, route, 'implement', actors['developer'], issue, advice)
    new_issue(root, route, 'acknowledge', actors['helper'], issue, implement)
    http(f'/issues/{issue}', {'status': 'done', 'comment': 'Gura created and registered the trio and module ownership.'}, 'PATCH')
    event(root, 'gura_team_assembled', issue=issue, actors=actors)


def developer(root, issue, route, phase, role='developer'):
    successor = role == 'helper'
    repo = root / ('helper-repair' if successor else 'developer')
    info = json.loads((root / 'delivery.json').read_text()) if phase == 'repair' else None
    handover = load_optional(root / 'handover.json') if successor else None
    if info and info['owner'] != AGENT:
        if not handover or handover['original'] != info['owner'] or handover['successor'] != AGENT:
            raise RuntimeError('repair offer does not match the saved employee or handover')
    actions = [('peer_inbox', {})]
    if not info:
        actions += [('peer_send', {'id': 'search-reply', 'to': 'helper', 'replyTo': 'helper:search-advice',
                                   'text': 'I kept the account filter in scope. Could you confirm the handoff and flag any test case I missed?'})]
    actions += [command(sys.executable, HERE / 'portal_change.py', phase),
                command(sys.executable, '-B', '-m', 'unittest', 'discover', '-s', 'tests')]
    receipt = run_actor(root, issue, 'helper-repair' if successor else 'developer', repo,
                        'Repair Unicode case folding and retain tenant scoping.' if info else 'Implement case-insensitive attachment search.',
                        actions)
    if info and not successor and (not receipt['resumed'] or receipt['sessionId'] != info['developerSession']):
        raise RuntimeError('original developer session was not resumed')
    if git(repo, 'status', '--porcelain'):
        git(repo, 'add', 'api/portal.py')
        git(repo, 'commit', '-m', phase + ': case-insensitive search')
    sha = git(repo, 'rev-parse', 'HEAD')
    if sha == git(root / 'repository', 'rev-parse', 'main'):
        raise RuntimeError('empty candidate')
    save(root / ('candidate-' + issue + '.json'), {'sha': sha, 'owner': AGENT, 'session': receipt['sessionId'], 'phase': phase})
    mirror_messages(root, issue, 'developer')
    stage = {'id': str(uuid.uuid5(uuid.NAMESPACE_URL, issue)), 'type': 'review',
             'participants': [{'type': 'agent', 'agentId': route['actors']['reviewer']}]}
    http(f'/issues/{issue}', {'status': 'in_review', 'executionPolicy': {'stages': [stage]},
                              'comment': f'Harness candidate {sha} session {receipt["sessionId"]}'}, 'PATCH')


def reviewer(root, issue, route):
    candidate = json.loads((root / ('candidate-' + issue + '.json')).read_text())
    sha = candidate['sha']
    snapshot = root / 'reviewer'
    snapshot.mkdir(exist_ok=True)
    tree = subprocess.check_output(['git', '-C', str(root / 'repository'), 'archive', sha])
    subprocess.run(['tar', '-x', '-C', str(snapshot)], input=tree, check=True)
    phase = candidate['phase']
    run_actor(root, issue, 'reviewer', snapshot, f'Independently verify candidate {sha}.',
              [command(sys.executable, '-B', HERE / 'portal_check.py', phase)])
    save(root / ('review-' + issue + '.json'), {'sha': sha, 'reviewer': AGENT, 'issue': issue})
    http(f'/issues/{issue}', {'status': 'done', 'comment':
         f'kind: review\ndecision: approved\n\nIndependent SHA-bound checks passed for {sha}'}, 'PATCH')
    event(root, 'review_approved', actor=AGENT, issue=issue, sha=sha)


def process(key, role):
    if not (KEY and AGENT and RUN) or role not in VALID_ROLES:
        raise RuntimeError('Paperclip agent run identity required')
    root = project_root(key)
    route = json.loads((root / 'route.json').read_text())
    if route['company'] != os.environ.get('PAPERCLIP_COMPANY_ID'):
        raise RuntimeError('wrong company')
    expected = route.get('actors', {}).get(role)
    if expected and expected != AGENT:
        raise RuntimeError('wrong employee')
    run = http(f'/heartbeat-runs/{checked_id(RUN)}')
    issue = run.get('issueId')
    if not issue:
        return
    if run['agentId'] != AGENT or run['companyId'] != route['company']:
        raise RuntimeError('run identity mismatch')
    item = http('/issues/' + checked_id(issue))
    if item['projectId'] != route['project'] or item['assigneeAgentId'] != AGENT:
        return
    if item['status'] not in ('todo', 'in_progress', 'in_review'):
        return
    if any(blocker['status'] not in ('done', 'cancelled') for blocker in item.get('blockedBy') or []):
        return
    for tag in ('v1.0.0', 'v1.0.1'):
        previous = load_optional(root / (tag + '.json'))
        if previous and previous['issue'] == issue:
            event(root, 'released_work_not_reexecuted', issue=issue, sha=previous['sha'])
            return
    phase = json.loads(item['description'])['phase']
    if role == 'reviewer':
        if item['status'] == 'in_review':
            reviewer(root, issue, route)
        return
    http(f'/issues/{issue}/checkout', {'agentId': AGENT, 'expectedStatuses': ['todo', 'in_progress']})
    event(root, 'issue_claimed', issue=issue, actor=AGENT, run=RUN)
    if role == 'gura' and phase == 'plan':
        manager(root, issue, route)
    elif role == 'gura' and phase == 'triage':
        owner = route['owners']['api/portal.py']
        release = load_optional(root / 'v1.0.0.json')
        session = release['developerSession']
        session_dir = root / 'actors' / 'developer' / 'dsh' / 'sessions'
        records = list(session_dir.glob(f'*/{session}/session.v4.jsonl*'))
        run_actor(root, issue, 'gura', root,
                  'Route the Unicode regression to its module owner or arrange a recorded handover if the session is unavailable.')
        if not records:
            successor = route['actors']['helper']
            handover = {'original': owner, 'originalSession': session, 'successor': successor,
                        'fromRelease': release['sha'], 'reason': 'recorded session files unavailable'}
            if not (root / 'helper-repair').exists():
                git(root / 'repository', 'worktree', 'add', '-b', 'employee/successor-repair', str(root / 'helper-repair'), 'main')
            save(root / 'handover.json', handover)
            event(root, 'gura_reassigned_unavailable_session', **handover)
            owner = successor
        new_issue(root, route, 'repair', owner, issue)
        http(f'/issues/{issue}', {'status': 'done', 'comment': f'Repair assigned to recorded employee {owner}.'}, 'PATCH')
    elif role == 'helper' and phase in ('advise', 'acknowledge'):
        actions = [('peer_inbox', {})]
        if phase == 'advise':
            actions.append(('peer_send', {'id': 'search-advice', 'to': 'developer',
                                         'text': 'Keep the account predicate. Verify the exact candidate commit independently.'}))
        if phase == 'acknowledge':
            actions.append(('peer_send', {'id': 'search-ack', 'to': 'developer', 'replyTo': 'developer:search-reply',
                                         'text': 'Handoff received. Please verify an identically named attachment from another account remains excluded.'}))
        result = run_actor(root, issue, role, root, f'{phase} on attachment search.', actions)
        if phase == 'acknowledge':
            trace = (root / 'actors' / role / (issue + '.jsonl')).read_text()
            if 'search-reply' not in trace:
                raise RuntimeError('helper did not receive the developer reply')
        mirror_messages(root, issue, role)
        http(f'/issues/{issue}', {'status': 'done', 'comment': f'Peer collaboration completed in {result["sessionId"]}.'}, 'PATCH')
    elif (role == 'developer' and phase in ('implement', 'repair')) or (role == 'helper' and phase == 'repair'):
        developer(root, issue, route, phase, role)
    else:
        raise RuntimeError(f'unsupported task for role: {role}/{phase}')


def await_done(issue):
    return wait_for(lambda: (current := http('/issues/' + issue))['status'] == 'done' and current,
                    f'issue {issue} did not reach done')


def issue_by_phase(root, route, phase):
    def find():
        return next((i['id'] for i in http(f"/companies/{route['company']}/issues")
                     if i['title'] == f'[{root.name}] {phase}'), None)
    return wait_for(find, phase)


def deliver(root, issue, route, tag):
    issue_state = await_done(issue)
    candidate = json.loads((root / ('candidate-' + issue + '.json')).read_text())
    review = json.loads((root / ('review-' + issue + '.json')).read_text())
    comments = http(f'/issues/{issue}/comments')
    if (review['sha'] != candidate['sha'] or review['reviewer'] != route['actors']['reviewer']
            or not any(c.get('authorAgentId') == review['reviewer'] and
                       f'passed for {candidate["sha"]}' in c.get('body', '') for c in comments)):
        raise RuntimeError('SHA-bound approval missing')
    repo = root / 'repository'
    git(repo, 'merge', '--ff-only', candidate['sha'])
    subprocess.run([sys.executable, '-B', str(HERE / 'portal_check.py'), candidate['phase']], cwd=repo, check=True)
    git(repo, 'tag', tag, candidate['sha'])
    release = {'issue': issue, 'sha': candidate['sha'], 'tag': tag,
               'owner': candidate['owner'], 'developerSession': candidate['session'], 'project': route['project']}
    save(root / 'delivery.json', release)
    save(root / (tag + '.json'), release)
    if tag == 'v1.0.1' and candidate['owner'] != route['owners']['api/portal.py']:
        route['owners']['api/portal.py'] = candidate['owner']
        save(root / 'route.json', route)
    http(f'/issues/{issue}/comments', {'body': f'Delivered {tag}: verified target SHA {candidate["sha"]}', 'reopen': False, 'resume': False})
    dependencies = issue_state.get('blockedBy') or []
    if dependencies:
        save(root / ('dependencies-' + issue + '.json'), dependencies)
    # Close the released slice and detach active assignment triggers. Ownership
    # for future work remains in route.json and the immutable release receipt.
    closed = http(f'/issues/{issue}', {'status': 'done', 'assigneeAgentId': None, 'blockedByIssueIds': []}, 'PATCH')
    if closed['status'] != 'done' or closed['assigneeAgentId'] is not None:
        raise RuntimeError('failed to clear the released work from scheduling')
    event(root, 'released', **release)


def launch():
    key = str(uuid.uuid4())
    root = project_root(key)
    root.mkdir(parents=True)
    print(f'PROJECT_KEY={key}', flush=True)
    repo = root / 'repository'
    shutil.copytree(ROOT / 'fixtures/source', repo, ignore=shutil.ignore_patterns('__pycache__'))
    git(repo, 'init', '-b', 'main')
    git(repo, 'config', 'user.name', 'Sonetto Team')
    git(repo, 'config', 'user.email', 'lab@localhost')
    git(repo, 'add', '.')
    git(repo, 'commit', '-m', 'Portal baseline')
    git(repo, 'worktree', 'add', '-b', 'employee/search', str(root / 'developer'))
    assignment = run_actor(root, 'project-routing', 'sonetto', root,
                           'Route the attachment portal project to the selected development team.', answer=GROUP)
    if assignment['text'].strip() != GROUP:
        raise RuntimeError('assistant returned an unregistered development group')
    company = http('/companies', {'name': f'{GROUP} {key[:8]}'})['id']
    project = http(f'/companies/{company}/projects', {'name': 'Attachment portal'})['id']
    route = {'group': GROUP, 'company': company, 'project': project, 'fixtureDigest':
             hashlib.sha256((repo / 'api/portal.py').read_bytes()).hexdigest()}
    save(root / 'route.json', route)
    event(root, 'sonetto_project_routed', group=GROUP, company=company, project=project)
    gura = create_agent(company, key, 'gura')
    plan = new_issue(root, route, 'plan', gura)
    requested = wait_for(lambda: load_optional(root / 'provision-request.json'), 'Gura did not request roles')
    if requested != {'gura': gura, 'planIssue': plan, 'roles': ['helper', 'developer', 'reviewer']}:
        raise RuntimeError('Gura provisioning request does not match the fixed role catalogue')
    actors = {'gura': gura}
    for role in requested['roles']:
        actors[role] = create_agent(company, key, role, gura)
    save(root / 'provision-result.json', {'actors': actors})
    event(root, 'group_roles_provisioned', actors=actors, requestedBy=gura)
    await_done(plan)
    finish(key)


def finish(key):
    root = project_root(key)
    route = json.loads((root / 'route.json').read_text())
    advise = issue_by_phase(root, route, 'advise')
    await_done(advise)
    work = issue_by_phase(root, route, 'implement')
    await_done(work)
    reply = issue_by_phase(root, route, 'acknowledge')
    await_done(reply)
    deliver(root, work, route, 'v1.0.0')


def repair(key):
    root = project_root(key)
    route = json.loads((root / 'route.json').read_text())
    prior = json.loads((root / 'delivery.json').read_text())
    if prior['tag'] != 'v1.0.0':
        raise RuntimeError('fixture repair already released')
    result = subprocess.run([sys.executable, '-B', str(HERE / 'portal_check.py'), 'repair'],
                            cwd=root / 'repository', capture_output=True, text=True)
    if result.returncode == 0 or 'UNICODE_SEARCH' not in result.stderr:
        raise RuntimeError('expected Unicode defect was not reproduced')
    event(root, 'post_delivery_bug_reproduced', previous=prior['sha'], originalOwner=prior['owner'])
    triage = new_issue(root, route, 'triage', route['actors']['gura'], route['planIssue'])
    await_done(triage)
    issue = issue_by_phase(root, route, 'repair')
    deliver(root, issue, route, 'v1.0.1')


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('action', choices=('launch', 'finish', 'repair', 'process'))
    parser.add_argument('key', nargs='?')
    parser.add_argument('role', nargs='?')
    args = parser.parse_args()
    if args.action == 'launch':
        launch()
    elif args.action == 'finish':
        finish(args.key)
    elif args.action == 'repair':
        repair(args.key)
    else:
        process(args.key, args.role)
