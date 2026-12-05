"""Repeatable HTTP acceptance of the isolated product adapter using synthetic Sonetto IDs."""
import argparse
import hashlib
import json
from pathlib import Path
import time
from urllib.error import HTTPError
from urllib.request import Request, urlopen


PROJECT = 'adapter-trial-20261125'
BINDING = {'sessionId': 'trial-origin-session', 'guraSessionId': 'trial-gura-session',
           'workspaceId': 'trial-authorized-workspace'}
ROLE = {'requestId': 'trial-role-create', 'slug': 'csv-case-specialist', 'name': 'CSV Case Specialist',
        'description': 'Focus Summary CSV tests, BOM checks, edge cases and reviewer input.',
        'instructions': 'Use peer_send to give the selected implementer brief CSV edge cases and expected checks.',
        'model': '', 'mode': 'advise'}
TASK = {'requestId': 'trial-task-create', 'taskId': 'trial-sonetto-task', 'sourceTurnId': 'trial-origin-turn',
        'generation': 2, 'brief': 'Implement Focus Summary using the checked-in acceptance specification. '
        'Assign pre-implementation CSV edge-case advice to the configured csv-case-specialist.'}
TASK_PATH = f"/tasks/{TASK['requestId']}"


class Client:
    def __init__(self, base, token):
        self.project = f'{base.rstrip("/")}/v1/projects/{PROJECT}'
        self.token = token

    def call(self, path='', method='GET', value=None, expected=200, auth=True):
        body = json.dumps(value).encode() if value is not None else None
        headers = {'Content-Type': 'application/json'}
        if auth:
            headers['Authorization'] = f'Bearer {self.token}'
        request = Request(self.project + path, body, headers, method=method)
        try:
            with urlopen(request, timeout=42) as response:
                status, data = response.status, json.load(response)
        except HTTPError as error:
            status, data = error.code, json.load(error)
        if status != expected:
            raise AssertionError((method, path, status, data))
        return data


def start(client):
    assert client.call(expected=401, auth=False)['error'] == 'unauthorized'
    binding = client.call('', 'PUT', BINDING)
    assert client.call('', 'PUT', BINDING) == binding
    assert client.call('', 'PUT', {**BINDING, 'sessionId': 'unrelated-session'}, 409)['error'] == 'project_binding_conflict'
    role = client.call('/roles', 'POST', ROLE)
    assert client.call('/roles', 'POST', ROLE) == role
    assert client.call('/roles')['roles'] == [role]
    assert client.call('/roles', 'POST', {**ROLE, 'name': 'Different role'}, 409)['error'] == 'role_request_conflict'
    started = client.call('/tasks', 'POST', TASK, 202)
    assert client.call('/tasks', 'POST', TASK, 202)['paperclip']['planIssueId'] == started['paperclip']['planIssueId']
    assert client.call('/tasks', 'POST', {**TASK, 'sourceTurnId': 'another-turn'}, 409)['error'] == 'task_request_conflict'
    return {'mapping': binding, 'role': role, 'task': started}


def verify(client, seconds):
    phases = []
    deadline = time.monotonic() + seconds
    while True:
        current = client.call(TASK_PATH)
        state = current['status']
        if not phases or state != phases[-1]:
            phases.append(state)
            print(f"{state} {current['paperclip']['issueId']}", flush=True)
        if state in ('approved', 'delivered'):
            break
        if state in ('blocked', 'invalidated', 'cancelled') or time.monotonic() >= deadline:
            raise AssertionError(f'Run is {state}; inspect original Paperclip runs before retrying')
        time.sleep(3)

    role = client.call('/roles')['roles'][0]
    assert any(turn['agentId'] == role['agentId'] and turn['calls'] for turn in current['turns'])
    returns = current['reviews']['returns']
    approval = current['reviews']['approval']
    assert returns and approval
    rejected = returns[-1]
    assert rejected['sha'] != approval['sha'] and rejected['target'] == current['candidate']['base']
    assert rejected['assignee'] == current['candidate']['owner'] != approval['reviewer']
    assert rejected['employeeSessionId'] == current['candidate']['session']
    developer_runs = [turn for turn in current['turns'] if turn['agentId'] == rejected['assignee']]
    assert len(developer_runs) >= 2 and {turn['sessionId'] for turn in developer_runs} == {rejected['employeeSessionId']}
    assert any(turn['resumed'] and turn['runId'] == rejected['runId'] for turn in developer_runs)
    final = {'generation': TASK['generation'], 'issueId': current['paperclip']['issueId'],
             'sha': approval['sha'], 'runId': approval['runId']}
    negatives = [
        client.call(TASK_PATH + '/finalize', 'POST', {**final, 'generation': TASK['generation'] - 1}, 409),
        client.call(TASK_PATH + '/finalize', 'POST', {**final, 'sha': rejected['sha']}, 409),
        client.call(TASK_PATH + '/finalize', 'POST', {**final, 'runId': rejected['reviewerRunId']}, 409),
    ]
    assert [reply['error'] for reply in negatives] == ['stale_generation', *(['stale_or_unapproved_candidate'] * 2)]
    completed = client.call(TASK_PATH + '/finalize', 'POST', final)
    assert completed['status'] == 'delivered'
    assert client.call(TASK_PATH + '/finalize', 'POST', final)['delivery'] == completed['delivery']
    assert client.call(TASK_PATH)['delivery'] == completed['delivery']
    artifact = client.call(TASK_PATH + '/artifact')
    assert hashlib.sha256(artifact.pop('content').encode()).hexdigest() == artifact['sha256']
    assert artifact['sha'] == final['sha']
    return {'observedStatuses': phases, 'beforeFinalize': current, 'staleRequests': negatives,
            'finalizeInput': final, 'completed': completed, 'artifact': artifact}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=('start', 'verify'))
    parser.add_argument('--token-file', required=True, type=Path)
    parser.add_argument('--output', required=True, type=Path)
    parser.add_argument('--base', default='http://127.0.0.1:33125')
    parser.add_argument('--seconds', default=600, type=int)
    args = parser.parse_args()
    client = Client(args.base, args.token_file.read_text().strip())
    result = start(client) if args.action == 'start' else verify(client, args.seconds)
    args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    print(f'Verified {args.action}: {args.output}', flush=True)
