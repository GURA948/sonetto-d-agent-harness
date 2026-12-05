"""Operator-owned role definitions for a single gura team."""
from fcntl import LOCK_EX, flock
import hashlib
import json
import re
import uuid

import live_harness
import team


BUILTIN = {'advise': 'helper', 'implement': 'developer', 'review': 'reviewer'}
DEFAULTS = {
    'helper': ('顾问', '分析边界情况并向实现者提供建议。', 'advise'),
    'developer': ('实现员工', '按工作项实现并验证改动。', 'implement'),
    'reviewer': ('审查员', '独立检查工作项的候选 SHA。', 'review'),
}
TEMPLATE_STATE = 'team-template.json'


def archived_codes(state):
    # Only reconstruct visibility for projects created on the superseded candidate.
    selected = state.get('selection', {}).get('templateId')
    return (set(state.get('stagedRoles', []))
            | {code for code, template in state.get('managed', {}).items() if template != selected})


def editable_profiles(root, route=None):
    base = {slug: {'name': name, 'description': purpose, 'mode': mode, 'instructions': '', 'model': '',
                   'agentId': (route or {}).get('actors', {}).get(slug), 'builtin': True}
            for slug, (name, purpose, mode) in DEFAULTS.items()}
    hidden = archived_codes(team.load_optional(root / TEMPLATE_STATE) or {})
    base.update({slug: {**profile, 'builtin': False}
                 for slug, profile in (route or {}).get('profiles', {}).items() if slug not in hidden})
    edits = team.load_optional(root / 'role-settings.json') or {}
    for slug, profile in base.items():
        profile['modelStrategy'] = 'fixed' if profile['model'] else 'inherit'
        profile['reasoningLevel'] = None
        definition = {key: value for key, value in profile.items() if key != 'agentId'}
        profile['version'] = hashlib.sha256(json.dumps(definition, sort_keys=True).encode()).hexdigest()
        profile['skills'] = []
        profile.update(edits.get(slug, {}))
    return base


def validate_skills(skills):
    if not isinstance(skills, list) or len(skills) > 32:
        raise ValueError('invalid_role_skills')
    names = set()
    for skill in skills:
        if (not isinstance(skill, dict) or set(skill) != {'name', 'description', 'version', 'scope', 'content'}
                or not all(isinstance(value, str) and value and '\x00' not in value for value in skill.values())
                or not re.fullmatch(r'[a-z0-9]+(?:-[a-z0-9]+)*', skill['name'])
                or len(skill['name']) > 64 or len(skill['description']) > 240 or len(skill['content']) > 10000
                or not re.fullmatch(r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}', skill['version'])
                or skill['scope'] not in ('project', 'gura') or skill['name'] in names):
            raise ValueError('invalid_role_skills')
        names.add(skill['name'])


def update(root, slug, expected, *, instructions, modelStrategy, model, reasoningLevel, skills=None):
    if team.KEY or team.AGENT or team.RUN:
        raise PermissionError('Only the project operator can edit roles')
    if (not isinstance(instructions, str) or '\x00' in instructions or len(instructions) > 4000 or
            modelStrategy not in ('inherit', 'fixed', 'gura') or
            (reasoningLevel is not None and not isinstance(reasoningLevel, str)) or
            (modelStrategy == 'fixed' and not isinstance(model, str)) or
            (modelStrategy != 'fixed' and model is not None)):
        raise ValueError('invalid_role_settings')
    if skills is not None:
        validate_skills(skills)
    with (root / 'roles.lock').open('a') as lock:
        flock(lock, LOCK_EX)
        current = editable_profiles(root, read_route(root)).get(slug)
        if current is None:
            raise KeyError(slug)
        value = {'instructions': instructions, 'modelStrategy': modelStrategy,
                 'model': model or '', 'reasoningLevel': reasoningLevel,
                 'skills': current['skills'] if skills is None else skills}
        if all(current[key] == val for key, val in value.items()):
            return current
        if expected != current['version']:
            raise ValueError('role_version_conflict')
        eligible_models(value, live_harness.model_catalog())
        path = root / 'role-settings.json'
        edits = team.load_optional(path) or {}
        edits[slug] = {**value, 'version': str(uuid.uuid4())}
        team.save(path, edits)
        return {**current, **edits[slug]}


def eligible_models(profile, catalog):
    strategy = profile['modelStrategy']
    wanted = profile['model'] if strategy == 'fixed' else catalog['defaultModel']
    level = profile['reasoningLevel']
    supported = [entry['id'] for entry in catalog['models']
                 if (strategy == 'gura' or entry['id'] == wanted) and (level is None or level in entry['reasoningLevels'])]
    if not supported:
        raise ValueError('role_model_unavailable')
    return supported


def freeze(profile, catalog, choice=None):
    allowed = eligible_models(profile, catalog)
    model = choice if profile['modelStrategy'] == 'gura' else allowed[0]
    if model not in allowed:
        raise RuntimeError('Gura selected a model outside the role policy')
    default_level = next(entry['defaultReasoningLevel'] for entry in catalog['models'] if entry['id'] == model)
    return {**profile, 'effectiveModel': model,
            'effectiveReasoning': profile['reasoningLevel'] if profile['reasoningLevel'] is not None else default_level}


def read_route(root):
    route = team.load_optional(root / 'route.json')
    if route is None:
        return None
    profiles = team.load_optional(root / 'roles.json') or {}
    profiles = {slug: profile for slug, profile in profiles.items() if profile.get('agentId')}
    return {**route, 'profiles': profiles,
            'actors': {**route['actors'], **{slug: profile['agentId'] for slug, profile in profiles.items()}}}


def create(root, values, *, from_template=False):
    if team.KEY or team.AGENT or team.RUN:
        raise PermissionError('Only the project operator can register roles')
    slug = values.get('slug', '').strip()
    if (not re.fullmatch(r'[a-z][a-z0-9-]{1,30}', slug)
            or slug in (*team.VALID_ROLES, 'sonetto', 'helper-repair', 'none')):
        raise ValueError('角色代号须为 2–31 个小写字母、数字或连字符，且不能与内置角色重复。')
    profile = {field: values.get(field, '').strip() for field in
               ('name', 'description', 'instructions', 'model', 'mode')}
    for field, label, limit in (('name', '角色名', 80), ('description', '使用场景', 300),
                                ('instructions', '角色指令', 4000)):
        minimum = 0 if from_template and field == 'instructions' else 1
        if not minimum <= len(profile[field]) <= limit or '\x00' in profile[field]:
            raise ValueError(f'{label}需要填写，最多 {limit} 个字符。')
    if profile['mode'] not in BUILTIN:
        raise ValueError('请选择当前项目支持的工具模板。')
    if not from_template and profile['model'] and profile['model'] not in live_harness.gateway_models()[1]:
        raise ValueError('请选择网关中已配置的模型。')
    path = root / 'roles.json'
    with (root / 'roles.lock').open('a') as lock:
        flock(lock, LOCK_EX)
        route = read_route(root)
        if route is None:
            raise ValueError('此项目尚未建立 gura 小组。')
        profiles = team.load_optional(path) or {}
        previous = profiles.get(slug)
        if previous:
            if any(previous.get(field) != value for field, value in profile.items()):
                raise ValueError('这个角色代号已登记，请使用另一个代号。')
            if previous.get('agentId'):
                return previous
        else:
            profiles[slug] = profile
            team.save(path, profiles)

        # The stable slug and pending definition allow re-reading a create
        # that committed in Paperclip before its response was received.
        agents_path = f"/companies/{route['company']}/agents"

        body = team.agent_spec(root.name, slug, route['actors']['gura'], live=True)
        body.update(title=profile['name'], capabilities=profile['description'],
                    permissions={'canCreateAgents': False, 'canCreateSkills': False})
        matches = [agent for agent in team.http(agents_path, agent=False) if agent['name'] == slug]
        if matches:
            agent = team.http(f"/agents/{team.checked_id(matches[0]['id'])}", agent=False)
            adapter = agent.get('adapterConfig') or {}
            if (len(matches) != 1 or agent['reportsTo'] != body['reportsTo']
                    or agent['adapterType'] != 'process' or agent['title'] != body['title']
                    or agent['capabilities'] != body['capabilities']
                    or any(agent.get('permissions', {}).get(field) is not value
                           for field, value in body['permissions'].items())
                    or any(adapter.get(field) != body['adapterConfig'][field]
                           for field in ('command', 'args', 'cwd', 'env'))):
                raise ValueError('Paperclip 已有同代号员工，当前配置无法安全接续。')
        else:
            agent = team.http(agents_path, body, agent=False)
        registered = {**profile, 'agentId': team.checked_id(agent['id'])}
        profiles[slug] = registered
        team.save(path, profiles)
        team.event(root, 'team_role_registered', role=slug, actor=registered['agentId'],
                   manager=route['actors']['gura'], mode=profile['mode'])
        return registered
