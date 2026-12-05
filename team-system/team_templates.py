"""Global team templates and immutable definitions used to initialize new projects."""
from copy import deepcopy
from fcntl import LOCK_EX, flock
import hashlib
import json
import re
import uuid

import role_profiles
import team


def template_role(group, key, name, purpose, instructions, tools):
    return {'key': key, 'code': f'{group}-{key}', 'name': name, 'purpose': purpose,
            'instructions': instructions, 'toolTemplate': tools, 'modelStrategy': 'inherit',
            'model': None, 'reasoningLevel': None}


def template(key, name, description, roles):
    value = {'id': key, 'name': name, 'description': description, 'builtin': True, 'roles': roles}
    return {**value, 'version': hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()}


CATALOG = {item['id']: item for item in (
    template('dev', '开发小组', '实现、审查与交付', [
        template_role('dev', 'helper', '开发顾问', '为实现提供边界分析和方案建议',
                      '核对需求、边界和约束，向实现者交付具体建议及可验证的检查项。', 'readonly'),
        template_role('dev', 'developer', '实现员工', '实现并验证项目改动',
                      '按获派工作项实现，运行验证并回报确切改动和证据。', 'implement'),
        template_role('dev', 'reviewer', '审查员', '独立检查候选 SHA',
                      '按提交 SHA 独立核对需求、变更与验证结果，在问题解决前不批准。', 'review'),
    ]),
    template('video', '剪视频小组', '策划、剪辑与审查', [
        template_role('video', 'planner', '视频策划', '整理素材、受众与叙事要求',
                      '核对素材和交付要求，按受众、叙事和时长列出剪辑提纲与验收条件。', 'readonly'),
        template_role('video', 'editor', '剪辑员工', '按工作项组织素材并制作剪辑候选',
                      '根据已获授权的素材和工作项制作候选，记录源文件、交付版本和核对步骤。', 'implement'),
        template_role('video', 'reviewer', '视频审查员', '独立检查候选版本与交付规格',
                      '独立核对候选内容、素材归属及交付规格，记录依据和可复核问题。', 'review'),
    ]),
)}
MODES = {'readonly': 'advise', 'implement': 'implement', 'review': 'review'}
BIND_LIMIT = 4 * 1024 * 1024


class TemplateError(Exception):
    def __init__(self, reason, status=409):
        self.reason = reason
        self.status = status


def read_state(root):
    return team.load_optional(root / 'product-team-templates.json') or {
        'templates': deepcopy(CATALOG), 'receipts': {},
    }


def invalid():
    return TemplateError('invalid_role_settings', 400)


def text(value, limit, *, empty=False):
    if (not isinstance(value, str) or '\x00' in value or len(value) > limit or
            (not empty and not value.strip())):
        raise invalid()
    try:
        value.encode('utf-8')
    except UnicodeError as error:
        raise invalid() from error
    return value


def exact(data, expected):
    if set(data) != set(expected.split()):
        raise invalid()


def preset(value):
    if value not in (None, 'standard', 'minimal'):
        raise invalid()
    return value


def policy(data, catalog=None):
    model, level, strategy = (data[key] for key in ('model', 'reasoningLevel', 'modelStrategy'))
    if strategy in ('inherit', 'gura'):
        if model is not None or level is not None:
            raise invalid()
    elif (strategy != 'fixed' or not isinstance(model, str) or
            not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}', model) or
            (level is not None and not isinstance(level, str))):
        raise invalid()
    elif catalog is not None:
        try:
            role_profiles.eligible_models(data, catalog())
        except ValueError as error:
            raise TemplateError('role_model_unavailable', 400) from error
    return {'modelStrategy': strategy, 'model': model, 'reasoningLevel': level}


def role_code(value):
    if (not isinstance(value, str) or not re.fullmatch(r'[a-z][a-z0-9-]{1,30}', value) or
            value in (*team.VALID_ROLES, 'sonetto', 'helper-repair', 'none')):
        raise invalid()
    return value


def checked_tools(value):
    if not isinstance(value, str) or value not in MODES:
        raise invalid()
    return value


def target(saved, template_id):
    if template_id not in saved['templates']:
        raise TemplateError('team_template_not_found', 404)
    return saved['templates'][template_id]


def is_preset(template_id, code):
    return any(role['code'] == code for role in CATALOG.get(template_id, {}).get('roles', []))


def role_view(template_id, role):
    return {**role, 'preset': is_preset(template_id, role['code'])}


def template_view(value):
    return {**value, 'roles': [role_view(value['id'], role) for role in value['roles']]}


def operation(root, method, parts, data, catalog):
    if method == 'GET':
        saved = read_state(root)
        if not parts:
            return 200, {'templates': [template_view(value) for value in saved['templates'].values()]}
        if len(parts) == 1:
            return 200, template_view(target(saved, parts[0]))
    creating = method == 'POST' and (not parts or len(parts) == 2 and parts[1] == 'roles')
    setting_default = method == 'PUT' and len(parts) == 1
    updating = method == 'PUT' and len(parts) == 3 and parts[1] == 'roles'
    deleting = method == 'DELETE' and (len(parts) == 1 or len(parts) == 3 and parts[1] == 'roles')
    if not (creating or updating or deleting or setting_default):
        raise TemplateError('not_found', 404)

    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    with (root / 'product-team-templates.lock').open('a') as lock:
        flock(lock, LOCK_EX)
        saved = read_state(root)
        if deleting:
            current = target(saved, parts[0])
            template_id = parts[0]
            result = {'deleted': True, 'templateId': template_id}
            if len(parts) == 1:
                if current['builtin']:
                    raise TemplateError('builtin_protected')
                del saved['templates'][template_id]
            else:
                code = parts[2]
                if is_preset(template_id, code):
                    raise TemplateError('builtin_protected')
                retained = [role for role in current['roles'] if role['code'] != code]
                if len(retained) == len(current['roles']):
                    raise TemplateError('team_role_not_found', 404)
                current['roles'] = retained
                current['version'] = str(uuid.uuid4())
                result['code'] = code
            status = 200
        elif creating:
            exact(data, 'requestId code name purpose instruction toolTemplate model' if parts else
                  'requestId name description' + (' defaultPreset' if 'defaultPreset' in data else ''))
            request_id = data['requestId']
            if not isinstance(request_id, str) or not re.fullmatch(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}', request_id):
                raise invalid()
            request = {'path': parts, 'body': data}
            prior = saved['receipts'].get(request_id)
            if prior:
                if prior['request'] != request:
                    raise TemplateError('team_request_id_conflict')
                return 201, role_view(parts[0], prior['result']) if parts else template_view(prior['result'])
            if not parts:
                result = {'id': str(uuid.uuid4()), 'name': text(data['name'], 80).strip(),
                          'description': text(data['description'], 300, empty=True), 'builtin': False,
                          'version': str(uuid.uuid4()), 'roles': []}
                default = preset(data.get('defaultPreset'))
                if default is not None:
                    result['defaultPreset'] = default
                saved['templates'][result['id']] = result
            else:
                current = target(saved, parts[0])
                code = role_code(data['code'])
                if any(role['code'] == code for role in current['roles']):
                    raise TemplateError('role_code_conflict')
                model = data['model']
                requested = {'modelStrategy': 'inherit' if model == 'gateway-default' else 'fixed',
                             'model': None if model == 'gateway-default' else model, 'reasoningLevel': None}
                result = {'key': code, 'code': code, 'name': text(data['name'], 80).strip(),
                          'purpose': text(data['purpose'], 300).strip(),
                          'instructions': text(data['instruction'], 4000),
                          'toolTemplate': checked_tools(data['toolTemplate']), **policy(requested, catalog)}
                current['roles'].append(result)
                current['version'] = str(uuid.uuid4())
            saved['receipts'][request_id] = {'request': request, 'result': deepcopy(result)}
            status = 201
        elif setting_default:
            exact(data, 'expectedVersion defaultPreset')
            current = target(saved, parts[0])
            if current['version'] != text(data['expectedVersion'], 128):
                raise TemplateError('team_template_version_conflict')
            default = preset(data['defaultPreset'])
            if current.get('defaultPreset') == default:
                return 200, template_view(current)
            if default is None:
                current.pop('defaultPreset', None)
            else:
                current['defaultPreset'] = default
            current['version'] = str(uuid.uuid4())
            result, status = current, 200
        else:
            exact(data, 'expectedVersion instructions modelStrategy model reasoningLevel')
            current = target(saved, parts[0])
            expected = text(data['expectedVersion'], 128)
            if current['version'] != expected:
                raise TemplateError('team_template_version_conflict')
            role = next((entry for entry in current['roles'] if entry['code'] == parts[2]), None)
            if role is None:
                raise TemplateError('team_role_not_found', 404)
            role.update(instructions=text(data['instructions'], 4000, empty=True), **policy(data, catalog))
            current['version'] = str(uuid.uuid4())
            result, status = current, 200
        if parts and not deleting and len(json.dumps(current['roles'], ensure_ascii=False).encode('utf-8')) > BIND_LIMIT - 4096:
            raise invalid()
        team.save(root / 'product-team-templates.json', saved)
        if not deleting:
            result = role_view(parts[0], result) if creating and parts else template_view(result)
        return status, result


def snapshot(data):
    """Validate the frozen role definitions supplied by the trusted project creator."""
    if not isinstance(data, list):
        raise invalid()
    seen = set()
    roles = []
    for item in data:
        if not isinstance(item, dict):
            raise invalid()
        if 'preset' in item:
            if not isinstance(item['preset'], bool):
                raise invalid()
            item = {key: value for key, value in item.items() if key != 'preset'}
        exact(item, 'key code name purpose instructions toolTemplate modelStrategy model reasoningLevel')
        code = role_code(item['code'])
        if code in seen:
            raise TemplateError('role_code_conflict')
        seen.add(code)
        text(item['key'], 31)
        text(item['name'], 80)
        text(item['purpose'], 300)
        text(item['instructions'], 4000, empty=True)
        checked_tools(item['toolTemplate'])
        policy(item)
        roles.append(item)
    return roles


def materialize(root, roles):
    path = root / 'role-settings.json'
    edits = team.load_optional(path) or {}
    for item in roles:
        role_profiles.create(root, {'slug': item['code'], 'name': item['name'], 'description': item['purpose'],
            'instructions': item['instructions'], 'mode': MODES[item['toolTemplate']], 'model': item['model'] or ''},
            from_template=True)
        edits.setdefault(item['code'], {**policy(item), 'model': item['model'] or '',
                         'instructions': item['instructions'], 'version': str(uuid.uuid4())})
    team.save(path, edits)
