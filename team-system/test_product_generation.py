"""Regress generation replacement after a confirmed invalidation."""
import hashlib
from fcntl import LOCK_EX, flock
import json
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
import threading
from time import time_ns
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit
from urllib.request import Request, urlopen
import uuid

from http.server import ThreadingHTTPServer

import candidate_adoption
import work_item_permission
import focus_check
import generation_store
import live_harness
import live_project
import product_adapter
import resource_guardian_admission as admission
import role_profiles
import team


CATALOG = {'defaultModel': 'flash', 'models': [
    {'id': 'flash', 'reasoningLevels': ['high'], 'defaultReasoningLevel': 'high'},
]}
PRESSURE = admission.decide({'status': 'unsupported'})
HEALTHY = admission.decide({'status': 'ok', 'memory': {'status': 'ok', 'level': 'ok'}})


def uuid4():
    return str(uuid.uuid4())


class Native:
    """Minimal Paperclip issue API used by the adapter's real code paths."""

    def __init__(self, company, project):
        self.company = company
        self.project = project
        self.issues = {}
        self.comments = {}
        self.runs = {}
        self.posts = []
        self.lose_next_create = None
        self.wait_requests = []
        self.wait_receipts = {}
        self.lose_next_wait = None

    def copy(self, row):
        return {key: (value.copy() if isinstance(value, dict) else value)
                for key, value in row.items()}

    def __call__(self, path, data=None, method=None, agent=True):
        target = urlsplit(path)
        path, query = target.path, parse_qs(target.query)
        if path == f'/companies/{self.company}/issues' and data is None:
            rows = sorted(self.issues.values(), key=lambda row: row['id'])
            if query:
                rows = [row for row in rows if row['projectId'] == query['projectId'][0]
                        and row['id'] > query.get('afterId', [''])[0]
                        and ('parentId' not in query or row.get('parentId') == query['parentId'][0])]
            return [self.copy(row) for row in rows[:int(query.get('limit', [len(rows)])[0])]]
        if path == f'/companies/{self.company}/issues':
            self.posts.append(data)
            loss, self.lose_next_create = self.lose_next_create, None
            if loss == 'before':
                raise TimeoutError('fixture dropped request before commit')
            for row in self.issues.values():
                # Paperclip also reuses an open issue with the same title in the
                # same project; generation isolation must give it a new title.
                if (row['projectId'] == data['projectId']
                        and (row.get('idempotencyKey') == data.get('idempotencyKey')
                             or row['title'] == data.get('title'))):
                    return self.copy(row)
            issue = {'id': uuid4(), **data, 'companyId': self.company,
                     'projectId': data['projectId'], 'status': data.get('status', 'todo'),
                     'assigneeAgentId': data.get('assigneeAgentId'), 'executionState': {},
                     'blockedBy': [{'id': key, 'status': self.issues[key]['status']}
                                   for key in data.get('blockedByIssueIds', [])]}
            self.issues[issue['id']] = issue
            if loss == 'after':
                raise TimeoutError('fixture dropped response after commit')
            return self.copy(issue)
        if path.startswith('/heartbeat-runs/'):
            return self.runs[path.split('/')[2]]
        if path.startswith('/issues/'):
            issue = path.split('/')[2]
            row = self.issues[issue]
            if path.endswith('/comments'):
                return list(self.comments.get(issue, []))
            if path.endswith('/sonetto-guardian-wait'):
                self.wait_requests.append(data)
                loss, self.lose_next_wait = self.lose_next_wait, None
                if loss == 'before':
                    raise TimeoutError('fixture dropped wait before commit')
                receipt = {**data, 'companyId': self.company, 'issueId': issue,
                           'agentId': team.AGENT, 'runId': team.RUN, 'statusVersion': 0}
                saved = self.wait_receipts.setdefault((issue, team.RUN), receipt)
                if loss == 'after':
                    raise TimeoutError('fixture dropped wait reply after commit')
                return {'wait': saved}
            if path.endswith('/checkout'):
                if row['status'] not in data['expectedStatuses'] or row['assigneeAgentId'] != data['agentId']:
                    raise AssertionError('fixture checkout refused')
                row['status'] = 'in_progress'
                return self.copy(row)
            if data is None:
                return self.copy(row)
            row.update({key: value for key, value in data.items() if key in (
                'status', 'assigneeAgentId', 'blockedByIssueIds', 'executionState', 'comment')})
            if 'comment' in data:
                self.comments.setdefault(issue, []).append({
                    'authorAgentId': row.get('assigneeAgentId') or row.get('reviewerAgentId'),
                    'body': data['comment']})
            return self.copy(row)
        raise AssertionError((path, data, method))


class GenerationTest(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.state = Path(directory.name)
        self.project_id = uuid4()
        self.binding = {'sessionId': 'sonetto', 'guraSessionId': 'gura', 'workspaceId': 'workspace'}
        self.company = uuid4()
        self.native_project = uuid4()
        self.actors = {role: uuid4() for role in ('gura', 'developer', 'helper', 'reviewer')}
        self.native = Native(self.company, self.native_project)
        for context in (
            patch.object(team, 'STATE', self.state),
            patch.object(team, 'http', side_effect=self.native),
            patch.object(live_project, 'http', side_effect=self.native),
            patch.object(live_harness, 'model_catalog', return_value=CATALOG),
            patch.object(live_project, 'independent_check', return_value={'checks': ['synthetic']}),
        ):
            context.start()
            self.addCleanup(context.stop)
        self.root = product_adapter.project_root(self.project_id)
        self.root.mkdir(parents=True)
        self.repo = self.root / 'repository'
        self.repo.mkdir()
        self.git('init', '-b', 'main')
        self.git('config', 'user.name', 'Generation Test')
        self.git('config', 'user.email', 'generation@localhost')
        (self.repo / focus_check.SOURCE).write_text('def main():\n    return 1\n')
        self.git('add', focus_check.SOURCE)
        self.git('commit', '-m', 'base')
        self.base = self.git('rev-parse', 'main')
        (self.root / 'route.json').write_text(json.dumps({
            'company': self.company, 'project': self.native_project,
            'actors': self.actors, 'base': self.base}))
        (self.root / 'roles.json').write_text('{}\n')
        (self.root / 'product-binding.json').write_text(json.dumps(self.binding))
        (self.root / 'product-role-seed.json').write_text(json.dumps({'roles': [], 'complete': True}))
        self.server = ThreadingHTTPServer(('127.0.0.1', 0), product_adapter.API)
        self.server.authorization = b'Bearer ' + b'a' * 64
        self.server.seed_review = False
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self.stop)

    def stop(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(3)

    def git(self, *args, cwd=None):
        return subprocess.check_output(['git', '-C', str(cwd or self.repo), *args], text=True).strip()

    def call(self, path, method='GET', payload=None):
        request = Request(
            f'http://127.0.0.1:{self.server.server_port}/v1/projects/{self.project_id}{path}',
            data=json.dumps(payload).encode() if payload is not None else None,
            headers={'Authorization': 'Bearer ' + 'a' * 64, 'Content-Type': 'application/json'},
            method=method)
        try:
            with urlopen(request, timeout=10) as response:
                return response.status, json.load(response)
        except HTTPError as response:
            with response:
                return response.code, json.load(response)

    def task(self, request, generation, brief='Implement the project'):
        return {'requestId': request, 'taskId': uuid4(), 'sourceTurnId': uuid4(),
                'generation': generation, 'brief': brief}

    def implement(self, plan, *, approved=True, generation=1):
        issue = uuid4()
        decision = uuid4()
        row = {'id': issue, 'companyId': self.company, 'projectId': self.native_project,
               'parentId': plan, 'title': ('Focus Summary / initial / implement' if generation == 1
                                          else f'Focus Summary / initial / implement - g{generation}'),
               'status': 'done', 'assigneeAgentId': None,
               'executionState': {'status': 'done', 'lastDecisionId': decision,
                                  'lastDecisionOutcome': 'approved' if approved else 'changes_requested'},
               'blockedBy': []}
        self.native.issues[issue] = row
        return issue, decision

    def scope(self, task):
        return generation_store.task_root(self.root, task)

    def candidate(self, task, issue, *, text='candidate', base=None):
        scope = self.scope(task)
        base = base or self.base
        self.git('checkout', '-b', f'candidate-{issue}', base)
        (self.repo / focus_check.SOURCE).write_text(f'def main():\n    return {text!r}\n')
        self.git('add', focus_check.SOURCE)
        self.git('commit', '-m', f'Focus Summary: initial\n\nPaperclip issue: {issue}')
        sha = self.git('rev-parse', 'HEAD')
        self.git('checkout', 'main')
        session = 'session-' + uuid4()
        run = uuid4()
        candidate = {'sha': sha, 'base': base, 'session': session, 'sessionRole': 'developer',
                     'role': 'developer', 'owner': self.actors['developer'], 'issue': issue,
                     'phase': 'initial', 'reviewer': 'reviewer', 'runId': run}
        reviewer_run = uuid4()
        approval = {'issue': issue, 'sha': sha, 'reviewer': self.actors['reviewer'],
                    'session': 'session-' + uuid4(), 'runId': reviewer_run, 'passed': True,
                    'checks': ['synthetic']}
        generation_store.save(scope / f'candidate-{issue}.json', candidate)
        generation_store.save(scope / f'review-{issue}.json', approval)
        generation_store.save(scope / f'turn-{issue}-developer.json', {
            'actor': 'developer', 'agentId': self.actors['developer'], 'issue': issue, 'runId': run,
            'sessionId': session, 'resumed': False, 'model': 'flash', 'reasoningLevel': 'high',
            'roleVersion': 'v1', 'calls': [{'name': 'project_check', 'status': 'completed'}]})
        self.native.comments.setdefault(issue, []).append({
            'authorAgentId': self.actors['reviewer'],
            'body': f'kind: review\ndecision: approved\n\nIndependent SHA-bound checks passed for {sha}'})
        return candidate, approval

    def finalize_payload(self, task, issue, candidate, approval):
        return {'generation': task['generation'], 'issueId': issue,
                'sha': candidate['sha'], 'runId': approval['runId']}

    def test_local_revocation_fences_publication_without_waiting_for_model(self):
        with patch.object(team, 'GROUP', 'gura-v12'):
            task = self.task('revoke', 1)
            _, snapshot = self.call('/tasks', 'POST', task)
            plan = snapshot['paperclip']['planIssueId']
            target, _ = self.implement(plan)
            sibling, _ = self.implement(plan)
            self.native.issues[target]['status'] = 'in_progress'
            self.native.issues[sibling]['status'] = 'in_progress'
            lock_path = self.root / f'issue-{target}.lock'
            payload = {'generation':1,'issueId':target}
            with lock_path.open('a') as running:
                flock(running, LOCK_EX)
                status, receipt = self.call('/tasks/revoke/revoke-work-item', 'POST', payload)
                self.assertEqual(status, 200)
                self.assertEqual(receipt['status'], 'cancelled')
                self.assertEqual(self.call('/tasks/revoke/revoke-work-item', 'POST', payload), (200, receipt))
            with work_item_permission.publication(self.root, target) as allowed:
                self.assertFalse(allowed)
            with work_item_permission.publication(self.root, sibling) as allowed:
                self.assertTrue(allowed)
            self.assertEqual(self.native.issues[sibling]['status'], 'in_progress')
            self.assertEqual(self.call('/tasks/revoke/revoke-work-item', 'POST',
                                       {**payload,'generation':2})[0], 409)

    def test_workflow_persists_partial_answers_and_dispatches_once(self):
        question = {'scenario': 'Opening history', 'question': 'Which date is the default?',
                    'options': 'Today or all dates', 'recommendation': 'Today', 'impact': 'Initial results'}
        first, second = 'default-date', 'retention'
        task = {**self.task('w1', 1), 'workflow': {
            'mode': 'W1', 'reason': 'Two user-facing unknowns',
            'questions': [{**question, 'id': first}, {**question, 'id': second}],
        }}
        code, result = self.call('/tasks', 'POST', task)
        self.assertEqual((code, result['status']), (202, 'awaiting_answers'))
        self.assertEqual(self.native.issues, {})
        endpoint = '/tasks/w1/answers'
        answer = {'generation': 1, 'questionId': first, 'decision': 'answer', 'answer': 'Today'}
        self.assertEqual(self.call(endpoint, 'POST', answer)[0], 200)
        self.assertEqual(self.call('/tasks/w1')[1]['workflow']['pendingIds'], [second])
        self.assertEqual(self.call('/tasks', 'POST', task)[1]['status'], 'awaiting_answers')
        self.assertEqual(self.call(endpoint, 'POST', {**answer, 'answer': 'All dates'})[0], 409)
        delegated = {**answer, 'questionId': second, 'decision': 'delegate', 'answer': ''}
        self.assertEqual(self.call(endpoint, 'POST', delegated)[1]['status'], 'planning')
        self.assertEqual(self.call(endpoint, 'POST', delegated)[0], 200)
        self.assertEqual(len(self.native.issues), 1)
        with (self.root / 'issue-probe.lock').open('a') as lock:
            flock(lock, LOCK_EX)
            self.assertEqual(self.call('/tasks/w1/invalidate', 'POST', {'generation': 1}),
                             (409, {'error': 'task_still_running'}))
        self.assertEqual(self.call('/tasks/w1/invalidate', 'POST', {'generation': 1})[0], 200)
        self.assertEqual(self.call(endpoint, 'POST', answer)[0], 409)
        revised = {**self.task('w2', 2), 'workflow': {'mode': 'W2', 'reason': 'Local change', 'questions': []}}
        self.assertEqual(self.call('/tasks', 'POST', revised)[1]['status'], 'planning')
        self.assertEqual(self.call('/tasks/w1')[1]['workflow']['answers'][first]['answer'], 'Today')

    def test_resources_wait_accepts_same_task_and_get_does_not_resume(self):
        task = self.task('wait', 1)
        with patch.dict(os.environ, {'SONETTO_GUARDIAN_ADMISSION': '1'}), \
                patch.object(admission, 'evaluate', return_value=PRESSURE) as evaluate:
            code, blocked = self.call('/tasks', 'POST', task)
            self.assertEqual((code, blocked['status']), (202, 'blocked'))
            self.assertEqual(blocked['resourceWait'], {'stages': ['plan']})
            self.assertIsNone(blocked['paperclip']['planIssueId'])
            tracked = (self.root / 'product-task.json').read_bytes()
            evaluate.return_value = HEALTHY
            self.assertEqual(self.call('/tasks/wait'), (200, blocked))
            self.assertEqual((self.root / 'product-task.json').read_bytes(), tracked)
            self.assertEqual(evaluate.call_count, 1)
            self.assertEqual(self.native.posts, [])
            self.assertEqual(self.call('/tasks', 'POST', {**task, 'requestId': 'different'})[0], 409)
            resumed = self.call('/tasks', 'POST', task)
            self.assertEqual(resumed[0], 202)
            self.assertEqual(resumed[1]['sonetto'], blocked['sonetto'])
            self.assertNotIn('resourceWait', resumed[1])
            self.assertEqual(self.call('/tasks', 'POST', task), resumed)
            self.assertEqual(len(self.native.posts), 1)

    def test_last_answer_is_saved_while_waiting_and_cancel_has_priority(self):
        task = {**self.task('answer-wait', 1), 'workflow': {'mode': 'W1', 'reason': 'One question', 'questions': [
            {'id': 'q', 'scenario': 'Open history', 'question': 'Which day?', 'options': 'Today or yesterday',
             'recommendation': 'Today', 'impact': 'Visible history'}]}}
        path = '/tasks/answer-wait'
        answer = {'generation': 1, 'questionId': 'q', 'decision': 'answer', 'answer': 'Today'}
        with patch.dict(os.environ, {'SONETTO_GUARDIAN_ADMISSION': '1'}), \
                patch.object(admission, 'evaluate', return_value=PRESSURE) as evaluate:
            self.assertEqual(self.call('/tasks', 'POST', task)[1]['status'], 'awaiting_answers')
            status, snapshot = self.call(path+'/answers', 'POST', answer)
            self.assertEqual(status, 200)
            self.assertEqual(snapshot['resourceWait'], {'stages': ['plan']})
            self.assertEqual(snapshot['workflow']['answers']['q']['answer'], 'Today')
            self.assertEqual(self.call(path+'/answers', 'POST', answer), (200, snapshot))
            self.assertEqual(self.call(path+'/invalidate', 'POST', {'generation': 1})[0], 200)
            evaluate.return_value = HEALTHY
            retired = self.call('/tasks', 'POST', task)[1]
            self.assertEqual(retired['status'], 'invalidated')
            self.assertNotIn('resourceWait', retired)
            self.assertFalse(self.native.posts)

    def test_lost_create_response_recovers_existing_issue_without_second_post(self):
        task = self.task('lost', 1)
        with patch.dict(os.environ, {'SONETTO_GUARDIAN_ADMISSION': '1'}), \
                patch.object(admission, 'evaluate', return_value=HEALTHY) as evaluate:
            self.native.lose_next_create = 'after'
            self.assertEqual(self.call('/tasks', 'POST', task), (503, {'error': 'operation_incomplete'}))
            existing, = self.native.issues
            self.assertNotIn('resourceWait', self.call('/tasks/lost')[1])
            evaluate.return_value = PRESSURE
            code, result = self.call('/tasks', 'POST', task)
            self.assertEqual(code, 202)
            self.assertEqual(result['paperclip']['planIssueId'], existing)
            self.assertNotIn('resourceWait', result)
            self.assertEqual(len(self.native.posts), 1)

    def test_absence_after_unconfirmed_create_does_not_allow_another_post(self):
        task = self.task('unknown-create', 1)
        with patch.dict(os.environ, {'SONETTO_GUARDIAN_ADMISSION': '1'}), \
                patch.object(admission, 'evaluate', return_value=HEALTHY):
            self.native.lose_next_create = 'before'
            self.assertEqual(self.call('/tasks', 'POST', task), (503, {'error': 'operation_incomplete'}))
            self.assertEqual(self.call('/tasks', 'POST', task), (503, {'error': 'operation_incomplete'}))
            self.assertEqual(self.native.issues, {})
            self.assertEqual(len(self.native.posts), 1)

    def test_resource_wait_does_not_reassign_the_original_gura(self):
        task = self.task('wait-assignee', 1)
        with patch.dict(os.environ, {'SONETTO_GUARDIAN_ADMISSION': '1'}), \
                patch.object(admission, 'evaluate', return_value=PRESSURE) as evaluate:
            self.assertEqual(self.call('/tasks', 'POST', task)[1]['status'], 'blocked')
            route_path = self.root / 'route.json'
            route = team.load_optional(route_path)
            original = route['actors']['gura']
            route['actors']['gura'] = uuid4()
            team.save(route_path, route)
            evaluate.return_value = HEALTHY
            self.assertEqual(self.call('/tasks', 'POST', task), (409, {'error': 'planning_assignee_changed'}))
            self.assertFalse(self.native.posts)
            route['actors']['gura'] = original
            team.save(route_path, route)
            self.assertEqual(self.call('/tasks', 'POST', task)[0], 202)
            self.assertEqual(self.native.posts[0]['assigneeAgentId'], original)

    def test_generation_read_keeps_missing_shared_links_unmodified(self):
        first = self.task('first-read', 1)
        with patch.dict(os.environ, {'SONETTO_GUARDIAN_ADMISSION': '1'}), \
                patch.object(admission, 'evaluate', return_value=PRESSURE):
            self.assertEqual(self.call('/tasks', 'POST', first)[0], 202)
            self.assertEqual(self.call('/tasks/first-read/invalidate', 'POST', {'generation': 1})[0], 200)
            second = self.task('second-read', 2)
            _, waiting = self.call('/tasks', 'POST', second)
            link = self.scope(second) / 'roles.json'
            self.assertTrue(link.is_symlink())
            link.unlink()
            self.assertEqual(self.call('/tasks/second-read'), (200, waiting))
            self.assertEqual(self.call('/tasks/first-read')[1]['status'], 'invalidated')
            self.assertFalse(link.exists())
            self.assertFalse(self.native.posts)

    def test_original_planning_worker_resumes_frozen_assignment_and_existing_children(self):
        task = self.task('implement-wait', 1)
        env = {'SONETTO_GUARDIAN_ADMISSION': '1', 'SONETTO_GUARDIAN_NATIVE_WAIT': '1',
               'PAPERCLIP_COMPANY_ID': self.company}
        with patch.dict(os.environ, env), \
                patch.object(admission, 'evaluate', return_value=HEALTHY) as evaluate:
            first = self.call('/tasks', 'POST', task)[1]
            plan = first['paperclip']['planIssueId']
            run = uuid4()
            self.native.runs[run] = {'issueId': plan, 'agentId': self.actors['gura'], 'companyId': self.company}
            with patch.multiple(team, KEY='fixture', AGENT=self.actors['gura'], RUN=run):
                route = role_profiles.read_route(self.root)
                advice = live_project.dispatch(self.root, route, 'advise', 'initial', 'helper', plan)
                usage = live_project.dispatch(self.root, route, 'usage', 'initial', 'helper', plan, variant=1)
                team.save(self.root / 'parallel-contribution.json', {'revision': 1, 'brief': 'Usage', 'issue': usage})
                path = self.root / 'plan-initial.json'
                team.save(path, {'role': 'developer', 'advisor': 'helper', 'reviewer': 'reviewer',
                                 'parallelUsage': True, 'adviceIssue': advice})
                with patch.object(live_project, 'turn', side_effect=AssertionError('reran planning')):
                    evaluate.return_value = PRESSURE
                    self.native.lose_next_wait = 'after'
                    live_project.process(self.root.name, 'gura')
                    self.assertEqual(len(self.native.wait_receipts), 1)
                    body, repeated = self.native.wait_requests
                    self.assertEqual(body, repeated)
                    receipt = team.load_optional(path)['guardianWaitReceipt']
                    self.assertEqual(receipt, self.native.wait_receipts[(plan, run)])
                    self.assertEqual(receipt['generation'], task['generation'])
                    self.assertEqual(receipt['sourceTurnId'], task['sourceTurnId'])
                    with patch.object(team, 'guardian_resume_configured', return_value=True):
                        blocked = self.call('/tasks/implement-wait')[1]
                    self.assertEqual(blocked['resourceWait'], {'stages': ['implement']})
                    self.assertEqual(blocked['implementationWaitRunId'], run)
                    self.assertEqual(blocked['sonetto'], first['sonetto'])
                    self.assertEqual(len(self.native.posts), 3)
                    second_wait_run = uuid4()
                    self.native.runs[second_wait_run] = self.native.runs[run]
                    with patch.object(team, 'RUN', second_wait_run):
                        live_project.process(self.root.name, 'gura')
                    new_receipt = team.load_optional(path)['guardianWaitReceipt']
                    self.assertEqual(new_receipt, {**receipt, 'runId': second_wait_run})
                    self.assertEqual(len(self.native.wait_receipts), 2)
                    self.assertEqual(len(self.native.posts), 3)

                    evaluate.return_value = HEALTHY
                    successor = uuid4()
                    self.native.runs[successor] = self.native.runs[run]
                    with patch.object(team, 'RUN', successor):
                        live_project.process(self.root.name, 'gura')
                        live_project.process(self.root.name, 'gura')
            resumed = self.call('/tasks/implement-wait')[1]
            self.assertNotIn('resourceWait', resumed)
            self.assertEqual(resumed['sonetto'], first['sonetto'])
            self.assertEqual(len(self.native.posts), 4)
            self.assertEqual(self.native.posts[-1]['blockedByIssueIds'], [advice])
            self.assertEqual(team.load_optional(path)['adviceIssue'], advice)
            self.assertEqual(team.load_optional(self.root / 'parallel-contribution.json')['issue'], usage)
            self.assertNotIn('guardianWaitReceipt', team.load_optional(path))

    def test_guardian_resume_reads_original_receipt_and_notices_both_transport_losses(self):
        task = self.task('resume-implementation', 1)
        with patch.object(admission, 'evaluate', return_value=HEALTHY):
            first = self.call('/tasks', 'POST', task)[1]
        plan = first['paperclip']['planIssueId']
        wait_run_id, new_run_id = uuid4(), uuid4()
        self.native.issues[plan]['status'] = 'in_progress'
        team.save(self.root / 'plan-initial.json', {'waitingForResources': True, 'guardianWaitRunId': wait_run_id})
        expected = {**{key: task[key] for key in ('taskId', 'requestId', 'sourceTurnId', 'generation')},
                    'companyId': self.company, 'projectId': self.native_project, 'issueId': plan,
                    'agentId': self.actors['gura'], 'runId': wait_run_id}
        writes, reads = [], []
        saved = None

        def native(path, data=None):
            nonlocal saved
            self.assertEqual(path, f'/issues/{plan}/sonetto-guardian-wait/{wait_run_id}/resume')
            if data is not None:
                writes.append(data)
                self.assertEqual({key: value for key, value in data.items() if key != 'expiresAt'},
                                 {key: expected[key] for key in ('projectId', 'taskId', 'requestId', 'sourceTurnId', 'generation')})
                if len(writes) == 2:
                    saved = new_run_id
                raise team.GuardianBoardError(503)
            reads.append(path)
            return {'wait': expected, 'runId': saved}

        def post(**overrides):
            return self.call('/tasks/resume-implementation/resume-implementation','POST',
                             {**{key: task[key] for key in ('taskId', 'sourceTurnId', 'generation')},
                              'waitRunId': wait_run_id, 'expiresAt': time_ns() // 1_000_000 + 12_000, **overrides})

        with patch.object(team, 'guardian_resume_configured', return_value=True), \
                patch.object(team, 'guardian_board_http', side_effect=native), \
                patch.object(admission, 'evaluate', return_value=PRESSURE) as evaluate:
            self.assertEqual(post(expiresAt=1), (409, {'error': 'guardian_confirmation_expired'}))
            self.assertEqual(post(generation=2), (409, {'error': 'stale_generation'}))
            self.assertEqual(len(reads), 0)
            self.assertEqual(post(), (409, {'error': 'guardian_resources_still_waiting'}))
            self.assertFalse(writes)
            evaluate.return_value = HEALTHY
            self.assertEqual(post(), (503, {'error': 'guardian_wait_unconfirmed'}))
            self.assertEqual(len(writes), 1)
            accepted = {'runId': new_run_id, 'waitRunId': wait_run_id, 'generation': 1}
            self.assertEqual(post(), (200, accepted))
            team.save(self.root / 'plan-initial.json', {'implementIssue': uuid4()})
            self.assertEqual(post(), (200, accepted))
            self.assertEqual(len(writes), 2)
            self.assertEqual(self.call('/tasks/resume-implementation/invalidate','POST',{'generation':1})[0], 200)
            self.assertEqual(post(), (409, {'error': 'stale_generation'}))
            self.assertEqual(len(writes), 2)

    def test_guardian_resume_receipt_reads_exact_generation_without_materializing_state(self):
        task = self.task('receipt-read', 1)
        team.save(self.root / 'product-binding.json', {**self.binding, 'projectId': self.project_id})
        with patch.object(admission, 'evaluate', return_value=HEALTHY):
            first = self.call('/tasks', 'POST', task)[1]
        plan = first['paperclip']['planIssueId']
        wait_run_id, successor = uuid4(), uuid4()
        assignment = {'dispatchActors': {'gura': self.actors['gura']}, 'guardianWaitRunId': wait_run_id}
        team.save(self.root / 'plan-initial.json', assignment)
        expected = {**{key: task[key] for key in ('taskId', 'requestId', 'sourceTurnId', 'generation')},
                    'companyId': self.company, 'projectId': self.native_project, 'issueId': plan,
                    'agentId': self.actors['gura'], 'runId': wait_run_id}
        endpoint = f'/tasks/receipt-read/implementation-resume-receipts/1/{wait_run_id}'
        answer = {key: task[key] for key in ('taskId', 'requestId', 'sourceTurnId', 'generation')}
        answer.update({'waitRunId': wait_run_id, 'runId': None})
        (self.root / 'product.lock').unlink()
        before = dict((p.name, p.read_bytes()) for p in self.root.iterdir() if p.is_file())

        with patch.object(team, 'guardian_resume_configured', return_value=True), \
                patch.object(team, 'guardian_board_http', return_value={'wait': expected, 'runId': None}) as native, \
                patch.object(admission, 'evaluate') as evaluate:
            self.assertEqual(self.call(endpoint), (200, answer))
            native.assert_called_once_with(f'/issues/{plan}/sonetto-guardian-wait/{wait_run_id}/resume', None)
            self.assertEqual(self.call(endpoint.replace('/1/', '/2/'))[0], 409)
            self.assertEqual(self.call(endpoint.replace('/1/', '/01/'))[0], 400)
            self.assertEqual(self.call(endpoint.replace('receipt-read', 'different'))[0], 409)
            self.assertEqual(self.call(endpoint+'?unexpected=1')[0], 400)
            self.assertEqual(native.call_count, 1)
            self.assertEqual(before, dict((p.name, p.read_bytes()) for p in self.root.iterdir() if p.is_file()))
            self.assertFalse((self.root / 'product.lock').exists())

            # A prior delivery can be queried from its original task and frozen
            # Gura after the current generation or project's actor has changed.
            old_scope = generation_store.generation_dir(self.root, 1)
            old_scope.mkdir(parents=True)
            team.save(old_scope / 'product-task.json', team.load_optional(self.root / 'product-task.json'))
            team.save(old_scope / 'plan-initial.json', {'dispatchActors': assignment['dispatchActors'],
                                                       'implementIssue': uuid4()})
            team.save(self.root / 'product-task.json', self.task('current-request', 2))
            route = team.load_optional(self.root / 'route.json')
            route['actors']['gura'] = uuid4()
            team.save(self.root / 'route.json', route)
            native.return_value = {'wait': expected, 'runId': successor}
            self.assertEqual(self.call(endpoint), (200, {**answer, 'runId': successor}))
            self.assertEqual(sorted(p.name for p in old_scope.iterdir()), ['plan-initial.json', 'product-task.json'])
            self.assertTrue(all(call.args[1] is None for call in native.call_args_list))
            native.return_value = {'wait': {**expected, 'sourceTurnId': uuid4()}, 'runId': successor}
            self.assertEqual(self.call(endpoint), (503, {'error': 'guardian_wait_unconfirmed'}))
            native.return_value = {'wait': expected, 'runId': wait_run_id}
            self.assertEqual(self.call(endpoint), (503, {'error': 'guardian_wait_unconfirmed'}))
            native.side_effect = team.GuardianBoardError(403)
            self.assertEqual(self.call(endpoint), (403, {'error': 'guardian_source_not_authorized'}))
            evaluate.assert_not_called()
            self.assertFalse((self.root / 'product.lock').exists())

    def test_guardian_wait_without_durable_receipt_keeps_original_task_visible(self):
        task = self.task('unpublished-wait', 1)
        route = role_profiles.read_route(self.root)
        wait_run, earlier_run = uuid4(), uuid4()
        with patch.object(admission, 'evaluate', return_value=HEALTHY):
            first = self.call('/tasks', 'POST', task)[1]
        plan = first['paperclip']['planIssueId']
        self.native.issues[plan]['status'] = 'in_progress'
        old_receipt = {**{key: task[key] for key in ('taskId', 'generation', 'requestId', 'sourceTurnId')},
                       'projectId': self.native_project, 'companyId': self.company, 'issueId': plan,
                       'agentId': self.actors['gura'], 'runId': earlier_run, 'statusVersion': 0}
        assignment = {'role': 'developer', 'advisor': 'none', 'waitingForResources': True,
                      'guardianWaitRunId': earlier_run, 'guardianWaitReceipt': old_receipt}
        team.save(self.root / 'plan-initial.json', assignment)
        publications = []

        def lose_wait(path, data=None, method=None):
            if method == 'PUT' and path.endswith('/sonetto-guardian-wait'):
                publications.append((path, data))
                raise TimeoutError('dropped before commit')
            return self.native(path, data, method)

        env = {'SONETTO_GUARDIAN_ADMISSION': '1', 'SONETTO_GUARDIAN_NATIVE_WAIT': '1'}
        with patch.dict(os.environ, env), \
                patch.object(team, 'guardian_resume_configured', return_value=True), \
                patch.object(admission, 'evaluate', return_value=PRESSURE), \
                patch.object(live_project, 'http', side_effect=lose_wait):
            with patch.multiple(team, KEY='fixture', AGENT=self.actors['gura'], RUN=wait_run):
                with self.assertRaisesRegex(TimeoutError, 'dropped before commit'):
                    live_project.dispatch_assignment(self.root, route, plan, 'initial', assignment, task=task)
            status, waiting = self.call('/tasks/unpublished-wait')
        self.assertEqual(status, 200)
        self.assertEqual(waiting['resourceWait'], {'stages': ['implement']})
        self.assertEqual(waiting['sonetto'], first['sonetto'])
        self.assertEqual(waiting['paperclip']['planIssueId'], plan)
        self.assertNotIn('implementationWaitRunId', waiting)
        stored = team.load_optional(self.root / 'plan-initial.json')
        self.assertEqual(stored['guardianWaitRunId'], wait_run)
        self.assertNotIn('guardianWaitReceipt', stored)
        self.assertFalse(self.native.wait_receipts)
        self.assertEqual(len(self.native.posts), 1)
        self.assertEqual(len(publications), 2)
        self.assertEqual(publications[0], publications[1])

    def test_guardian_wait_snapshot_projects_only_the_matching_stored_receipt(self):
        task = self.task('stored-wait', 1)
        with patch.object(admission, 'evaluate', return_value=HEALTHY):
            first = self.call('/tasks', 'POST', task)[1]
        plan = first['paperclip']['planIssueId']
        wait_run = uuid4()
        self.native.issues[plan]['status'] = 'in_progress'
        receipt = {**{key: task[key] for key in ('taskId', 'generation', 'requestId', 'sourceTurnId')},
                   'projectId': self.native_project, 'companyId': self.company, 'issueId': plan,
                   'agentId': self.actors['gura'], 'runId': wait_run, 'statusVersion': 0}
        path = self.root / 'plan-initial.json'
        assignment = {'waitingForResources': True, 'guardianWaitRunId': wait_run}
        with patch.object(team, 'guardian_resume_configured', return_value=True), \
                patch.object(team, 'guardian_board_http') as board:
            team.save(path, {**assignment, 'guardianWaitReceipt': receipt})
            self.assertEqual(self.call('/tasks/stored-wait')[1]['implementationWaitRunId'], wait_run)
            invalid_receipts = [('missing', None), ('generation', 2), ('generation', True),
                                ('statusVersion', -1), ('statusVersion', False)]
            invalid_receipts.extend((field, uuid4()) for field in (
                'taskId', 'requestId', 'sourceTurnId', 'projectId', 'companyId', 'issueId', 'agentId', 'runId'))
            for field, value in invalid_receipts:
                with self.subTest(field=field, value=value):
                    stored = None if field == 'missing' else {**receipt, field: value}
                    team.save(path, {**assignment, 'guardianWaitReceipt': stored})
                    status, waiting = self.call('/tasks/stored-wait')
                    self.assertEqual(status, 200)
                    self.assertEqual(waiting['resourceWait'], {'stages': ['implement']})
                    self.assertEqual(waiting['sonetto'], first['sonetto'])
                    self.assertNotIn('implementationWaitRunId', waiting)
            team.save(path, {**assignment, 'guardianWaitRunId': 'malformed',
                             'guardianWaitReceipt': {**receipt, 'runId': 'malformed'}})
            self.assertNotIn('implementationWaitRunId', self.call('/tasks/stored-wait')[1])
            board.assert_not_called()
        self.assertFalse(self.native.wait_requests)
        self.assertEqual(len(self.native.posts), 1)

    def test_guardian_wait_enrollment_is_explicit_and_limited_to_live_gura(self):
        key = 'SONETTO_GUARDIAN_NATIVE_WAIT'
        with patch.dict(os.environ, {key: '0'}):
            ordinary = team.agent_spec(self.root.name, 'gura', live=True)['adapterConfig']
            self.assertNotIn('sonettoGuardianResourceWait', ordinary)
            self.assertNotIn(key, ordinary['env'])
        with patch.dict(os.environ, {key: '1'}):
            enrolled = team.agent_spec(self.root.name, 'gura', live=True)['adapterConfig']
            self.assertIs(enrolled['sonettoGuardianResourceWait'], True)
            self.assertEqual(enrolled['env'][key], '1')
            for role, live in [('gura', False), ('developer', True)]:
                excluded = team.agent_spec(self.root.name, role, live=live)['adapterConfig']
                self.assertNotIn('sonettoGuardianResourceWait', excluded)
                self.assertNotIn(key, excluded['env'])

    def test_guardian_wait_retries_unsubmitted_request_but_rejects_foreign_receipt(self):
        task = self.task('native-wait', 2)
        issue = uuid4()
        run = uuid4()
        route = role_profiles.read_route(self.root)
        receipt = {**{key: task[key] for key in ('taskId', 'generation', 'requestId', 'sourceTurnId')},
                   'projectId': self.native_project, 'companyId': self.company, 'issueId': issue,
                   'agentId': self.actors['gura'], 'runId': run, 'statusVersion': 0}
        with patch.multiple(team, AGENT=self.actors['gura'], RUN=run):
            with patch.object(live_project, 'http', side_effect=[TimeoutError(), {'wait': receipt}]) as publish:
                self.assertEqual(live_project.publish_guardian_wait(route, issue, task), receipt)
                first, second = publish.call_args_list
                self.assertEqual(first, second)
            for field, value in [('runId', uuid4()), ('generation', 1), ('requestId', 'other'),
                                 ('agentId', uuid4()), ('sourceTurnId', 'other')]:
                with self.subTest(field=field):
                    with patch.object(live_project, 'http', return_value={'wait': {**receipt, field: value}}) as publish:
                        with self.assertRaisesRegex(RuntimeError, 'unconfirmed Guardian wait'):
                            live_project.publish_guardian_wait(route, issue, task)
                        publish.assert_called_once()

    def test_revoked_usage_resource_wait_resumes_the_original_revision(self):
        task = self.task('replan-wait', 1)
        with patch.object(team, 'GROUP', 'gura-v12'), \
                patch.dict(os.environ, {'SONETTO_GUARDIAN_ADMISSION': '1'}), \
                patch.object(admission, 'evaluate', return_value=HEALTHY) as evaluate:
            first = self.call('/tasks', 'POST', task)[1]
            plan = first['paperclip']['planIssueId']
            with patch.multiple(team, KEY='fixture', AGENT=self.actors['gura'], RUN=uuid4()):
                usage = live_project.dispatch(self.root, role_profiles.read_route(self.root), 'usage',
                                              'initial', 'helper', plan, variant=1)
            team.save(self.root / 'parallel-contribution.json', {'revision': 1, 'brief': 'Old', 'issue': usage})
            endpoint = '/tasks/replan-wait/revoke-work-item'
            payload = {'generation': 1, 'issueId': usage, 'revisionBrief': 'Revised usage'}
            evaluate.return_value = PRESSURE
            code, revoked = self.call(endpoint, 'POST', payload)
            self.assertEqual(code, 200)
            self.assertEqual(revoked['status'], 'cancelled')
            self.assertNotIn('replanIssueId', revoked)
            self.assertTrue(work_item_permission.revoked(self.root, usage))
            waiting = self.call('/tasks/replan-wait')[1]
            self.assertEqual(waiting['resourceWait'], {'stages': ['replan']})
            self.assertEqual(waiting['status'], first['status'])
            self.assertEqual(self.call(endpoint, 'POST', payload), (200, revoked))
            self.assertEqual(len(self.native.posts), 2)
            evaluate.return_value = HEALTHY
            self.native.issues[plan]['status'] = 'cancelled'
            cancelled = self.call('/tasks', 'POST', task)[1]
            self.assertEqual(cancelled['status'], 'cancelled')
            self.assertNotIn('resourceWait', cancelled)
            self.assertEqual(len(self.native.posts), 2)
            self.native.issues[plan]['status'] = 'todo'
            after = self.call('/tasks', 'POST', task)[1]
            self.assertEqual(after['sonetto'], first['sonetto'])
            self.assertNotIn('resourceWait', after)
            resumed = self.call(endpoint, 'POST', payload)[1]
            self.assertEqual(self.native.issues[resumed['replanIssueId']]['parentId'], plan)
            self.assertEqual(json.loads(self.native.posts[-1]['description'])['variant'], 2)
            self.assertEqual(len(self.native.posts), 3)
            self.assertEqual(self.native.issues[usage]['status'], 'cancelled')

    def test_release_adoption_and_rollback_are_version_bound(self):
        with patch.object(team, 'GROUP', 'gura-v12'):
            task = {**self.task('w3', 1), 'workflow': {
                'mode': 'W3', 'reason': 'Fully specified isolated change', 'questions': [],
            }}
            code, result = self.call('/tasks', 'POST', task)
            self.assertEqual((code, result['status']), (202, 'planning'))
            issue, _ = self.implement(result['paperclip']['planIssueId'])
            candidate, approval = self.candidate(task, issue)
            scope = '/tasks/w3'
            self.assertEqual(self.call(scope + '/adopt', 'POST', {
                'generation': 1, 'releaseId': uuid4(), 'sha': candidate['sha'],
                'decisionId': uuid4(), 'expectedStableSha': self.base,
            })[0], 409)
            code, result = self.call(scope + '/finalize', 'POST',
                                     self.finalize_payload(task, issue, candidate, approval))
            self.assertEqual(code, 200)
            release = result['release']
            self.assertEqual(release['stableSha'], self.base)
            self.assertEqual(self.call(scope + '/artifact')[1]['sha'], candidate['sha'])
            data = {'generation': 1, 'releaseId': release['releaseId'], 'sha': release['sha'],
                    'decisionId': uuid4(), 'expectedStableSha': self.base}
            self.assertEqual(self.call(scope + '/adopt', 'POST', {**data, 'releaseId': uuid4()})[0], 409)
            self.assertEqual(self.call(scope + '/adopt', 'POST', data)[1]['stableSha'], candidate['sha'])
            self.assertEqual(self.call(scope + '/adopt', 'POST', data)[0], 200)
            rollback = {**data, 'decisionId': uuid4(), 'expectedStableSha': candidate['sha']}
            self.assertEqual(self.call(scope + '/rollback', 'POST', {**rollback, 'decisionId': data['decisionId']})[0], 409)
            self.assertEqual(self.call(scope + '/invalidate', 'POST', {'generation': 1})[0], 200)
            self.assertEqual(self.call('/tasks', 'POST', self.task('w3-next', 2))[0], 202)
            self.assertEqual(self.call(scope + '/rollback', 'POST', rollback)[1]['stableSha'], self.base)
            self.assertEqual(self.call(scope + '/rollback', 'POST', rollback)[0], 200)
            self.assertEqual(self.call(scope + '/adopt', 'POST', data)[0], 409)
            self.assertEqual(self.git('rev-parse', 'main'), candidate['sha'])
            (self.repo / focus_check.SOURCE).write_text('print("new candidate")\n')
            self.git('commit', '-am', 'New candidate')
            another = {'receiptId': uuid4(), 'sha': self.git('rev-parse', 'HEAD')}
            self.assertFalse(candidate_adoption.change(self.repo, self.base, another, data))
            self.assertFalse(candidate_adoption.change(self.repo, self.base, another,
                                                        {**data, 'decisionId': rollback['decisionId']}))
            self.assertTrue(candidate_adoption.change(self.repo, self.base, another,
                                                       {**data, 'decisionId': uuid4()}))

    def test_invalidated_generation_is_archived_and_the_next_one_delivers(self):
        first = self.task('request-one', 1)
        code, started = self.call('/tasks', 'POST', first)
        self.assertEqual(code, 202)
        plan_one = started['paperclip']['planIssueId']
        self.assertTrue(plan_one)
        issue_one, _ = self.implement(plan_one)
        candidate_one, approval_one = self.candidate(first, issue_one, text='old')

        code, current = self.call('/tasks/request-one')
        self.assertEqual((code, current['status']), (200, 'approved'))
        self.assertEqual([turn['issue'] for turn in current['turns']], [issue_one])

        code, invalid = self.call('/tasks/request-one/invalidate', 'POST', {'generation': 1})
        self.assertEqual((code, invalid), (200, {'status': 'invalidated', 'generation': 1}))

        second = self.task('request-two', 2)
        code, replacement = self.call('/tasks', 'POST', second)
        self.assertEqual(code, 202)
        self.assertEqual(replacement['sonetto']['generation'], 2)
        self.assertNotEqual(replacement['paperclip']['planIssueId'], plan_one)
        self.assertIn('- g2', self.native.issues[replacement['paperclip']['planIssueId']]['title'])
        self.assertEqual(replacement['status'], 'planning')
        self.assertEqual(replacement['turns'], [])
        self.assertIsNone(replacement['delivery'])

        # The old generation is archived, not reread as the current state.
        old_directory = generation_store.generation_dir(self.root, 1)
        self.assertTrue((old_directory / 'product-task.json').is_file())
        self.assertFalse((self.root / f'candidate-{issue_one}.json').exists())
        self.assertTrue((old_directory / f'candidate-{issue_one}.json').is_file())

        # A late finalize from the invalidated generation is rejected.
        late = self.finalize_payload(first, issue_one, candidate_one, approval_one)
        code, rejected = self.call('/tasks/request-one/finalize', 'POST', late)
        self.assertEqual((code, rejected), (409, {'error': 'stale_generation'}))
        code, rejected = self.call('/tasks/request-one/artifact')
        self.assertEqual((code, rejected), (409, {'error': 'stale_generation'}))

        # Old GET reads the archived turns, not the new generation's empty list.
        code, old = self.call('/tasks/request-one')
        self.assertEqual((code, old['status']), (200, 'invalidated'))
        self.assertEqual([turn['issue'] for turn in old['turns']], [issue_one])
        self.assertIsNone(old['delivery'])
        self.assertEqual(old['sonetto']['generation'], 1)

        issue_two, _ = self.implement(replacement['paperclip']['planIssueId'], generation=2)
        candidate_two, approval_two = self.candidate(second, issue_two, text='new')
        code, approved = self.call('/tasks/request-two')
        self.assertEqual((code, approved['status']), (200, 'approved'))
        self.assertEqual([turn['issue'] for turn in approved['turns']], [issue_two])
        self.assertIsNone(approved['delivery'])

        code, delivered = self.call('/tasks/request-two/finalize', 'POST',
                                    self.finalize_payload(second, issue_two, candidate_two, approval_two))
        self.assertEqual(code, 200)
        self.assertEqual(delivered['status'], 'delivered')
        self.assertEqual(delivered['delivery']['sha'], candidate_two['sha'])
        self.assertEqual(delivered['delivery']['tag'], 'v1.0.0-g2')
        self.assertRegex(delivered['delivery']['receiptId'], r'^[0-9a-f-]{36}$')
        self.assertEqual(self.git('rev-parse', 'v1.0.0-g2'), candidate_two['sha'])
        self.assertEqual(self.git('rev-parse', 'main'), candidate_two['sha'])

        code, artifact = self.call('/tasks/request-two/artifact')
        self.assertEqual(code, 200)
        self.assertEqual(artifact['sha'], candidate_two['sha'])
        self.assertEqual(hashlib.sha256(artifact['content'].encode()).hexdigest(), artifact['sha256'])

        # Same generation replay reads the original plan; a different key is
        # still a conflict until that generation is invalidated.
        code, replay = self.call('/tasks', 'POST', second)
        self.assertEqual((code, replay['paperclip']['planIssueId']), (202, replacement['paperclip']['planIssueId']))
        code, conflict = self.call('/tasks', 'POST', self.task('request-three', 2))
        self.assertEqual((code, conflict), (409, {'error': 'task_request_conflict'}))

        # The delivered new generation does not adopt the old generation receipt.
        code, old_again = self.call('/tasks/request-one')
        self.assertEqual(code, 200)
        self.assertEqual(old_again['status'], 'invalidated')
        self.assertIsNone(old_again['delivery'])

    def test_delivered_receipt_is_not_inherited_by_a_new_generation(self):
        first = self.task('request-delivered', 1)
        code, started = self.call('/tasks', 'POST', first)
        self.assertEqual(code, 202)
        issue, _ = self.implement(started['paperclip']['planIssueId'])
        candidate, approval = self.candidate(first, issue, text='delivered')
        code, delivered = self.call('/tasks/request-delivered/finalize', 'POST',
                                    self.finalize_payload(first, issue, candidate, approval))
        self.assertEqual(code, 200)
        old_receipt = delivered['delivery']['receiptId']
        self.assertEqual(delivered['delivery']['tag'], 'v1.0.0')

        code, invalid = self.call('/tasks/request-delivered/invalidate', 'POST', {'generation': 1})
        self.assertEqual(code, 200)
        second = self.task('request-replacement', 2)
        code, replacement = self.call('/tasks', 'POST', second)
        self.assertEqual(code, 202)
        self.assertIsNone(replacement['delivery'])
        self.assertEqual(replacement['turns'], [])
        code, old = self.call('/tasks/request-delivered')
        self.assertEqual(code, 200)
        self.assertEqual(old['status'], 'invalidated')
        self.assertIsNone(old['delivery'])
        old_directory = generation_store.generation_dir(self.root, 1)
        self.assertTrue((old_directory / 'release-initial.json').is_file())
        self.assertNotEqual(old_receipt, None)
        self.assertNotEqual(replacement['sonetto']['requestId'], 'request-delivered')

        active = generation_store.current_task(self.root)
        scope = self.scope(active)
        plan = replacement['paperclip']['planIssueId']
        route = role_profiles.read_route(scope)
        with (patch.multiple(team, KEY='lead-fixture', AGENT=route['actors']['gura'], RUN=uuid4()),
              patch.object(live_project, 'turn', return_value={'decision': {
                  'helper': 'Check edge cases', 'developer': 'Update the source', 'reviewer': 'Check the new SHA',
              }})):
            live_project.manage(scope, route, plan, 'initial', active)
        assignment = generation_store.load(scope / 'plan-initial.json')
        self.assertEqual(assignment['base'], candidate['sha'])
        self.assertEqual(self.git('rev-parse', 'HEAD', cwd=scope / 'developer'), candidate['sha'])
        issue_two = next(row['id'] for row in self.native.issues.values()
                         if row.get('parentId') == plan and row['title'].endswith('implement - g2'))
        self.native.issues[issue_two].update(
            status='done', assigneeAgentId=None,
            executionState={'status': 'done', 'lastDecisionId': uuid4(), 'lastDecisionOutcome': 'approved'})
        candidate_two, approval_two = self.candidate(second, issue_two, text='continued', base=assignment['base'])
        code, delivered_two = self.call('/tasks/request-replacement/finalize', 'POST',
                                        self.finalize_payload(second, issue_two, candidate_two, approval_two))
        self.assertEqual(code, 200)
        self.assertEqual(delivered_two['delivery']['tag'], 'v1.0.0-g2')
        self.assertEqual(self.git('rev-parse', 'main'), candidate_two['sha'])
        self.assertEqual(self.git('rev-parse', 'v1.0.0'), candidate['sha'])


if __name__ == '__main__':
    unittest.main()
