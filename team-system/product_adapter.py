"""Trusted service-to-service entry point for the isolated Sonetto product trial."""
from contextlib import ExitStack
import hashlib
import hmac
from fcntl import LOCK_EX, LOCK_NB, flock
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import subprocess
from threading import Event, Thread
from time import time_ns
from urllib.error import URLError
from urllib.parse import quote, unquote, urlsplit
import uuid

import candidate_adoption
import focus_check
import generation_store
import live_project
import peer_wakeup
import parallel_delivery
from resource_guardian_admission import AdmissionDenied, class_for_kind, require_dispatch
import role_profiles
import team
import team_templates
import work_item_permission


PORT = int(os.environ.get('TEAM_PRODUCT_PORT', '33125'))
BINDING = ('sessionId', 'guraSessionId', 'workspaceId')
TASK = ('requestId', 'taskId', 'sourceTurnId', 'generation', 'brief')
ROLE = ('slug', 'name', 'description', 'instructions', 'model', 'mode')


class Rejected(Exception):
    def __init__(self, reason, code=409):
        self.reason = reason
        self.code = code


def fields(data, names, *, empty=()):
    if not isinstance(data, dict) or set(data) != set(names):
        raise Rejected('invalid_fields', 400)
    for key, value in data.items():
        if key == 'generation':
            valid = type(value) is int and 0 < value <= 2**53 - 1
        else:
            limit = 12000 if key in ('brief', 'instructions') else 300
            valid = (isinstance(value, str) and '\x00' not in value and len(value.encode()) <= limit
                     and (key in empty or bool(value.strip())))
        if not valid:
            raise Rejected('invalid_' + key, 400)
    return data


def project_root(project_id):
    fields({'projectId': project_id}, ('projectId',))
    return team.project_root(str(uuid.uuid5(uuid.NAMESPACE_URL, 'sonetto-team:' + project_id)))


def provision(path, body):
    matches = [row for row in team.http(path, agent=False) if row['name'] == body['name']]
    if len(matches) > 1:
        raise Rejected('ambiguous_paperclip_registration')
    if not matches:
        return team.checked_id(team.http(path, body, agent=False)['id'])
    row = matches[0]
    if 'adapterType' in body:
        agent = team.http(f"/agents/{team.checked_id(row['id'])}", agent=False)
        expected = body['adapterConfig']
        if (agent['adapterType'] != 'process' or agent['role'] != body['role']
                or agent.get('reportsTo') != body.get('reportsTo')
                or any(agent['adapterConfig'].get(key) != expected[key] for key in ('command', 'args', 'cwd', 'env'))):
            raise Rejected('paperclip_registration_conflict')
    return team.checked_id(row['id'])


def bind(root, project_id, data, seed_review):
    template = team_templates.snapshot(data['templateRoles']) if 'templateRoles' in data else None
    requested = {'projectId': project_id, **fields({key: value for key, value in data.items()
                                                    if key != 'templateRoles'}, BINDING)}
    prior = team.load_optional(root / 'product-binding.json')
    if prior and prior != requested:
        raise Rejected('project_binding_conflict')
    seed_path = root / 'product-role-seed.json'
    seed = team.load_optional(seed_path)
    if template is not None:
        if (seed and seed['roles'] != template) or (not seed and prior):
            raise Rejected('project_template_creation_conflict')
        if not seed:
            seed = {'roles': template, 'complete': False}
            team.save(seed_path, seed)
    if not prior:
        team.save(root / 'product-binding.json', requested)
    route = role_profiles.read_route(root)
    if route is None:
        base = live_project.prepare_repository(root)
        company = provision('/companies', {'name': f'Focus Summary {root.name}'})
        project = provision(f'/companies/{company}/projects', {'name': 'Focus Summary'})
        actors = {}
        for role in team.VALID_ROLES:
            body = team.agent_spec(root.name, role, actors.get('gura'), live=True)
            body['permissions'] = {'canCreateAgents': False, 'canCreateSkills': False}
            actors[role] = provision(f'/companies/{company}/agents', body)
        route = {'company': company, 'project': project, 'actors': actors, 'base': base}
        if seed_review:
            (root / 'product-rework-probe').touch()
        team.save(root / 'route.json', route)
        team.event(root, 'product_project_bound', **route)
    if seed and not seed['complete']:
        team_templates.materialize(root, seed['roles'])
        team.save(seed_path, {**seed, 'complete': True})
    return project_view(root, requested)


def project_view(root, binding):
    route = role_profiles.read_route(root)
    if not binding or not route:
        raise Rejected('project_not_bound', 404)
    seed = team.load_optional(root / 'product-role-seed.json')
    if seed and not seed['complete']:
        raise Rejected('project_not_bound', 404)
    return {'sonetto': binding, 'paperclip': {'companyId': route['company'], 'projectId': route['project'],
                                            'guraAgentId': route['actors']['gura']}}


def role_view(slug, profile):
    definition = {key: profile[key] for key in ROLE if key != 'slug'}
    version = hashlib.sha256(json.dumps(definition, sort_keys=True).encode()).hexdigest()
    return {'slug': slug, **definition, 'version': version, 'agentId': profile['agentId']}


def role_list(root, route):
    # A previous candidate may have left a visibility record. Only read it.
    previous = team.load_optional(root / role_profiles.TEMPLATE_STATE) or {}
    hidden = role_profiles.archived_codes(previous)
    return {'roles': [role_view(code, profile) for code, profile in sorted((route or {}).get('profiles', {}).items())
                      if code not in hidden], 'revision': previous.get('revision', 0)}


def settings_view(slug, profile):
    return {'code': slug, 'name': profile['name'], 'purpose': profile['description'],
            'instructions': profile['instructions'], 'builtin': profile['builtin'],
            'employeeId': profile['agentId'], 'version': profile['version'],
            'modelStrategy': profile['modelStrategy'], 'model': profile['model'] or None,
            'reasoningLevel': profile['reasoningLevel'],
            'skills': [{key: skill[key] for key in ('name', 'description', 'scope', 'version')}
                       for skill in profile['skills']]}


def create_role(root, data):
    request = fields(data, ('requestId', *ROLE), empty=('model',))
    claimed = team.load_optional(root / role_profiles.TEMPLATE_STATE) or {}
    if request['slug'].strip() in claimed.get('managed', {}) or request['slug'].strip() in claimed.get('stagedRoles', []):
        raise Rejected('team_template_role_conflict')
    key = hashlib.sha256(request['requestId'].encode()).hexdigest()
    path = root / f'role-request-{key}.json'
    prior = team.load_optional(path)
    if prior and prior != request:
        raise Rejected('role_request_conflict')
    if not prior:
        team.save(path, request)
    try:
        profile = role_profiles.create(root, request)
    except ValueError as err:
        raise Rejected('role_registration_conflict') from err
    return role_view(request['slug'].strip(), profile)


def assert_current(root, task):
    current = generation_store.current_task(root)
    if (not current or current.get('requestId') != task.get('requestId')
            or current.get('generation') != task.get('generation')):
        raise Rejected('stale_generation')


def workflow_spec(value):
    if not isinstance(value, dict) or set(value) != {'mode', 'reason', 'questions'}:
        raise Rejected('invalid_workflow', 400)
    fields({'reason': value['reason']}, ('reason',))
    questions = value['questions']
    if value['mode'] not in ('W1', 'W2', 'W3') or not isinstance(questions, list) or len(questions) > 20:
        raise Rejected('invalid_workflow', 400)
    if value['mode'] == 'W3' and questions:
        raise Rejected('direct_execution_requires_clear_scope', 400)
    seen = set()
    for question in questions:
        fields(question, ('id', 'scenario', 'question', 'options', 'recommendation', 'impact'))
        if question['id'] in seen:
            raise Rejected('duplicate_question', 400)
        seen.add(question['id'])
    return value


def pending_questions(task):
    answers = task.get('answers', {})
    return [q for q in task.get('workflow', {}).get('questions', ()) if q['id'] not in answers]


def save_task(root, scope, task):
    team.save(root / generation_store.TASK, task)
    if scope != root:
        team.save(scope / generation_store.TASK, task)


def answer_question(root, scope, task, data):
    fields(data, ('generation', 'questionId', 'decision', 'answer'), empty=('answer',))
    assert_current(root, task)
    if data['generation'] != task['generation'] or task.get('invalidated'):
        raise Rejected('stale_generation')
    if data['decision'] not in ('answer', 'delegate') or bool(data['answer'].strip()) != (data['decision'] == 'answer'):
        raise Rejected('invalid_answer', 400)
    question_id = data['questionId']
    if not any(q['id'] == question_id for q in task.get('workflow', {}).get('questions', ())):
        raise Rejected('question_not_found', 404)
    answer = {key: data[key] for key in ('decision', 'answer')}
    answers = task.setdefault('answers', {})
    if question_id in answers and answers[question_id] != answer:
        raise Rejected('answer_conflict')
    if question_id not in answers:
        answers[question_id] = answer
        save_task(root, scope, task)
    if not pending_questions(task) and 'planIssueId' not in task:
        dispatch_plan(root, task)



def dispatch_plan(project_root, task):
    scope = generation_store.task_root(project_root, task)
    route = role_profiles.read_route(project_root)
    assignee = route['actors']['gura']
    if task.setdefault('planAssigneeId', assignee) != assignee:
        raise Rejected('planning_assignee_changed')
    save_task(project_root, scope, task)
    live_project.freeze_product_roles(scope, route, 'initial')
    try:
        live_project.dispatch(scope, route, 'plan', 'initial', 'gura', checkpoint=(
            task, 'planIssueId', lambda: save_task(project_root, scope, task)))
        task.pop('waitingForResources', None)
    except AdmissionDenied:
        task['waitingForResources'] = True
    save_task(project_root, scope, task)
    return task


def start_task(root, data):
    requested = fields({key: value for key, value in data.items() if key != 'workflow'}, TASK)
    if 'workflow' in data:
        requested['workflow'] = workflow_spec(data['workflow'])
    task = generation_store.current_task(root)
    if task and task['requestId'] == requested['requestId']:
        if any(task.get(key) != requested.get(key) for key in (*TASK, 'workflow')):
            raise Rejected('task_request_conflict')
        # A retried dispatch with no recorded plan continues the same task.
        if not task.get('invalidated') and not pending_questions(task):
            if 'planIssueId' not in task:
                dispatch_plan(root, task)
            elif team.GROUP == 'gura-v12':
                scope = generation_store.task_root(root, task)
                pending = waiting_replan(scope)
                binding = team.load_optional(root / 'product-binding.json')
                if pending and snapshot(root, binding, task)['status'] not in ('cancelled', 'delivered'):
                    path, revision = pending
                    with work_item_permission.publication(scope, revision['replaces']) as permitted:
                        if not permitted:
                            dispatch_replan(scope, role_profiles.read_route(root), task, path, revision)
        return task
    if task and not task.get('invalidated'):
        raise Rejected('task_request_conflict')
    if task:
        # Only a confirmed invalidation opens a new generation, and only the
        # immediately next generation may replace it.
        if requested['generation'] != task['generation'] + 1:
            raise Rejected('task_request_conflict')
        if generation_store.find_task(root, requested['requestId'])[0] is not None:
            raise Rejected('task_request_conflict')
        task['invalidated'] = True
        old_scope = generation_store.task_root(root, task)
        if task['generation'] == 1 and old_scope == root:
            generation_store.archive_legacy(root, task)
            old_scope = generation_store.task_root(root, task)
        else:
            team.save(old_scope / 'product-task.json', task)
        generation_store.index_task(root, task)
        new_scope = generation_store.new_generation(root, requested)
        generation_store.index_task(root, requested)
        # Reuse the frozen planning snapshot when the route itself is unchanged.
        prior_plan = generation_store.load(old_scope / 'role-planning-initial.json')
        if prior_plan:
            profiles = role_profiles.editable_profiles(root, role_profiles.read_route(root))
            if prior_plan.get('roles') == profiles:
                generation_store.save(new_scope / 'role-planning-initial.json', prior_plan)
        team.save(root / 'product-task.json', requested)
        if not pending_questions(requested):
            dispatch_plan(root, requested)
        return requested
    task = requested.copy()
    team.save(root / 'product-task.json', task)
    generation_store.index_task(root, task)
    if not pending_questions(task):
        dispatch_plan(root, task)
    return task


def artifact_source(root, sha):
    return subprocess.check_output(['git', '-C', str(root / 'repository'), 'show', f'{sha}:{focus_check.SOURCE}'])


def read_task(root, request_id):
    # Use the existing index and legacy generation files without repairing
    # generation links during a GET.
    current = generation_store.current_task(root)
    if current and current['requestId'] == request_id:
        return current
    generation = generation_store.request_generation(root, request_id)
    if generation is not None:
        scope = generation_store.generation_dir(root, generation)
        indexed = generation_store.load(scope / generation_store.TASK)
        if indexed and indexed['requestId'] == request_id:
            return indexed
    for path in sorted((root / generation_store.GENERATIONS).glob(f'*/{generation_store.TASK}')):
        retired = generation_store.load(path)
        if retired and retired['requestId'] == request_id:
            return retired
    raise Rejected('task_not_found', 404)


def waiting_replan(scope):
    state = parallel_delivery.current(scope)
    if not state.get('issue'):
        return None
    path = scope / f'usage-replan-{state["revision"] + 1}.json'
    revision = team.load_optional(path)
    if (revision and revision.get('replaces') == state['issue']
            and revision.get('waitingForResources') and not revision.get('replanIssueId')):
        return path, revision
    return None


def snapshot(root, binding, task):
    generation = generation_store.generation_of(task)
    scope = generation_store.generation_dir(root, generation)
    if generation == 1 and not scope.is_dir():
        scope = root
    route = role_profiles.read_route(root)
    project = project_view(root, binding)
    plan_id = task.get('planIssueId')
    records = team.http(f"/companies/{route['company']}/issues", agent=False) if plan_id else []
    plan = next((item for item in records if item['id'] == plan_id and item['projectId'] == route['project']), None)
    if plan_id and plan is None:
        plan = team.http(f'/issues/{team.checked_id(plan_id)}', agent=False)
        if (plan['id'], plan['companyId'], plan['projectId'], plan.get('parentId')) != (
                plan_id, route['company'], route['project'], None):
            raise Rejected('paperclip_work_item_conflict')
    implement_title = generation_store.title_for(scope, 'Focus Summary / initial / implement')
    matching = [row for row in records if row['projectId'] == route['project'] and row.get('parentId') == plan_id
                and row['title'] == implement_title] if plan else []
    if len(matching) > 1:
        raise Rejected('ambiguous_paperclip_work_item')
    item = None
    if matching:
        # Company issue lists omit executionState. Only the exact item detail
        # can prove the native review decision and the live checkout.
        issue = team.checked_id(matching[0]['id'])
        item = team.http(f'/issues/{issue}', agent=False)
        if (item['id'], item['companyId'], item['projectId'], item['parentId']) != (
            issue, route['company'], route['project'], plan_id,
        ):
            raise Rejected('paperclip_work_item_conflict')
    issue_id = item['id'] if item else None
    candidate = team.load_optional(scope / f'candidate-{issue_id}.json') if item else None
    approval = team.load_optional(scope / f'review-{issue_id}.json') if item else None
    release = team.load_optional(scope / 'release-initial.json')
    stage = (item or {}).get('executionState') or {}
    returned = []
    if item:
        for path in sorted(scope.glob(f'returned-{issue_id}-*.json')):
            receipt = team.load_optional(path)
            rejection = team.load_optional(scope / f"rejected-{issue_id}-{receipt['sha']}.json")
            if not rejection or rejection['runId'] != receipt['reviewerRunId']:
                raise Rejected('review_evidence_conflict')
            returned.append({**receipt, 'rationale': rejection['rationale'], 'reviewerSessionId': rejection['session']})
    approved = bool(candidate and approval and item['status'] == 'done'
                    and stage.get('lastDecisionOutcome') == 'approved' and stage.get('lastDecisionId')
                    and approval['sha'] == candidate['sha'] and approval['passed']
                    and approval['reviewer'] == route['actors'][candidate['reviewer']]
                    and approval['reviewer'] != candidate['owner'])
    sealed = bool(approved and release and release['issue'] == issue_id and release['sha'] == candidate['sha']
                  and not item['assigneeAgentId']
                  and team.git(root / 'repository', 'rev-parse', release['tag']) == release['sha']
                  and team.git(root / 'repository', 'rev-parse', 'main') == release['sha'])
    status = 'planning'
    if task.get('invalidated'):
        status = 'invalidated'
    elif pending_questions(task):
        status = 'awaiting_answers'
    elif item and work_item_permission.revoked(scope, issue_id):
        status = 'cancelled'
    elif not item and plan and plan['status'] == 'cancelled':
        status = 'cancelled'
    elif sealed:
        status = 'delivered'
    elif approved:
        status = 'approved'
    elif stage.get('status') == 'changes_requested':
        status = 'changes_requested'
    elif item:
        status = item['status'] if item['status'] != 'done' else 'awaiting_evidence'
    elif plan and plan['status'] == 'blocked':
        status = 'blocked'
    waiting = []
    if status not in ('invalidated', 'awaiting_answers', 'cancelled', 'delivered'):
        assignment = team.load_optional(scope / 'plan-initial.json') or {}
        if not plan_id and task.get('waitingForResources'):
            waiting.append('plan')
        if plan and plan['status'] in ('todo', 'in_progress', 'blocked') and not item and not assignment.get(
                'implementIssue') and assignment.get('waitingForResources'):
            waiting.append('implement')
        if waiting_replan(scope):
            waiting.append('replan')
        if 'plan' in waiting or 'implement' in waiting:
            status = 'blocked'
    turns = []
    if plan:
        related = {plan_id, issue_id} | {row['id'] for row in records
                                      if row['projectId'] == route['project'] and row.get('parentId') == plan_id}
        for path in sorted(scope.glob('turn-*.json')):
            turn = team.load_optional(path)
            if turn['issue'] in related and turn.get('runId'):
                turns.append({**{key: turn.get(key) for key in ('actor', 'agentId', 'issue', 'runId', 'sessionId',
                              'resumed', 'model', 'reasoningLevel', 'roleVersion', 'calls')},
                              'skillVersions': turn.get('skillVersions', []),
                              **({'defaultRoleVersion': turn['defaultRoleVersion']} if turn.get('defaultRoleVersion') else {})})
    paperclip = {**project['paperclip'], 'planIssueId': plan_id, 'issueId': issue_id,
                 'issueStatus': (item or {}).get('status'), 'decisionId': stage.get('lastDecisionId'),
                 'activeRunId': (item or plan or {}).get('executionRunId') or (item or plan or {}).get('checkoutRunId')}
    result = {'sonetto': {**binding, **{key: task[key] for key in TASK if key != 'brief'}},
              'status': status, 'paperclip': paperclip, 'turns': turns, 'candidate': candidate,
              'reviews': {'returns': returned, 'approval': approval if approved else None}, 'delivery': None}
    if waiting:
        result['resourceWait'] = {'stages': waiting}
        if 'implement' in waiting and team.guardian_resume_configured():
            wait_run_id = assignment.get('guardianWaitRunId')
            if live_project.guardian_wait_receipt_matches(assignment.get('guardianWaitReceipt'), route, plan_id, task,
                                                          run_id=wait_run_id, agent_id=route['actors']['gura']):
                result['implementationWaitRunId'] = wait_run_id
    parallel = parallel_delivery.current(scope)
    if parallel:
        result['parallelUsage'] = parallel
    if 'workflow' in task:
        result['workflow'] = {**task['workflow'], 'answers': task.get('answers', {}),
                              'pendingIds': [q['id'] for q in pending_questions(task)]}
    if status == 'delivered':
        source = artifact_source(root, release['sha'])
        result['delivery'] = {'receiptId': release_identity(root, task, release['sha']), 'sha': release['sha'], 'tag': release['tag'],
                              'issueId': issue_id, 'decisionId': paperclip['decisionId'], 'runId': approval['runId'],
                              'developerRunId': release['runId'], 'employeeSessionId': release['session'],
                              'checks': release['checks'], 'artifact': {'name': focus_check.SOURCE,
                              'sha256': hashlib.sha256(source).hexdigest(), 'bytes': len(source)}}
        if team.GROUP == 'gura-v12':
            result['release'] = candidate_manifest(root, task, result['delivery'], route['base'])
            if release.get('usage'):
                usage = parallel_delivery.usage(root / 'repository', release['sha']).encode()
                result['release']['usage'] = {**release['usage'], 'name': parallel_delivery.SOURCE,
                                               'sha256': hashlib.sha256(usage).hexdigest(), 'bytes': len(usage)}
    return result



def release_identity(root, task, sha):
    return str(uuid.uuid5(uuid.UUID(root.name), f"{task['requestId']}:{task['generation']}:{sha}"))


def candidate_manifest(root, task, delivery, base):
    repo = root / 'repository'
    return {
        'releaseId': delivery['receiptId'], 'sha': delivery['sha'], 'generation': task['generation'],
        'taskId': task['taskId'], 'tag': delivery['tag'], 'artifact': delivery['artifact'],
        'experience': {'runtime': 'Python 3.10+', 'command': 'python3 focus_summary.py CSV'},
        'entry': f"/tasks/{quote(task['requestId'], safe='')}/artifact",
        'verification': {'decisionId': delivery['decisionId'], 'checks': delivery['checks']},
        'stableSha': candidate_adoption.stable(repo, base),
        'adoptionScope': 'isolated-project',
    }


def adopt_candidate(root, scope, binding, task, data, *, rollback=False):
    fields(data, ('generation', 'releaseId', 'sha', 'decisionId', 'expectedStableSha'))
    if task['generation'] != data['generation']:
        raise Rejected('stale_generation')
    if rollback:
        release = team.load_optional(scope / 'release-initial.json')
        if not release:
            raise Rejected('stale_or_unapproved_candidate')
        delivery = {'receiptId': release_identity(root, task, release['sha']), 'sha': release['sha']}
    else:
        assert_current(root, task)
        if task.get('invalidated'):
            raise Rejected('stale_generation')
        delivery = snapshot(root, binding, task)['delivery']
    if not delivery or (data['releaseId'], data['sha']) != (delivery['receiptId'], delivery['sha']):
        raise Rejected('stale_or_unapproved_candidate')
    base = role_profiles.read_route(root)['base']
    if not candidate_adoption.change(root / 'repository', base, delivery, data, rollback=rollback):
        raise Rejected('adoption_conflict')
    if rollback:
        return {'releaseId': delivery['receiptId'],
                'stableSha': candidate_adoption.stable(root / 'repository', base)}
    return candidate_manifest(root, task, delivery, base)


def dispatch_replan(scope, route, task, path, revision):
    if revision.get('replanIssueId'):
        return revision['replanIssueId']
    state = parallel_delivery.current(scope)
    if (state.get('issue'), state.get('revision', 0) + 1) != (revision['replaces'], revision['revision']):
        raise Rejected('work_item_not_replannable')
    issue = team.http(f"/issues/{revision['replaces']}", agent=False)
    if (issue['projectId'], issue['companyId'], issue['parentId'], issue['status']) != (
            route['project'], route['company'], task['planIssueId'], 'cancelled'):
        raise Rejected('work_item_not_replannable')
    assignee = route['actors']['gura']
    if revision.setdefault('replanAssigneeId', assignee) != assignee:
        raise Rejected('planning_assignee_changed')
    try:
        result = live_project.dispatch(scope, route, 'replan', 'initial', 'gura', task['planIssueId'],
            variant=revision['revision'], board=True,
            checkpoint=(revision, 'replanIssueId', lambda: team.save(path, revision)))
        revision.pop('waitingForResources', None)
    except AdmissionDenied:
        revision['waitingForResources'] = True
        result = None
    team.save(path, revision)
    return result


def revoke_work_item(root, scope, task, data):
    fields(data, ('generation', 'issueId', 'revisionBrief') if 'revisionBrief' in data else ('generation', 'issueId'))
    assert_current(root, task)
    if task.get('invalidated') or task['generation'] != data['generation']:
        raise Rejected('stale_generation')
    issue_id = team.checked_id(data['issueId'])
    route = role_profiles.read_route(root)
    if issue_id == task.get('planIssueId') or not task.get('planIssueId'):
        raise Rejected('work_item_not_found', 404)
    with work_item_permission.publication(scope, issue_id) as permitted:
        issue = team.http(f'/issues/{issue_id}', agent=False)
        if (issue['projectId'], issue['companyId'], issue['parentId']) != (
                route['project'], route['company'], task['planIssueId']):
            raise Rejected('work_item_not_found', 404)
        if permitted and issue['status'] in ('done', 'cancelled'):
            raise Rejected('work_item_already_closed')
        revision = None
        if 'revisionBrief' in data:
            state = parallel_delivery.current(scope)
            if permitted and state.get('issue') != issue_id:
                raise Rejected('work_item_not_replannable')
            previous = team.load_optional(scope / f'usage-revision-for-{issue_id}.json')
            if not previous and state.get('issue') != issue_id:
                raise Rejected('work_item_not_replannable')
            revision = previous['revision'] if previous else state['revision'] + 1
            request = {'replaces':issue_id,'brief':data['revisionBrief'],'revision':revision}
            if previous and previous != request:
                raise Rejected('revision_request_conflict')
            path = scope / f'usage-replan-{revision}.json'
            saved = team.load_optional(path) or request
            if any(saved.get(key) != expected for key, expected in request.items()):
                raise Rejected('revision_request_conflict')
            team.save(path, saved)
            team.save(scope / f'usage-revision-for-{issue_id}.json', request)
        receipt = work_item_permission.revoke(scope, issue_id, task['generation'])
        if issue['status'] != 'cancelled':
            team.http(f'/issues/{issue_id}', {'status': 'cancelled',
                      'comment': 'Sonetto revoked this work item’s publication permission.'}, 'PATCH', agent=False)
        if revision is not None:
            replan = dispatch_replan(scope, route, task, path, saved)
            if replan:
                receipt = {**receipt, 'replanIssueId': replan}
        return {**receipt, 'status': 'cancelled'}



def invalidate_task(root, scope, task):
    # Workers hold these locks for the entire model turn and resulting write.
    # The route already holds product.lock, so a new worker cannot resolve
    # the generation until revocation is visible.
    with ExitStack() as locks:
        for path in sorted(scope.glob('issue-*.lock')):
            stream = locks.enter_context(path.open('a'))
            try:
                flock(stream, LOCK_EX | LOCK_NB)
            except BlockingIOError as error:
                raise Rejected('task_still_running') from error
        task['invalidated'] = True
        save_task(root, scope, task)


def finalize(root, binding, task, data):
    fields(data, ('generation', 'issueId', 'sha', 'runId'))
    assert_current(root, task)
    if task.get('invalidated') or data['generation'] != task['generation']:
        raise Rejected('stale_generation')
    current = snapshot(root, binding, task)
    if (data['issueId'] != current['paperclip']['issueId'] or
            work_item_permission.revoked(generation_store.task_root(root, task), data['issueId'])):
        raise Rejected('stale_or_unapproved_candidate')
    issue = team.checked_id(data['issueId'])
    with (generation_store.task_root(root, task) / f'issue-{issue}.lock').open('a') as lock:
        flock(lock, LOCK_EX)
        assert_current(root, task)
        current = snapshot(root, binding, task)
        approval = current['reviews']['approval']
        if (current['status'] not in ('approved', 'delivered') or issue != current['paperclip']['issueId']
                or data['sha'] != approval['sha'] or data['runId'] != approval['runId']):
            raise Rejected('stale_or_unapproved_candidate')
        if current['status'] == 'approved':
            live_project.deliver(generation_store.task_root(root, task),
                                 role_profiles.read_route(root), 'initial', issue)
            assert_current(root, task)
            current = snapshot(root, binding, task)
        return current


def guardian_resume_successor(path, expected, request=None):
    try:
        result = team.guardian_board_http(path, request)
    except team.GuardianBoardError as error:
        if error.status in (401, 403):
            raise Rejected('guardian_source_not_authorized', 403) from error
        if error.status in (404, 409):
            raise Rejected('guardian_wait_changed') from error
        raise Rejected('guardian_wait_unconfirmed', 503) from error

    receipt = result.get('wait') if isinstance(result, dict) else None
    if not isinstance(receipt, dict) or any(receipt.get(key) != value for key, value in expected.items()):
        raise Rejected('guardian_wait_unconfirmed', 503)
    if 'runId' not in result:
        raise Rejected('guardian_wait_unconfirmed', 503)
    run = result['runId']
    if run is None:
        return None
    try:
        run = team.checked_id(run)
    except (TypeError, ValueError, AttributeError) as error:
        raise Rejected('guardian_wait_unconfirmed', 503) from error
    if run == expected['runId']:
        raise Rejected('guardian_wait_unconfirmed', 503)
    return run


def implementation_resume_receipt(root, project_id, request_id, version, wait_run_id):
    if not team.guardian_resume_configured():
        raise Rejected('guardian_resume_unavailable', 404)
    fields({'requestId': request_id}, ('requestId',))
    if not (version.isascii() and version.isdecimal() and len(version) <= 16):
        raise Rejected('invalid_generation', 400)
    generation = int(version)
    fields({'generation': generation}, ('generation',))
    if str(generation) != version or team.checked_id(wait_run_id) != wait_run_id:
        raise Rejected('invalid_guardian_wait_identity', 400)

    binding = team.load_optional(root / 'product-binding.json')
    if not binding or binding.get('projectId') != project_id:
        raise Rejected('project_not_bound', 404)
    route = project_view(root, binding)['paperclip']

    # Both current and archived receipts are looked up by their exact generation.
    # Do not use task_root/find_task here, since they can create shared links.
    scope = generation_store.generation_dir(root, generation)
    if generation == 1 and not scope.is_dir():
        scope = root
    task = team.load_optional(scope / generation_store.TASK)
    if (not task or generation_store.generation_of(task) != generation
            or task.get('requestId') != request_id or not task.get('planIssueId')):
        raise Rejected('guardian_wait_changed')
    plan = team.checked_id(task['planIssueId'])
    assignment = team.load_optional(scope / 'plan-initial.json') or {}
    actors = assignment.get('dispatchActors') or {}
    agent = actors.get('gura')
    if not agent:
        # Some earlier assignments saved the receipt without a frozen actor map.
        receipt = assignment.get('guardianWaitReceipt') or {}
        agent = receipt.get('agentId')
        if not live_project.guardian_wait_receipt_matches(
                receipt, {'project': route['projectId'], 'company': route['companyId']},
                plan, task, run_id=wait_run_id, agent_id=agent):
            raise Rejected('guardian_wait_unconfirmed', 503)
    expected = {**{key: task[key] for key in ('requestId', 'taskId', 'sourceTurnId', 'generation')},
                'companyId': route['companyId'], 'projectId': route['projectId'], 'issueId': plan,
                'agentId': team.checked_id(agent), 'runId': wait_run_id}
    run = guardian_resume_successor(f'/issues/{plan}/sonetto-guardian-wait/{wait_run_id}/resume', expected)
    return {**{key: expected[key] for key in ('requestId', 'taskId', 'sourceTurnId', 'generation')},
            'waitRunId': wait_run_id, 'runId': run}


def resume_implementation(root, scope, task, data):
    if not team.guardian_resume_configured():
        raise Rejected('guardian_resume_unavailable', 404)
    data = dict(data)
    expires_at = data.pop('expiresAt', None)
    fields(data, ('generation', 'taskId', 'sourceTurnId', 'waitRunId'))
    if (type(expires_at) is not int or not 0 < expires_at - time_ns() // 1_000_000 <= 15_000):
        raise Rejected('guardian_confirmation_expired')
    wait_run_id = team.checked_id(data['waitRunId'])
    assert_current(root, task)
    if task.get('invalidated') or any(data[key] != task[key] for key in ('generation', 'taskId', 'sourceTurnId')):
        raise Rejected('stale_generation')
    if pending_questions(task) or not task.get('planIssueId'):
        raise Rejected('guardian_wait_changed')
    plan = team.checked_id(task['planIssueId'])
    route = role_profiles.read_route(root)
    intent = {key: task[key] for key in ('generation', 'taskId', 'sourceTurnId', 'requestId')}
    intent['projectId'] = route['project']
    expected = {**intent, 'companyId': route['company'], 'issueId': plan,
                'agentId': route['actors']['gura'], 'runId': wait_run_id}
    path = f'/issues/{plan}/sonetto-guardian-wait/{wait_run_id}/resume'

    def native(request=None):
        run = guardian_resume_successor(path, expected, request)
        if run is not None:
            return {'waitRunId': wait_run_id, 'runId': run, 'generation': task['generation']}
        return None

    if work_item_permission.revoked(scope, plan):
        raise Rejected('guardian_wait_changed')
    accepted = native()
    if accepted:
        return accepted
    with (scope / f'issue-{plan}.lock').open('a') as lock:
        try:
            flock(lock, LOCK_EX | LOCK_NB)
        except BlockingIOError as error:
            raise Rejected('task_still_running') from error
        if work_item_permission.revoked(scope, plan):
            raise Rejected('guardian_wait_changed')
        assignment = team.load_optional(scope / 'plan-initial.json') or {}
        if (assignment.get('guardianWaitRunId') != wait_run_id or not assignment.get('waitingForResources')
                or assignment.get('implementIssue') or team.load_optional(scope / 'release-initial.json')):
            raise Rejected('guardian_wait_changed')
        try:
            require_dispatch(scope, class_for_kind('implement'))
        except AdmissionDenied as error:
            raise Rejected('guardian_resources_still_waiting') from error
        if expires_at <= time_ns() // 1_000_000:
            raise Rejected('guardian_confirmation_expired')
        try:
            accepted = native({**intent, 'expiresAt': expires_at})
        except Rejected as error:
            if error.code != 503:
                raise
            accepted = native()
        if not accepted:
            raise Rejected('guardian_wait_unconfirmed', 503)
        return accepted


class API(BaseHTTPRequestHandler):
    def reply(self, status, body):
        content = json.dumps(body, ensure_ascii=False).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(content)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(content)

    def handle_request(self):
        try:
            if not hmac.compare_digest(self.headers.get('Authorization', '').encode(), self.server.authorization):
                raise Rejected('unauthorized', 401)
            target = urlsplit(self.path)
            if target.query or target.netloc:
                raise Rejected('invalid_path', 400)
            if target.path == '/healthz' and self.command == 'GET':
                self.reply(200, {'status': 'ok', 'contract': 'sonetto-paperclip-v1'})
                return
            segments = [unquote(segment) for segment in target.path.split('/')[1:]]
            templates = segments[:3] == ['v1', 'team', 'templates']
            projects = len(segments) >= 3 and segments[:2] == ['v1', 'projects']
            if not (templates or projects):
                raise Rejected('not_found', 404)
            data = None
            if self.command == 'DELETE':
                if not templates:
                    raise Rejected('not_found', 404)
                if self.headers.get('Transfer-Encoding') or int(self.headers.get('Content-Length', '0')) != 0:
                    raise Rejected('invalid_body', 400)
            elif self.command != 'GET':
                length = int(self.headers.get('Content-Length', '0'))
                large_put = projects and self.command == 'PUT' and (
                    len(segments) == 3 or (len(segments) == 5 and segments[3] == 'role-settings'))
                limit = team_templates.BIND_LIMIT if large_put else 32768
                if self.headers.get_content_type() != 'application/json' or not 1 <= length <= limit:
                    raise Rejected('invalid_body', 400)
                data = json.loads(self.rfile.read(length))
                if not isinstance(data, dict):
                    raise Rejected('invalid_body', 400)
            if templates:
                code, result = team_templates.operation(team.STATE, self.command, segments[3:], data,
                                                       live_project.live_harness.model_catalog)
                self.reply(code, result)
                return
            project_id, *part = segments[2:]
            if part and part[0] in ('template', 'templates'):
                raise Rejected('not_found', 404)
            root = project_root(project_id)
            if (self.command == 'GET' and len(part) == 5 and part[0] == 'tasks'
                    and part[2] == 'implementation-resume-receipts'):
                self.reply(200, implementation_resume_receipt(root, project_id, part[1], part[3], part[4]))
                return
            if self.command == 'GET' and part == ['role-settings'] and not (root / 'route.json').is_file():
                if (root / 'product-role-seed.json').is_file():
                    raise Rejected('project_not_bound', 404)
                self.reply(200, {'roles': [settings_view(slug, profile)
                           for slug, profile in role_profiles.editable_profiles(root).items()], 'supportsRoleSkills': True,
                           **live_project.live_harness.model_catalog()})
                return
            if self.command == 'PUT' and not part:
                root.mkdir(parents=True, exist_ok=True, mode=0o700)
            if not root.is_dir():
                raise Rejected('project_not_bound', 404)
            with (root / 'product.lock').open('a') as lock:
                flock(lock, LOCK_EX)
                code, result = self.operation(root, project_id, part, data)
            self.reply(code, result)
        except Rejected as error:
            self.reply(error.code, {'error': error.reason})
        except team_templates.TemplateError as error:
            self.reply(error.status, {'error': error.reason})
        except (ValueError, UnicodeError):
            self.reply(400, {'error': 'invalid_request'})
        except (RuntimeError, URLError, TimeoutError, subprocess.SubprocessError) as error:
            self.log_error('Adapter operation incomplete (%s)', type(error).__name__)
            self.reply(503, {'error': 'operation_incomplete'})

    def operation(self, root, project_id, part, data):
        method = self.command
        if method == 'PUT' and not part:
            return 200, bind(root, project_id, data, self.server.seed_review)
        binding = team.load_optional(root / 'product-binding.json')
        project = project_view(root, binding)
        if method == 'GET' and not part:
            return 200, project
        if part == ['role-settings'] and method == 'GET':
            route = role_profiles.read_route(root)
            return 200, {'roles': [settings_view(slug, profile)
                         for slug, profile in role_profiles.editable_profiles(root, route).items()],
                         'supportsRoleSkills': True,
                         'projection': role_list(root, route),
                         **live_project.live_harness.model_catalog()}
        if len(part) == 2 and part[0] == 'role-settings' and method == 'PUT':
            if set(data) - {'skills'} != {'expectedVersion','instructions','modelStrategy','model','reasoningLevel'}:
                raise Rejected('invalid_role_settings',400)
            if 'skills' in data and data['skills'] is None:
                raise Rejected('invalid_role_skills',400)
            try:
                result = role_profiles.update(root,part[1],data['expectedVersion'],
                    instructions=data['instructions'],modelStrategy=data['modelStrategy'],
                    model=data['model'],reasoningLevel=data['reasoningLevel'],skills=data.get('skills'))
            except KeyError as error:
                raise Rejected('team_role_not_found',404) from error
            except ValueError as error:
                raise Rejected(str(error),400 if str(error) in ('invalid_role_settings', 'invalid_role_skills') else 409) from error
            return 200, settings_view(part[1],result)
        if part == ['roles']:
            if method == 'GET':
                return 200, role_list(root, role_profiles.read_route(root))
            if method == 'POST':
                return 200, create_role(root, data)
        if part == ['tasks'] and method == 'POST':
            return 202, snapshot(root, binding, start_task(root, data))
        if len(part) in (2, 3) and part[0] == 'tasks':
            if len(part) == 2 and method == 'GET':
                return 200, snapshot(root, binding, read_task(root, part[1]))
            task, scope, current_task = generation_store.find_task(root, part[1])
            if not task:
                raise Rejected('task_not_found', 404)
            if team.GROUP == 'gura-v12' and method == 'POST' and part[2:] == ['rollback']:
                return 200, adopt_candidate(root, scope, binding, task, data, rollback=True)
            if not current_task:
                # Retired generations are readable through GET but cannot
                # finalize, invalidate or fetch a new-generation artifact.
                raise Rejected('stale_generation')
            if part[2:] == ['answers'] and method == 'POST':
                answer_question(root, scope, task, data)
                return 200, snapshot(root, binding, task)
            if team.GROUP == 'gura-v12' and method == 'POST' and part[2:] == ['adopt']:
                return 200, adopt_candidate(root, scope, binding, task, data)
            if part[2:] == ['usage'] and method == 'GET' and team.GROUP == 'gura-v12':
                release = snapshot(root, binding, task).get('release')
                if not release or not release.get('usage'):
                    raise Rejected('artifact_not_delivered')
                return 200, {**release['usage'], 'candidateSha':release['sha'],
                             'content':parallel_delivery.usage(root / 'repository', release['sha'])}
            if part[2:] == ['artifact'] and method == 'GET':
                delivery = snapshot(root, binding, task)['delivery']
                if delivery is None:
                    raise Rejected('artifact_not_delivered')
                source = artifact_source(root, delivery['sha'])
                return 200, {**delivery['artifact'], 'sha': delivery['sha'], 'content': source.decode('utf-8')}
            if part[2:] == ['finalize'] and method == 'POST':
                return 200, finalize(root, binding, task, data)
            if team.GROUP == 'gura-v12' and part[2:] == ['revoke-work-item'] and method == 'POST':
                return 200, revoke_work_item(root, scope, task, data)
            if part[2:] == ['resume-implementation'] and method == 'POST':
                return 200, resume_implementation(root, scope, task, data)
            if part[2:] == ['invalidate'] and method == 'POST':
                fields(data, ('generation',))
                assert_current(root, task)
                if data['generation'] != task['generation']:
                    raise Rejected('stale_generation')
                invalidate_task(root, scope, task)
                return 200, {'status': 'invalidated', 'generation': task['generation']}
        raise Rejected('not_found', 404)

    do_GET = do_PUT = do_POST = do_DELETE = handle_request


if __name__ == '__main__':
    legacy = team.GROUP == 'project-product' and team.BASE == 'http://127.0.0.1:33124/api'
    isolated = team.GROUP == 'gura-v12' and team.BASE == 'http://127.0.0.1:33132/api' and PORT == 33133
    if not (legacy or isolated) or team.KEY:
        raise SystemExit('Use the assigned product-adapter ports and local board principal.')
    token = Path(os.environ['TEAM_PRODUCT_TOKEN_FILE']).read_bytes().strip()
    if len(token) != 64 or any(byte not in b'0123456789abcdef' for byte in token):
        raise SystemExit('Expected a 32-byte hex token in the configured file.')
    os.umask(0o077)
    with ThreadingHTTPServer(('127.0.0.1', PORT), API) as server:
        server.authorization = b'Bearer ' + token
        server.seed_review = os.environ.get('TEAM_PRODUCT_REWORK_PROBE') == '1'
        stop = Event()
        def process_wakes():
            while not stop.wait(2):
                try:
                    peer_wakeup.sweep(team.STATE, role_profiles.read_route)
                except (OSError, RuntimeError, ValueError) as error:
                    print(f'Peer wake reconciliation incomplete: {type(error).__name__}', flush=True)
        if isolated:
            Thread(target=process_wakes, daemon=True).start()
        try:
            server.serve_forever()
        finally:
            stop.set()
