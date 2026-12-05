"""Paperclip orchestration for a real-model, narrowly authorized CLI project."""
import argparse
from contextvars import ContextVar
from fcntl import LOCK_EX, flock
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import subprocess
from tempfile import TemporaryDirectory
import time
from urllib.error import URLError
from urllib.parse import urlencode
import uuid

import focus_check as focus
import generation_store
import gura_profiles
import live_harness
import parallel_delivery
from resource_guardian_admission import AdmissionDenied, class_for_kind, require_dispatch
import role_profiles
import team
import work_item_git
import work_item_permission
from team import checked_id, event, git, http, load_optional, project_root, save, wait_for


TAGS = dict(zip(focus.PHASES, ('v1.0.0', 'v1.1.0', 'v1.2.0')))
HANDOFF = dict(zip(focus.PHASES, (None, 'initial', 'day')))


def dispatch(root, route, kind, phase, role, parent=None, dependency=None, *, variant=None, board=False,
             checkpoint=None):
    if kind == 'plan':
        if role != 'gura' or team.KEY or team.AGENT or team.RUN:
            raise PermissionError('Only trusted intake may start lead planning')
    elif kind == 'replan' and board and not (team.KEY or team.RUN or team.AGENT) and role == 'gura':
        pass
    elif not (team.KEY and team.RUN and team.AGENT == route['actors']['gura']):
        raise PermissionError('Only the project lead may dispatch team work')
    suffix = '' if variant is None else f' / {variant}'
    title = generation_store.title_for(root, f'Focus Summary / {phase} / {kind}{suffix}')
    body = {'title': title, 'description': json.dumps({'phase': phase, 'kind': kind, 'variant': variant}),
            'projectId': route['project'], 'assigneeAgentId': route['actors'][role], 'status': 'todo',
            'idempotencyKey': f'{root.name}:{phase}:{kind}{suffix}'}
    if parent:
        body['parentId'] = parent
    if dependency:
        body['blockedByIssueIds'] = [dependency]
    if checkpoint:
        record, field, persist = checkpoint
        pending = field + 'Pending'
        if record.get(field):
            return record[field]
        prior_issue = _dispatch_receipt(route, body)
        if prior_issue:
            record[field] = prior_issue
            record.pop(pending, None)
            persist()
            return prior_issue
        if record.get(pending):
            # The earlier POST may still commit. A temporary issue-list
            # absence or expiring idempotency key is not proof of failure.
            raise RuntimeError('Paperclip dispatch outcome is unconfirmed')
    # Refuse large new dispatches before posting. Existing work may be read
    # back under pressure.
    if os.environ.get('SONETTO_GUARDIAN_ADMISSION') == '1':
        require_dispatch(root, class_for_kind(kind))
    if checkpoint:
        record[pending] = True
        persist()
    create = team.guardian_board_http if kind == 'plan' and checkpoint and team.guardian_resume_configured() else http
    issue = create(f"/companies/{route['company']}/issues", body)
    if checkpoint:
        issue_id = checked_id(issue['id'])
        _check_dispatch_receipt(route, body, issue, issue_id)
        record[field] = issue_id
        record.pop(pending)
        persist()
    event(root, 'issue_dispatched', phase=phase, kind=kind, role=role, issue=issue['id'], actor=route['actors'][role])
    return issue['id']


def _dispatch_receipt(route, body):
    # A bounded page is not proof that an issue is absent.
    filters = {'projectId': route['project'], 'limit': 1000, 'sortField': 'id', 'sortDir': 'asc'}
    parent = body.get('parentId')
    if parent:
        filters['parentId'] = parent
    matches = []
    while True:
        rows = http(f"/companies/{route['company']}/issues?{urlencode(filters)}")
        matches.extend(row for row in rows if row['projectId'] == body['projectId']
                       and row.get('parentId') == parent and row['title'] == body['title'])
        if len(matches) > 1:
            raise RuntimeError('Paperclip dispatch has more than one matching issue')
        if len(rows) < filters['limit']:
            break
        cursor = checked_id(rows[-1]['id'])
        if cursor <= filters.get('afterId', ''):
            raise RuntimeError('Paperclip dispatch lookup did not advance')
        filters['afterId'] = cursor
    if matches:
        issue = checked_id(matches[0]['id'])
        detail = http(f'/issues/{issue}')
        _check_dispatch_receipt(route, body, detail, issue)
        if {row['id'] for row in detail.get('blockedBy', [])} != set(body.get('blockedByIssueIds', [])):
            raise RuntimeError('Paperclip dispatch dependencies do not match')
        return issue
    return None


def _check_dispatch_receipt(route, body, detail, issue):
    try:
        description = json.loads(detail.get('description') or 'null')
    except (TypeError, ValueError) as error:
        raise RuntimeError('Paperclip dispatch description is invalid') from error
    if (detail.get('id') != issue or detail.get('companyId') != route['company']
            or detail.get('projectId') != body['projectId']
            or detail.get('parentId') != body.get('parentId')
            or detail.get('title') != body['title']
            or detail.get('assigneeAgentId') != body['assigneeAgentId']
            or description != json.loads(body['description'])
            or detail.get('status') == 'cancelled'):
        raise RuntimeError('Paperclip dispatch receipt does not match the authorized work')


# Populated only around an employee action selected by process() under its issue lock.
_WORKER_CLAIM = ContextVar('paperclip_worker_claim', default=None)


def _under_claim(action, *, root, route, issue, role, phase, task, assignment, mode, args):
    if not live_harness.rc5_worker(role):
        return action(*args)
    if not task or not still_current(root, task) or not task.get('requestId'):
        raise RuntimeError('rc.5 pilot requires a current isolated product generation')
    frozen = (assignment or {}).get('roleSettings', {}).get(role)
    if (not frozen or frozen.get('agentId') != team.AGENT or not frozen.get('version')
            or not frozen.get('effectiveModel') or 'effectiveReasoning' not in frozen
            or not isinstance(frozen.get('name'), str) or not isinstance(frozen.get('instructions'), str)
            or not isinstance(frozen.get('skills'), list)):
        raise RuntimeError('Missing frozen assigned worker route')
    role_profiles.validate_skills(frozen['skills'])
    context = {'root': root, 'projectRoot': project_of(root), 'company': route['company'],
               'project': route['project'], 'agentId': team.AGENT, 'issue': issue, 'phase': phase,
               'role': assignment['sessionRole'] if mode == 'implement' else role, 'mode': mode,
               'generation': generation_store.generation_of(task), 'task': task['requestId'], 'owner': task,
               'profile': gura_profiles.with_defaults(frozen, assignment.get('guraDefaults', {}).get(role))}
    token = _WORKER_CLAIM.set(context)
    try:
        return action(*args)
    finally:
        _WORKER_CLAIM.reset(token)


def _worker_turn(root, role, issue, phase, retry_key, profile):
    c = _WORKER_CLAIM.get()
    if (not c or (root, role, issue, phase, profile) != (c['root'], c['role'], c['issue'], c['phase'], c['profile'])
            or team.AGENT != c['agentId'] or not team.KEY or not team.RUN):
        raise PermissionError('rc.5 worker turn is not the claimed frozen assignment')
    # Deliberately exclude heartbeat/run ID and prompt: the same work is readmitted by a new heartbeat.
    identity = [c[k] for k in ('company', 'project', 'generation', 'task', 'agentId', 'issue', 'role', 'phase')]
    request = str(uuid.uuid5(uuid.NAMESPACE_URL, json.dumps([*identity, retry_key], separators=(',', ':'))))
    def recheck():
        if not still_current(root, c['owner']) or work_item_permission.revoked(root, issue):
            raise PermissionError('Worker assignment is no longer current')
    return {'requestId': request, 'projectRoot': c['projectRoot'], 'generationRoot': c['root'], 'mode': c['mode'],
            'agentId': c['agentId'], 'runId': team.RUN, 'recheck': recheck}


def turn(root, role, issue, cwd, prompt, phase, *, retry_key=None, **capabilities):
    worker = (_worker_turn(root, role, issue, phase, retry_key, capabilities.get('profile'))
              if live_harness.rc5_worker(role) else None)
    suffix = f'-{retry_key}' if retry_key else ''
    receipt = root / f'turn-{issue}-{role}{suffix}.json'
    outcome = load_optional(receipt)
    if worker and outcome is not None:
        live_harness.rc5_launch(worker['projectRoot'])
        if outcome.get('rc5RequestId') != worker['requestId']:
            raise RuntimeError('Existing receipt is not this isolated rc.5 worker turn')
    if outcome is None:
        if worker:
            capabilities['worker_turn'] = worker
        outcome = live_harness.run(root, role, issue, cwd, prompt, phase, **capabilities)
        if not worker and team.AGENT and team.RUN:
            outcome.update(agentId=team.AGENT, runId=team.RUN)
        save(receipt, outcome)
        if not worker:
            event(root, 'harness_receipt', **outcome)
    if worker:
        # process() owns the issue lock. Recover either half without duplicating the historical event.
        log = root / 'events.jsonl'
        seen = False
        if log.exists():
            with log.open() as stream:
                seen = any(row.get('event') == 'harness_receipt' and row.get('rc5RequestId') == worker['requestId']
                           for row in map(json.loads, stream))
        if not seen:
            event(root, 'harness_receipt', **outcome)
    return outcome


def done(issue, comment):
    return http(f'/issues/{issue}', {'status': 'done', 'comment': comment}, 'PATCH')


def implementation_workspace(root, session_role):
    if session_role in ('developer', 'helper-repair'):
        return root / session_role
    return root / 'worktrees' / session_role


def employee_branch(repository, root, session_role):
    """Keep historical branch names for the first generation, isolate later ones."""
    branch = f'employee/{session_role}'
    if subprocess.run(['git', '-C', str(repository), 'show-ref', '--verify', '--quiet',
                      f'refs/heads/{branch}'], check=False, capture_output=True).returncode:
        return branch
    # The branch exists from an earlier generation or attempt.  A new
    # generation gets its own branch so its worktree cannot be the old one.
    return f'employee/{root.name}-{session_role}'


def project_of(root):
    meta = load_optional(root / 'generation.json') or {}
    return Path(meta['project']) if meta.get('project') else root


def still_current(root, task):
    if not task:
        return True
    current = generation_store.current_task(project_of(root)) or {}
    return (not current.get('invalidated')
            and current.get('requestId') == task.get('requestId')
            and current.get('generation') == task.get('generation'))


def freeze_product_roles(root, route, phase):
    path = root / f'role-planning-{phase}.json'
    planning = load_optional(path)
    if planning is None:
        planning = {'roles': role_profiles.editable_profiles(root, route), 'catalog': live_harness.model_catalog()}
        defaults = gura_profiles.freeze_defaults(team.STATE)
        if defaults:
            planning['guraDefaults'] = defaults
        save(path, planning)
    return planning


def manage(root, route, issue, phase, task=None):
    if not still_current(root, task):
        return
    plan_path = root / f'plan-{phase}.json'
    tracked = bool(task and task.get('planIssueId') == issue)
    if tracked:
        assignment = load_optional(plan_path)
        if assignment:
            dispatch_assignment(root, route, issue, phase, assignment, task=task)
            return
    request = focus.REQUESTS[phase]
    product_task = load_optional(root / 'product-task.json')
    workflow = (product_task or {}).get('workflow', {})
    if product_task and phase == 'initial':
        request += '\n\nOriginal Sonetto brief (within the project tool scope):\n' + product_task['brief']
        if workflow:
            answers = product_task.get('answers', {})
            if any(q['id'] not in answers for q in workflow['questions']):
                raise RuntimeError('Cannot plan with outstanding product decisions')
            request += '\n\nRecorded workflow and product decisions:\n' + json.dumps(
                {'workflow': workflow, 'answers': answers}, ensure_ascii=False)
    repository = root / 'repository'
    generation_base = None
    if product_task and phase == 'initial' and generation_store.generation_of(product_task) > 1:
        generation_base = git(repository, 'rev-parse', 'main')
    planning = freeze_product_roles(root, route, phase) if product_task else None
    selections = planning['roles'] if planning else {}
    catalog = planning['catalog'] if planning else None
    defaults = planning.get('guraDefaults', {}) if planning else {}
    profiles = ({actor: profile for actor, profile in selections.items() if not profile['builtin']}
                if planning else route['profiles'])
    choices = {}
    default_adviser = 'none'
    if phase == 'initial':
        previous = None
        instructions = ('Use project_submit to authorize the scoped implementation and independent verification. '
                        'Set the implementation brief in developer and the acceptance brief in reviewer.')
        fields = ('developer', 'reviewer')
        assignments = [('implement', 'assignee'), ('review', 'reviewerAssignee')]
        if workflow.get('mode') not in ('W2', 'W3'):
            default_adviser = 'helper'
            fields += ('helper',)
            assignments += [('advise', 'advisor')]
            instructions += ' In helper, authorize an adviser to send edge cases to the implementer before coding.'
        else:
            instructions += ' Use the recorded decisions and limit work to the local change.'
        if parallel_delivery.enabled(product_task):
            fields += ('usage',)
            instructions += ' Also authorize a distinct parallel contributor in usage to write USAGE.md, scoped to this CLI.'
        for mode, field in assignments:
            custom = [slug for slug, profile in profiles.items() if profile['mode'] == mode]
            if custom:
                choices[field] = [role_profiles.BUILTIN[mode], *custom]
    else:
        previous = load_optional(root / f"release-{HANDOFF[phase]}.json")
        if previous is None:
            raise RuntimeError('Missing prior release')
        available = bool(live_harness.session_files(root, previous['sessionRole'], previous['session']))
        eligible = previous['role'] if available else 'helper'
        instructions = (f'Previous release {previous["sha"]} was delivered by {previous["role"]}. '
                        f'The recorded session {previous["session"]} is {"available" if available else "unavailable"}. '
                        f'Eligible implementation employee is {eligible}. Keep the existing released behavior. '
                        'Use project_submit with the literal role name in assignee, explain your routing in reason, '
                        'and write the implementation and independent review briefs in developer and reviewer.')
        fields = ('assignee', 'reason', 'developer', 'reviewer')
        choices['assignee'] = [eligible]
        advisers = [slug for slug, profile in profiles.items() if profile['mode'] == 'advise']
        reviewers = [slug for slug, profile in profiles.items() if profile['mode'] == 'review']
        if advisers:
            choices['advisor'] = ['none', *advisers]
            fields += ('helper',)
            instructions += ' If an adviser is useful, put its task brief in helper; use none only if advice is unnecessary.'
        if reviewers:
            choices['reviewerAssignee'] = ['reviewer', *reviewers]
    if choices:
        instructions += (f' Choose the exact role IDs for these assignment fields: {json.dumps(choices)}.'
                         f' User-configured role descriptions: {json.dumps({slug: item["description"] for slug, item in profiles.items()}, ensure_ascii=False)}.'
                         ' Choose a specialist whose stated use fits the task.')
    preferred = {'advisor': default_adviser,
                 'assignee': 'developer', 'reviewerAssignee': 'reviewer'}
    if 'usage' in fields:
        preferred['usage'] = 'helper'
    model_fields = {}
    for slot, fallback in preferred.items():
        candidates = {actor: role_profiles.eligible_models(selections[actor], catalog)
                      for actor in choices.get(slot, [fallback])
                      if actor in selections and selections[actor]['modelStrategy'] == 'gura'}
        if candidates:
            field = slot + 'Model'
            model_fields[slot] = field
            choices[field] = ['use-role-settings', *sorted({model for values in candidates.values() for model in values})]
            instructions += (f' For {field}, select an eligible model for the role in {slot}: '
                             f'{json.dumps(candidates)}. For other roles or none, use use-role-settings.')
    try:
        outcome = turn(root, 'gura', issue, root, f'{request}\n\n{instructions}', phase,
                       fields=tuple(dict.fromkeys((*fields, *choices))), choices=choices,
                       profile=gura_profiles.with_defaults(None, defaults.get('gura')))
    except live_harness.RoleModelUnavailable as exc:
        if not still_current(root, task):
            return
        http(f'/issues/{issue}', {
            'status': 'blocked',
            'comment': str(exc),
            'unblockDescriptor': {'owner': {'agentId': route['actors']['gura']},
                                  'action': 'Resume the same planning issue after the gateway route is available.'},
        }, 'PATCH')
        event(root, 'issue_blocked', issue=issue, phase=phase, reason='lead_model_unavailable')
        return
    if not still_current(root, task):
        return
    plan = outcome['decision']
    if any(field in plan and plan[field] not in allowed for field, allowed in choices.items()):
        raise RuntimeError('Gura selected an employee outside the assignment policy')
    if product_task and (load_optional(root / 'product-task.json') or {}).get('invalidated'):
        return
    role = plan.get('assignee', 'developer')
    adviser = plan.get('advisor', default_adviser)
    reviewer = plan.get('reviewerAssignee', 'reviewer')
    base = previous['sha'] if previous else (generation_base or route['base'])
    session_role = previous['sessionRole'] if previous and available else ('helper-repair' if previous else role)
    workspace = implementation_workspace(root, session_role)
    if workspace.exists():
        branch = git(workspace, 'symbolic-ref', '--short', 'HEAD')
        if branch not in (f'employee/{session_role}', f'employee/{root.name}-{session_role}'):
            raise RuntimeError('Work-item branch does not match its employee assignment')
    else:
        branch = employee_branch(repository, root, session_role)
    work_item_git.provision(repository, workspace, branch, base)
    assignment = {'plan': plan, 'role': role, 'advisor': adviser, 'reviewer': reviewer,
                  'sessionRole': session_role, 'base': base,
                  'priorSession': previous['session'] if previous else None,
                  'expectedSession': previous['session'] if previous and available else None,
                  'priorOwner': previous['owner'] if previous else None}
    if defaults:
        assignment['guraDefaults'] = defaults
    if selections:
        assignment['roleSettings'] = {
            actor: role_profiles.freeze(selections[actor], catalog, plan.get(model_fields.get(slot)))
            for slot, actor in (('advisor', adviser), ('assignee', role), ('reviewerAssignee', reviewer))
            if actor != 'none'
        }
    if 'usage' in plan:
        if 'helper' not in assignment.get('roleSettings', {}):
            assignment['roleSettings']['helper'] = role_profiles.freeze(
                selections['helper'], catalog, plan.get(model_fields.get('usage')))
        assignment['parallelUsage'] = True
        state = parallel_delivery.current(root)
        if not state:
            save(root / 'parallel-contribution.json', {'revision':1,'brief':plan['usage']})
    save(plan_path, assignment)
    if previous and not available:
        event(root, 'session_handover', phase=phase, priorOwner=previous['owner'], priorSession=previous['session'],
              successor=route['actors'][role], base=base)
    dispatch_assignment(root, route, issue, phase, assignment, task=task if tracked else None)


def guardian_wait_intent(route, task):
    return {**{key: task[key] for key in ('taskId', 'generation', 'requestId', 'sourceTurnId')},
            'projectId': route['project']}


def guardian_wait_receipt_matches(receipt, route, issue, task, *, run_id, agent_id):
    if not isinstance(receipt, dict) or not isinstance(run_id, str) or not agent_id:
        return False
    try:
        if checked_id(run_id) != run_id:
            return False
    except ValueError:
        return False
    expected = {**guardian_wait_intent(route, task), 'runId': run_id, 'issueId': issue,
                'agentId': agent_id, 'companyId': route['company']}
    return (type(receipt.get('generation')) is int
            and type(receipt.get('statusVersion')) is int and receipt['statusVersion'] >= 0
            and all(receipt.get(name) == value for name, value in expected.items()))


def publish_guardian_wait(route, issue, task):
    body = guardian_wait_intent(route, task)
    path = f'/issues/{issue}/sonetto-guardian-wait'
    try:
        reply = http(path, body, 'PUT')
    except (ConnectionError, TimeoutError, URLError, json.JSONDecodeError):
        reply = http(path, body, 'PUT')
    receipt = reply.get('wait') if isinstance(reply, dict) else None
    if not guardian_wait_receipt_matches(receipt, route, issue, task, run_id=team.RUN, agent_id=team.AGENT):
        raise RuntimeError('Paperclip returned an unconfirmed Guardian wait')
    return receipt


def dispatch_assignment(root, route, issue, phase, assignment, *, task):
    tracked = task is not None
    plan_path = root / f'plan-{phase}.json'
    role, adviser = assignment['role'], assignment['advisor']
    if tracked:
        actors = assignment.get('dispatchActors')
        if actors is None:
            settings = assignment.get('roleSettings', {})
            roles = {role, adviser, 'gura'} - {'none'}
            if assignment.get('parallelUsage'):
                roles.add('helper')
            actors = {name: settings.get(name, {}).get('agentId') or route['actors'][name] for name in roles}
            original_turn = load_optional(root / f'turn-{issue}-gura.json') or {}
            actors['gura'] = original_turn.get('agentId') or actors['gura']
            assignment['dispatchActors'] = actors
            save(plan_path, assignment)
        if any(route['actors'].get(name) != agent for name, agent in actors.items()):
            raise RuntimeError('The frozen dispatch employees no longer match the project route')
    advice = assignment.get('adviceIssue') if tracked else None
    if adviser != 'none' and not advice:
        advice = dispatch(root, route, 'advise', phase, adviser, issue, checkpoint=(
            assignment, 'adviceIssue', lambda: save(plan_path, assignment)) if tracked else None)
    if advice:
        assignment['adviceIssue'] = advice
        save(plan_path, assignment)
    if assignment.get('parallelUsage'):
        state = parallel_delivery.current(root)
        if not state.get('issue'):
            path = root / 'parallel-contribution.json'
            extra = dispatch(root, route, 'usage', phase, 'helper', issue, variant=state['revision'],
                             checkpoint=(state, 'issue', lambda: save(path, state)) if tracked else None)
            save(root / 'parallel-contribution.json', {**state,'issue':extra})
    try:
        assignment['implementIssue'] = dispatch(root, route, 'implement', phase, role, issue, advice,
            checkpoint=(assignment, 'implementIssue', lambda: save(plan_path, assignment)) if tracked else None)
    except AdmissionDenied:
        if not tracked:
            raise
        assignment['waitingForResources'] = True
        native_wait = os.environ.get('SONETTO_GUARDIAN_NATIVE_WAIT') == '1'
        if assignment.get('guardianWaitRunId') != team.RUN:
            assignment.pop('guardianWaitRunId', None)
            assignment.pop('guardianWaitReceipt', None)
        if native_wait:
            assignment['guardianWaitRunId'] = team.RUN
        save(plan_path, assignment)
        if native_wait:
            assignment['guardianWaitReceipt'] = publish_guardian_wait(route, issue, task)
            save(plan_path, assignment)
        return
    assignment.pop('waitingForResources', None)
    assignment.pop('guardianWaitRunId', None)
    assignment.pop('guardianWaitReceipt', None)
    save(plan_path, assignment)
    done(issue, f'Gura planned {phase}; implementation assigned to {role}.')


def deliver_usage(root, route, issue, parent, variant, assignment, task):
    state = parallel_delivery.current(root)
    if state.get('revision') != variant or (state.get('issue') and state['issue'] != issue):
        return
    workspace = root / 'worktrees' / issue
    base = assignment['base']
    work_item_git.provision(root / 'repository', workspace, 'employee/' + issue, base)
    outcome = turn(root, 'helper', issue, workspace,
        'Author a short USAGE.md for Focus Summary. It takes a CSV with date,topic,minutes and prints JSON. '
        f'Authorized brief: {state["brief"]}. '
        f'Preserve any exact wording in this recorded revision: {state.get("userBrief", "")}. '
        'Use project_submit content for the Markdown.',
        'initial', fields=('content',), isolate_issue=True, profile=assigned_profile(assignment, route, 'helper'))
    if not still_current(root, task):
        return
    with work_item_permission.publication(root, issue) as permitted:
        if not permitted:
            return
        path = workspace / parallel_delivery.SOURCE
        content = parallel_delivery.checked_text(outcome['decision']['content'])
        if git(workspace, 'rev-parse', 'HEAD') == base:
            if path.is_symlink() or (path.exists() and (not path.is_file() or path.stat().st_nlink != 1)):
                raise RuntimeError('Usage output path is not a private regular file')
            path.write_text(content)
        sha = work_item_git.seal(workspace, base, [parallel_delivery.SOURCE], 'CLI usage notes',
                                 [f'Paperclip issue: {issue}'])
        save(root / f'contribution-{issue}.json', {'issueId':issue,'sha':sha,'revision':variant,
             'sessionId':outcome['sessionId'],'runId':outcome.get('runId')})
        done(issue, f'Usage contribution {sha}')


def replan_usage(root, route, issue, parent, variant, assignment, task):
    state = parallel_delivery.current(root)
    if state.get('revision') == variant:
        replacement = state.get('issue') or dispatch(root, route, 'usage', 'initial', 'helper', parent, variant=variant)
        save(root / 'parallel-contribution.json', {**state,'issue':replacement})
        done(issue, 'Replacement already authorized.')
        return
    if (state.get('revision') != variant-1 or not state.get('issue')
            or not work_item_permission.revoked(root, state['issue'])):
        return
    request = load_optional(root / f'usage-replan-{variant}.json')
    if not request or request['replaces'] != state['issue']:
        raise RuntimeError('Missing authorized replan request')
    outcome = turn(root, 'gura', issue, root,
        f'Replan only the USAGE.md work item. Original scope: {state["brief"]}. '
        f'New user requirement: {request["brief"]}. In project_submit set usage to the new brief.',
        'initial', fields=('usage',), profile=assigned_profile(assignment, route, 'gura'))
    if not still_current(root, task):
        return
    next_state = {'revision':variant,'brief':outcome['decision']['usage'],'userBrief':request['brief']}
    save(root / 'parallel-contribution.json', next_state)
    replacement = dispatch(root, route, 'usage', 'initial', 'helper', parent, variant=variant)
    save(root / 'parallel-contribution.json', {**next_state,'issue':replacement})
    event(root, 'usage_replanned', previous=request['replaces'], replacement=replacement,
          leadSession=outcome['sessionId'], revision=variant)
    done(issue, f'Replacement {replacement} authorized.')



def collaborate(root, route, issue, phase, role, assignment, task=None):
    if not still_current(root, task):
        return
    recipient = assignment['role']
    profile = route['profiles'].get(role)
    workspace = implementation_workspace(root, assignment['sessionRole']) if profile else root
    targets = None
    if task is not None and team.GROUP == 'gura-v12':
        # The adviser may start while the Lead is persisting the dependent issue ID.
        target = wait_for(lambda: (load_optional(root / f'plan-{phase}.json') or {}).get('implementIssue'),
                          'Lead implementation work item', seconds=20)
        targets = {recipient: target}
    turn(root, role, issue, workspace,
         f'{focus.REQUESTS[phase]}\n\nYour task from gura: {assignment["plan"]["helper"]}\n'
         f'Send concrete advice (under 1800 characters) to {recipient} with peer_send, '
         'using the current work item ID as the message ID. Summarize after it succeeds. '
         f'Current work item ID: {issue}.',
         phase, peer=True, peers=[recipient], code=bool(profile), profile=assigned_profile(assignment, route, role),
         runtime_cwd=root, peer_targets=targets)
    if not still_current(root, task):
        return
    with work_item_permission.publication(root, issue) as permitted:
        if not permitted:
            return
        if not peer_message(root, issue, role, recipient):
            raise RuntimeError('Adviser did not send durable advice')
        team.mirror_messages(root, issue, role)
        done(issue, 'The adviser supplied project advice.')


def peer_message(root, issue, sender, recipient, reply=False, reply_to_issue=None):
    database = root / 'messages.sqlite'
    if not database.exists():
        return False
    with sqlite3.connect(database) as connection:
        return connection.execute(
            '''SELECT 1 FROM messages m
               LEFT JOIN messages parent ON parent.id = m.reply_to
               WHERE m.issue = ? AND m.sender = ? AND m.recipient = ?
                 AND (? = 0 OR (parent.sender = m.recipient AND parent.recipient = m.sender
                                AND (? IS NULL OR parent.issue = ?))) LIMIT 1''',
            (issue, sender, recipient, reply, reply_to_issue, reply_to_issue)).fetchone() is not None


def start_review(root, route, issue, candidate):
    stage = {'id': str(uuid.uuid5(uuid.NAMESPACE_URL, issue)), 'type': 'review',
             'participants': [{'type': 'agent', 'agentId': route['actors'][candidate.get('reviewer', 'reviewer')]}]}
    http(f'/issues/{issue}', {'status': 'in_review', 'executionPolicy': {'stages': [stage]},
                              'comment': f'Candidate {candidate["sha"]} session {candidate["session"]}'}, 'PATCH')


def assigned_profile(assignment, route, role):
    profile = assignment.get('roleSettings', {}).get(role) or route['profiles'].get(role)
    return gura_profiles.with_defaults(profile, assignment.get('guraDefaults', {}).get(role))


def implement(root, route, issue, phase, role, assignment, execution_state, task=None):
    if not still_current(root, task):
        return
    if work_item_permission.revoked(root, issue):
        return
    candidate_file = root / f'candidate-{issue}.json'
    candidate = load_optional(candidate_file)
    decision = None
    rejection = None
    adviser = assignment.get('advisor', 'helper' if phase == 'initial' else 'none')
    reviewer = assignment.get('reviewer', 'reviewer')
    if execution_state.get('status') == 'changes_requested':
        decision = checked_id(execution_state['lastDecisionId'])
        if (candidate is None or candidate['owner'] != team.AGENT
                or execution_state.get('lastDecisionOutcome') != 'changes_requested'):
            raise RuntimeError('Review return does not match the original employee and candidate')
        if candidate.get('returnDecision') != decision:
            rejection = load_optional(root / f'rejected-{issue}-{candidate["sha"]}.json')
            if (not rejection or rejection['sha'] != candidate['sha']
                    or rejection['reviewer'] != route['actors'][reviewer]):
                raise RuntimeError('Missing SHA-bound rejection for the current review return')
            receipt = root / f'returned-{issue}-{decision}.json'
            if not receipt.exists():
                # The reassignment can end the reviewer's Process run before
                # its PATCH returns. Record the committed result at checkout.
                returned = {'issue': issue, 'sha': candidate['sha'], 'reviewer': rejection['reviewer'],
                            'decision': decision, 'assignee': team.AGENT, 'status': 'in_progress',
                            'target': git(root / 'repository', 'rev-parse', 'main'),
                            'observedBy': 'developer_checkout'}
                if task is not None or team.GROUP == 'project-product':
                    returned.update(runId=team.RUN, reviewerRunId=rejection['runId'],
                                    employeeSessionId=candidate['session'])
                save(receipt, returned)
                event(root, 'review_changes_requested', **returned)
    if candidate is None or rejection is not None:
        session_role = assignment['sessionRole']
        workspace = implementation_workspace(root, session_role)
        base = candidate['sha'] if rejection else assignment['base']
        requirement = focus.REQUESTS[phase]
        prompt = (f'{requirement}\n\nGura assigned you: {assignment["plan"]["developer"]}\n'
                  f'Base commit {base}. Read the code, write only focus_summary.py and run project_check.')
        if rejection:
            prompt += (f'\nPaperclip returned this same work item for changes on {base}. '
                       f'Repair the defects in this reviewer report and preserve the rest of the contract:\n'
                       f'{rejection["rationale"]}')
        elif phase != 'initial' and assignment['expectedSession'] is None:
            prompt += (f' You are picking up the released work from the prior developer session '
                       f'{assignment["priorSession"]}. Read the code and preserve earlier behavior.')
        if not rejection and adviser != 'none':
            prompt += (f' Read peer_inbox first for advice from {adviser}. Reply using peer_send with its actual '
                       f'message ID as replyTo and use {issue} as your reply message ID.')
            if assignment.get('adviceIssue'):
                prompt += f' The advice message ID ends in {assignment["adviceIssue"]}.'
        prompt += (' A project_check with passed=true proves the listed checks ran and passed. '
                   'The host creates the candidate SHA after your turn. When your required peer work and '
                   'one successful check are complete, report the result without further tool calls.')
        outcome = turn(root, session_role, issue, workspace, prompt, phase, retry_key=decision,
                       peer=True, code=True, edit=True, profile=assigned_profile(assignment, route, role), peer_actor=role,
                       peers=[adviser] if adviser != 'none' else None)
        if not still_current(root, task) or work_item_permission.revoked(root, issue):
            return
        expected_session = candidate['session'] if rejection else assignment['expectedSession']
        if expected_session and outcome['sessionId'] != expected_session:
            raise RuntimeError('The original employee did not adopt the required DSH session')
        required_tools = {'project_check'} if outcome.get('recoveredAttempt') else {'project_read', 'project_write', 'project_check'}
        if not required_tools <= {
                call['name'] for call in outcome['calls'] if call['status'] == 'completed'}:
            raise RuntimeError('Employee did not complete the expected project tools')
        if (not rejection and adviser != 'none'
                and not peer_message(root, issue, role, adviser, reply=True, reply_to_issue=assignment.get('adviceIssue'))):
            raise RuntimeError('Developer did not reply to the actual adviser message')
        if (team.GROUP == 'project-product' and not rejection and phase == 'initial'
                and (root / 'product-rework-probe').exists()):
            from rework_trial import inject_bom_failure
            inject_bom_failure(root, issue, workspace, outcome)
        markers = [f'Paperclip issue: {issue}']
        if rejection:
            markers.append(f'Review decision: {decision}')
        parallel = assignment.get('parallelUsage') and not rejection
        core_receipt = root / f'core-{issue}.json'
        saved_core = load_optional(core_receipt) if parallel else None
        with work_item_permission.publication(root, issue) as permitted:
            if not permitted:
                return
            head = saved_core['sha'] if saved_core else work_item_git.seal(
                workspace, base, [focus.SOURCE], f'Focus Summary: {phase}', markers)
            if parallel:
                save(core_receipt, {'sha':head})
        appendix = None
        if parallel:
            head, appendix = parallel_delivery.integrate(root, workspace, head, base)
        with work_item_permission.publication(root, issue) as permitted:
            if not permitted:
                return
            if adviser != 'none' and not rejection:
                team.mirror_messages(root, issue, role)
            candidate = {'sha': head, 'base': assignment['base'], 'session': outcome['sessionId'], 'sessionRole': session_role,
                         'role': role, 'owner': team.AGENT, 'issue': issue, 'phase': phase, 'reviewer': reviewer}
            if task is not None or team.GROUP == 'project-product':
                candidate['runId'] = outcome['runId']
            if appendix:
                candidate['usage'] = appendix
            if rejection:
                candidate.update(revisionBase=base, returnDecision=decision)
                if parallel_delivery.current(root):
                    candidate['usage'] = load_optional(root / f'contribution-{parallel_delivery.current(root)["issue"]}.json')
            save(candidate_file, candidate)
    with work_item_permission.publication(root, issue) as permitted:
        if permitted:
            start_review(root, route, issue, candidate)


def independent_check(workspace, phase):
    previous = os.environ.get('TEAM_BWRAP')
    os.environ['TEAM_BWRAP'] = live_harness.BWRAP
    try:
        return focus.check(workspace, phase)
    finally:
        if previous is None:
            del os.environ['TEAM_BWRAP']
        else:
            os.environ['TEAM_BWRAP'] = previous


def snapshot_source(repository, sha, destination):
    source = subprocess.check_output(['git', '-C', str(repository), 'show', f'{sha}:{focus.SOURCE}'])
    (destination / focus.SOURCE).write_bytes(source)


def review(root, issue, phase, assignment, route, task=None):
    if not still_current(root, task):
        return
    repository = root / 'repository'
    candidate = load_optional(root / f'candidate-{issue}.json')
    role = assignment.get('reviewer', 'reviewer')
    if (candidate is None or candidate['owner'] == team.AGENT or candidate['base'] != assignment['base']
            or candidate.get('reviewer', 'reviewer') != role):
        raise RuntimeError('Invalid or self-reviewed candidate')
    sha = candidate['sha']
    snapshot = root / 'reviews' / issue / sha
    snapshot.mkdir(parents=True, exist_ok=True)
    snapshot_source(repository, sha, snapshot)
    usage_prompt = ''
    if candidate.get('usage'):
        usage_prompt = '\nReview these integrated usage notes with the CLI:\n' + parallel_delivery.usage(repository, sha)
    anchor_path = root / f'{role}-cwd.json'
    anchor = load_optional(anchor_path)
    if anchor is None:
        first = load_optional(root / 'release-initial.json')
        anchor = {'issue': first['issue'] if first and first.get('reviewer', 'reviewer') == role else issue}
        save(anchor_path, anchor)
    runtime_cwd = root / 'reviews' / checked_id(anchor['issue'])
    if not runtime_cwd.is_dir():
        raise RuntimeError('Reviewer session workspace is unavailable')
    previous = load_optional(root / f'turn-{issue}-{role}.json')
    malformed = previous and previous['decision']['decision'] not in ('approved', 'rejected')
    review_key = sha if candidate.get('returnDecision') else 'verdict' if malformed else None
    outcome = turn(root, role, issue, snapshot,
                   f'{focus.REQUESTS[phase]}\n\nGura brief: {assignment["plan"]["reviewer"]}\n'
                   f'Independently review SHA {sha}. Read the source and invoke project_check. '
                   'passed=true means every listed check actually passed. Call project_submit with decision '
                   'exactly "approved" or "rejected". Put every explanation in rationale (up to 1800 characters), '
                   'then finish the turn.' + usage_prompt,
                   phase, retry_key=review_key, fields=('decision', 'rationale'),
                   code=True, runtime_cwd=runtime_cwd, profile=assigned_profile(assignment, route, role))
    if not still_current(root, task):
        return
    if work_item_permission.revoked(root, issue):
        return
    check = independent_check(snapshot, phase) if outcome['decision']['decision'] == 'approved' else {}
    with work_item_permission.publication(root, issue) as permitted:
        if not permitted:
            return
        verdict = outcome['decision']['decision']
        if (verdict not in ('approved', 'rejected')
                or not {'project_read', 'project_check', 'project_submit'} <= {
                    call['name'] for call in outcome['calls'] if call['status'] == 'completed'}):
            raise RuntimeError(f'Reviewer did not complete an admissible review for {sha}')
        if verdict == 'rejected':
            rationale = outcome['decision']['rationale']
            rejection = {'sha': sha, 'reviewer': team.AGENT, 'rationale': rationale}
            if task is not None or team.GROUP == 'project-product':
                rejection.update(runId=outcome['runId'], session=outcome['sessionId'])
            save(root / f'rejected-{issue}-{sha}.json', rejection)
            http(f'/issues/{issue}', {'status': 'in_progress', 'comment':
                 f'kind: review\ndecision: changes_requested\n\nCandidate {sha}\n\n{rationale}'}, 'PATCH')
            return
        approval = {'issue': issue, 'sha': sha, 'reviewer': team.AGENT, 'session': outcome['sessionId'], **check}
        if task is not None or team.GROUP == 'project-product':
            approval['runId'] = outcome['runId']
        save(root / f'review-{issue}.json', approval)
        done(issue, f'kind: review\ndecision: approved\n\nIndependent SHA-bound checks passed for {sha}')
        event(root, 'review_approved', **approval)


def process(key, role):
    if not (team.KEY and team.AGENT and team.RUN):
        raise RuntimeError('Paperclip run credentials required')
    project = project_root(key)
    route = role_profiles.read_route(project)
    if not route or route['actors'].get(role) != team.AGENT or route['company'] != os.environ.get('PAPERCLIP_COMPANY_ID'):
        raise RuntimeError('Wrong employee or company')
    run = http(f'/heartbeat-runs/{checked_id(team.RUN)}')
    if not run.get('issueId'):
        return
    if run['agentId'] != team.AGENT or run['companyId'] != route['company']:
        raise RuntimeError('Run identity mismatch')
    issue = checked_id(run['issueId'])
    task = None
    if team.GROUP == 'project-product' or (project / 'product-binding.json').is_file():
        # Wait for the adapter to record the issue it just created before
        # resolving ownership. Release this lock before taking the issue lock.
        with (project / 'product.lock').open('a') as lock:
            flock(lock, LOCK_EX)
            task = generation_store.current_task(project)
            preview = http(f'/issues/{issue}')
            root, owner = generation_store.generation_for_issue(project, issue, preview)
            if (task is None or owner is None or task.get('invalidated')
                    or owner.get('requestId') != task.get('requestId')
                    or owner.get('generation') != task.get('generation')):
                return
            root = generation_store.task_root(project, task)
    else:
        root = project
    with (root / f'issue-{issue}.lock').open('a') as lock:
        flock(lock, LOCK_EX)
        if task:
            current = generation_store.current_task(project) or {}
            if (current.get('invalidated') or current.get('requestId') != task.get('requestId')
                    or current.get('generation') != task.get('generation')):
                return
        if work_item_permission.revoked(root, issue):
            return
        item = http(f'/issues/{issue}')
        if item['projectId'] != route['project'] or item['assigneeAgentId'] != team.AGENT:
            return
        spec = json.loads(item['description'])
        kind, phase = spec['kind'], spec['phase']
        if phase not in focus.PHASES:
            raise RuntimeError('Unknown project request')
        assignment = load_optional(root / f'plan-{phase}.json')
        def employee_action(action, mode, *args):
            return _under_claim(action, root=root, route=route, issue=issue, role=role, phase=phase,
                                task=task, assignment=assignment, mode=mode, args=args)

        if assignment and role == assignment.get('reviewer', 'reviewer'):
            if item['status'] == 'in_review' and kind == 'implement':
                employee_action(review, 'review', root, issue, phase, assignment, route, task)
            return
        if item['status'] not in ('todo', 'in_progress') or load_optional(root / f'release-{phase}.json'):
            return
        if any(b['status'] != 'done' for b in item.get('blockedBy') or []):
            return
        expected = {'plan': 'gura', 'advise': assignment.get('advisor', 'helper') if assignment else None,
                    'implement': assignment['role'] if assignment else None,
                    'usage': 'helper' if assignment and assignment.get('parallelUsage') else None,
                    'replan': 'gura' if assignment and assignment.get('parallelUsage') else None}
        if expected.get(kind) != role:
            raise RuntimeError(f'Unexpected role/issue pair {role}/{kind}')
        http(f'/issues/{issue}/checkout', {'agentId': team.AGENT, 'expectedStatuses': ['todo', 'in_progress']})
        event(root, 'issue_claimed', issue=issue, actor=team.AGENT, run=team.RUN, role=role, phase=phase)
        if kind == 'plan':
            manage(root, route, issue, phase, task)
        elif kind == 'usage':
            employee_action(deliver_usage, 'advise', root, route, issue, item['parentId'], spec['variant'], assignment, task)
        elif kind == 'replan':
            replan_usage(root, route, issue, item['parentId'], spec['variant'], assignment, task)
        elif kind == 'advise':
            employee_action(collaborate, 'advise', root, route, issue, phase, role, assignment, task)
        else:
            employee_action(implement, 'implement', root, route, issue, phase, role, assignment,
                            item.get('executionState') or {}, task)


def wait_issue(root, route, phase, kind):
    title = generation_store.title_for(root, f'Focus Summary / {phase} / {kind}')
    def lookup():
        return next((i for i in http(f"/companies/{route['company']}/issues") if i['title'] == title), None)
    return wait_for(lookup, title, seconds=290)


def _recovered_receipt():
    configured = os.environ.get('SONETTO_RECOVERED_REVIEW_RECEIPT', '')
    receipt = Path(configured)
    if not configured or not receipt.is_absolute():
        raise RuntimeError('Recovered review settlement is not configured')
    return receipt


def _recovered_review_facts(root, route, issue, phase, assignment, task, receipt, inspect=True):
    """Read-only facts for a retained review; raises when a settlement precondition fails."""
    role = assignment.get('reviewer', 'reviewer')
    reviewer = route['actors'][role]
    candidate = load_optional(root / f'candidate-{issue}.json')
    if (candidate is None or candidate.get('issue') != issue or candidate.get('phase') != phase
            or candidate.get('owner') == reviewer or candidate.get('reviewer', 'reviewer') != role
            or candidate.get('base') != assignment['base']):
        raise RuntimeError('Invalid or self-reviewed candidate')
    sha = candidate['sha']
    work, runtime = root / 'reviews' / issue / sha, root / 'reviews' / issue
    for path in (work, runtime):
        if not path.is_dir() or path.resolve(strict=True) != path:
            raise RuntimeError('Original review workspace is unavailable')
    profile = assigned_profile(assignment, route, role)
    identity = [route['company'], route['project'], generation_store.generation_of(task),
                task['requestId'], reviewer, issue, role, phase]
    request = str(uuid.uuid5(uuid.NAMESPACE_URL, json.dumps([*identity, None], separators=(',', ':'))))
    operation = ((load_optional(root / 'actors' / role / 'rc5' / 'ledger.json') or {}).get('operations') or {}).get(request)
    if (not operation or operation.get('stage') not in ('bound', 'complete')
            or operation.get('agentId') != reviewer):
        raise RuntimeError('Original reviewer turn is not bound')
    run_id = checked_id(operation['runId'])
    artifact = subprocess.check_output(['git', '-C', str(root / 'repository'), 'show', f'{sha}:{focus.SOURCE}'])
    outcome = None
    if inspect:
        def recheck():
            if not still_current(root, task) or work_item_permission.revoked(root, issue):
                raise PermissionError('Worker assignment is no longer current')

        outcome = live_harness.run(root, role, issue, work, '', phase, fields=('decision', 'rationale'), code=True,
                                   runtime_cwd=runtime, profile=profile,
                                   worker_turn={'requestId': request, 'projectRoot': project_of(root),
                                                'generationRoot': root, 'mode': 'review', 'agentId': reviewer,
                                                'runId': run_id, 'recheck': recheck, 'inspectReview': True,
                                                'artifactSha256': hashlib.sha256(artifact).hexdigest()})
        if (outcome['sessionId'] != operation.get('sessionId')
                or (outcome.get('decision') or {}).get('decision') != 'approved'):
            raise RuntimeError('The original review was not a completed approval')
    actions = http(f'/issues/{issue}/recovery-actions?inspectSourceRunId={run_id}', agent=False)['actions']
    settled_actions = [row for row in actions if row.get('cause') == 'legacy_execution_requires_reconciliation'
                       and row.get('status') == 'resolved' and row.get('outcome') == 'blocked']
    if len(settled_actions) != 1:
        raise RuntimeError('Original execution recovery action is not unique')
    return {'receipt': receipt, 'role': role, 'reviewer': reviewer, 'candidate': candidate, 'sha': sha,
            'work': work, 'runtime': runtime, 'profile': profile, 'identity': identity, 'request': request,
            'operation': operation, 'run_id': run_id, 'artifact': artifact, 'outcome': outcome,
            'action_id': checked_id(settled_actions[0]['id'])}


def recovered_review(root, route, issue, phase, assignment, task=None):
    """Settle a reviewer turn that already finished, without starting another model turn."""
    receipt = _recovered_receipt()
    if not still_current(root, task):
        return None
    facts = _recovered_review_facts(root, route, issue, phase, assignment, task, receipt, inspect=True)
    outcome, sha, reviewer, run_id = facts['outcome'], facts['sha'], facts['reviewer'], facts['run_id']
    proof = {'companyId': route['company'], 'projectId': route['project'], 'issueId': issue,
             'actionId': facts['action_id'], 'runId': run_id, 'reviewerId': reviewer,
             'generation': facts['identity'][2], 'candidateSha': sha, 'requestId': facts['request'],
             'sessionId': outcome['sessionId'], 'terminalSeq': outcome['terminalSeq'],
             'journalSha256': outcome['journalSha256'], 'approved': True,
             'verifiedAt': int(time.time() * 1000)}
    temporary = receipt.with_name(receipt.name + '.' + uuid.uuid4().hex + '.tmp')
    with temporary.open('x', encoding='utf-8') as stream:
        json.dump(proof, stream)
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(temporary, receipt)
    settled = http(f'/issues/{issue}/recovery-actions/settle-review',
                   {'actionId': facts['action_id'], 'runId': run_id}, 'POST', agent=False)
    if (settled.get('candidateSha') != sha or settled.get('runId') != run_id
            or settled.get('reviewerId') != reviewer or not settled.get('decisionId')):
        raise RuntimeError('Recovered review settlement was not confirmed')
    approval = {'issue': issue, 'sha': sha, 'reviewer': reviewer, 'session': outcome['sessionId'],
                'runId': run_id, **outcome['check']}
    with work_item_permission.publication(root, issue) as permitted:
        if not permitted:
            return None
        save(root / f'review-{issue}.json', approval)
        event(root, 'review_approved', **approval)
    deliver(root, route, phase, issue)
    return approval


def recovered_review_preflight(root, route, issue, phase, assignment, task=None, inspect=True):
    """Report, without writing anything, whether the retained review can be settled now."""
    report = {'issue': issue, 'phase': phase, 'ready': False, 'reasons': [], 'inspected': False}
    try:
        receipt = _recovered_receipt()
    except RuntimeError as exc:
        report['reasons'].append(str(exc))
        return report
    if not still_current(root, task):
        report['reasons'].append('worker assignment is no longer current')
        return report
    try:
        facts = _recovered_review_facts(root, route, issue, phase, assignment, task, receipt, inspect=inspect)
    except (RuntimeError, PermissionError, OSError, subprocess.CalledProcessError) as exc:
        report['reasons'].append(str(exc))
        return report
    report.update({'ready': True, 'reviewer': facts['reviewer'], 'runId': facts['run_id'],
                   'request': facts['request'], 'sha': facts['sha'], 'actionId': facts['action_id']})
    if facts['outcome'] is not None:
        report.update({'inspected': True, 'session': facts['outcome']['sessionId'],
                       'terminalSeq': facts['outcome']['terminalSeq'],
                       'journalSha256': facts['outcome']['journalSha256']})
    return report


def deliver(root, route, phase, issue):
    info = wait_for(lambda: (i := http(f'/issues/{issue}'))['status'] == 'done' and i, issue, seconds=330)
    candidate = load_optional(root / f'candidate-{issue}.json')
    approval = load_optional(root / f'review-{issue}.json')
    comments = http(f'/issues/{issue}/comments')
    if (not candidate or not approval or approval['sha'] != candidate['sha']
            or approval['reviewer'] != route['actors'][candidate.get('reviewer', 'reviewer')]
            or approval['reviewer'] == candidate['owner']
            or not any(c.get('authorAgentId') == approval['reviewer']
                       and f'passed for {candidate["sha"]}' in c['body'] for c in comments)):
        raise RuntimeError('Independent SHA-bound approval missing')
    repository = root / 'repository'
    sha, base, tag = candidate['sha'], candidate['base'], generation_store.tag_for(root, TAGS[phase])
    target = git(repository, 'rev-parse', 'main')
    if target not in (base, sha) or git(repository, 'status', '--porcelain'):
        raise RuntimeError('Target moved or contains local changes')
    with TemporaryDirectory(dir=root) as directory:
        snapshot = Path(directory)
        snapshot_source(repository, sha, snapshot)
        checks = independent_check(snapshot, phase)
    if git(repository, 'rev-parse', 'main') != target or git(repository, 'status', '--porcelain'):
        raise RuntimeError('Target moved during candidate verification')
    if git(repository, 'tag', '-l', tag):
        if git(repository, 'rev-parse', tag) != sha:
            raise RuntimeError('Existing release tag points to a different candidate')
    elif target == base:
        git(repository, 'merge', '--ff-only', sha)
    if git(repository, 'rev-parse', 'main') != sha:
        raise RuntimeError('Candidate was not integrated')
    if not git(repository, 'tag', '-l', tag):
        git(repository, 'tag', tag, sha)
    release = {**candidate, 'tag': tag, 'project': route['project'], 'checks': checks['checks']}
    save(root / f'release-{phase}.json', release)
    dependencies = info.get('blockedBy') or []
    if dependencies:
        save(root / f'dependencies-{issue}.json', dependencies)
    closed = http(f'/issues/{issue}', {'status': 'done', 'assigneeAgentId': None, 'blockedByIssueIds': []}, 'PATCH')
    if closed['status'] != 'done' or closed['assigneeAgentId'] is not None:
        raise RuntimeError('Failed to seal completed issue')
    event(root, 'released', **release)


def advance(key, phase):
    root = project_root(key)
    route = role_profiles.read_route(root)
    if route is None:
        raise RuntimeError('Unknown project key')
    with (root / 'operator.lock').open('a') as lock:
        flock(lock, LOCK_EX)
        released = load_optional(root / f'release-{phase}.json')
        if released:
            issue = http(f"/issues/{released['issue']}")
            if issue['status'] == 'done' and issue['assigneeAgentId'] is None:
                print(json.dumps({'alreadyReleased': released}), flush=True)
                return
        if HANDOFF[phase] and not load_optional(root / f'release-{HANDOFF[phase]}.json'):
            raise RuntimeError('Previous user request has not been delivered')
        if not released:
            if HANDOFF[phase]:
                outcome = turn(root, 'sonetto', f'intake-{phase}', root,
                               f'User follow-up for existing project {route["project"]}: {focus.REQUESTS[phase]}\n'
                               'Keep this project and its gura owner. Call project_submit with literal owner gura '
                               'and a short brief of the new user request.',
                               phase, fields=('owner', 'brief'))
                if outcome['decision']['owner'] != 'gura' or not outcome['resumed']:
                    raise RuntimeError('Sonetto did not route the follow-up from its original session')
            dispatch(root, route, 'plan', phase, 'gura')
        replacement = load_optional(root / f'review-retry-{phase}.json')
        issue = released['issue'] if released else replacement['issue'] if replacement else wait_issue(root, route, phase, 'implement')['id']
        deliver(root, role_profiles.read_route(root), phase, issue)


def retry_review(key, phase):
    """Create a new independent review for the exact draft after a read-only start failure."""
    root = project_root(key)
    route = role_profiles.read_route(root)
    original = wait_issue(root, route, phase, 'implement')['id']
    with (root / f'issue-{original}.lock').open('a') as lock:
        flock(lock, LOCK_EX)
        source = http(f'/issues/{original}')
        candidate = load_optional(root / f'candidate-{original}.json')
        reviewer = candidate.get('reviewer', 'reviewer') if candidate else 'reviewer'
        stage = source.get('executionState') or {}
        if (source['status'] not in ('blocked', 'in_review') or stage.get('status') != 'pending'
                or stage.get('lastDecisionId') or source.get('executionRunId') or source.get('checkoutRunId')
                or source['assigneeAgentId'] != route['actors'][reviewer]
                or not candidate or load_optional(root / f'review-{original}.json')
                or git(root / 'repository', 'rev-parse', 'main') != candidate['base']):
            raise RuntimeError('The original review is not a stopped, undecided review of the preserved draft')
        raw_files = sorted((root / 'actors' / reviewer).glob(f'{original}-*.raw'))
        if not raw_files or any('was recorded in ' not in raw.read_text()
                                or '"type":"tool_call"' in raw.read_text() for raw in raw_files):
            raise RuntimeError('This recovery is limited to the known pre-tool reviewer cwd mismatch')
        body = {'title': f'Focus Summary / {phase} / review retry',
                'description': json.dumps({'phase': phase, 'kind': 'implement', 'reviewRetryOf': original}),
                'projectId': route['project'], 'parentId': original, 'status': 'backlog',
                'idempotencyKey': f'{root.name}:{phase}:review-retry'}
        replacement = http(f"/companies/{route['company']}/issues", body)
        issue = replacement['id']
        bound = {**candidate, 'issue': issue, 'reviewRetryOf': original}
        save(root / f'candidate-{issue}.json', bound)
        save(root / f'review-retry-{phase}.json', {'original': original, 'issue': issue, 'sha': candidate['sha']})
        if replacement['status'] == 'backlog':
            start_review(root, route, issue, bound)
        event(root, 'operator_dispatched_replacement_review', issue=issue, original=original, sha=candidate['sha'])


def prepare_repository(root):
    repository = root / 'repository'
    repository.mkdir(exist_ok=True)
    if not (repository / '.git').exists() or subprocess.run(
        ['git', '-C', str(repository), 'show-ref', '--verify', '--quiet', 'refs/heads/main'], check=False,
    ).returncode:
        git(repository, 'init', '-b', 'main')
        git(repository, 'config', 'user.name', 'Sonetto Project Lab')
        git(repository, 'config', 'user.email', 'lab@localhost')
        (repository / 'README.md').write_text('# Focus Summary\n\n' + focus.REQUESTS['initial'] + '\n', encoding='utf-8')
        git(repository, 'add', '--', 'README.md')
        git(repository, 'commit', '-m', 'Specify the Focus Summary CLI')
    return git(repository, 'rev-parse', 'main')


def launch(*, prepare_only=False):
    key = str(uuid.uuid4())
    root = project_root(key)
    root.mkdir(parents=True)
    print(f'PROJECT_KEY={key}', flush=True)
    base = prepare_repository(root)
    outcome = turn(root, 'sonetto', 'intake', root,
                   f'User request: {focus.REQUESTS["initial"]}\n'
                   'This is authorized standalone software development. Choose gura as project lead if appropriate. '
                   'Call project_submit with literal owner gura and a short restatement in brief.',
                   'initial', fields=('owner', 'brief'))
    if outcome['decision']['owner'] != 'gura':
        raise RuntimeError('Sonetto did not route to the authorized team')
    company = http('/companies', {'name': f'Focus Summary {key[:8]}'})['id']
    project = http(f'/companies/{company}/projects', {'name': 'Focus Summary'})['id']
    gura = team.create_agent(company, key, 'gura', live=True)
    actors = {'gura': gura}
    for role in ('helper', 'developer', 'reviewer'):
        actors[role] = team.create_agent(company, key, role, gura, live=True)
    route = {'company': company, 'project': project, 'actors': actors, 'base': base}
    save(root / 'route.json', route)
    event(root, 'sonetto_project_routed', **route)
    if not prepare_only:
        advance(key, 'initial')


def archive_session(key):
    root = project_root(key)
    with (root / 'operator.lock').open('a') as lock:
        flock(lock, LOCK_EX)
        last = load_optional(root / 'release-day.json')
        if last is None or load_optional(root / 'plan-topic.json'):
            raise RuntimeError('Session archive is only allowed between day and topic deliveries')
        identity = root / 'actors' / last['sessionRole']
        with (identity / 'lock').open('a') as session_lock:
            flock(session_lock, LOCK_EX)
            directories = {path.parent for path in live_harness.session_files(root, last['sessionRole'], last['session'])}
            if len(directories) != 1:
                raise RuntimeError('Expected exactly one live session directory to archive')
            directory = directories.pop()
            destination = root / 'session-archives' / last['session']
            destination.parent.mkdir(exist_ok=True)
            if destination.exists():
                raise RuntimeError('The original archive already exists')
            directory.rename(destination)
            event(root, 'session_archived', session=last['session'], original=str(directory.relative_to(root)),
                  archived=str(destination.relative_to(root)))


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('action', choices=('launch', 'prepare', 'advance', 'archive-session', 'retry-review', 'process'))
    parser.add_argument('key', nargs='?')
    parser.add_argument('detail', nargs='?')
    args = parser.parse_args()
    ports = {'project-real': 33120, 'project-rework': 33121, 'project-roles': 33122, 'project-product': 33124, 'gura-v12': 33132}
    if team.BASE != f'http://127.0.0.1:{ports.get(team.GROUP)}/api':
        parser.error('Use a reserved live project lab group and its assigned port.')
    if args.action in ('launch', 'prepare'):
        launch(prepare_only=args.action == 'prepare')
    elif args.action == 'advance':
        advance(args.key, args.detail)
    elif args.action == 'archive-session':
        archive_session(args.key)
    elif args.action == 'retry-review':
        retry_review(args.key, args.detail)
    else:
        process(args.key, args.detail)
