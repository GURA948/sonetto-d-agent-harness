"""Role instructions and bounded skill inventory for the opt-in Gura Team."""
import hashlib
import json
from pathlib import Path

DIRECTORY = Path(__file__).resolve().with_name('gura-team')
ROLES = {'gura': 'lead', 'helper': 'analyst', 'developer': 'developer',
         'reviewer': 'qa', 'integrator': 'integrator'}
SKILLS = {
    'product-discovery': 'Find and classify unresolved product decisions.',
    'root-cause-debugging': 'Isolate the root cause of a concrete failure.',
    'verify-evidence': 'Bind acceptance claims to sufficient evidence.',
}


def load(role):
    """Resolve only checked-in role and skill IDs. Runtime paths never come from a model."""
    if role not in ROLES.values():
        raise ValueError('unknown_gura_role')
    policy = json.loads((DIRECTORY / 'profiles.json').read_text())[role]
    instructions = '\n\n'.join([
        (DIRECTORY / 'common.md').read_text().strip(),
        (DIRECTORY / 'roles' / f'{role}.md').read_text().strip(),
    ])
    skills = {skill: {'description': SKILLS[skill],
                      'body': (DIRECTORY / 'skills' / f'{skill}.md').read_text().strip()}
              for skill in policy['skills']}
    version = hashlib.sha256(json.dumps([policy, instructions, skills], sort_keys=True).encode()).hexdigest()
    return {'name': role, 'model': policy['model'], 'instructions': instructions,
            'skills': skills, 'version': version}


def freeze_defaults(state):
    """Capture the opt-in lab's shipped assets once, with the work-item plan."""
    if state.name != 'gura-v12' or not (state / 'gura-team-v1.2').is_file():
        return {}
    flash = (state / 'flash-acceptance').is_file()
    result = {actor: load(role) for actor, role in ROLES.items()}
    if flash:
        for profile in result.values():
            profile['model'] = 'deepseek-v4.1-flash'
            profile['version'] += ':flash-acceptance'
    return result


def with_defaults(profile, defaults):
    if not defaults:
        return profile
    chosen = {key: defaults[key] for key in ('name', 'model', 'version')}
    chosen.update(profile or {})
    instructions = defaults['instructions']
    if (profile or {}).get('instructions'):
        instructions += '\n\n' + profile['instructions']
    chosen.update(instructions=instructions, defaultSkills=defaults['skills'],
                  defaultRoleVersion=defaults['version'])
    if defaults['version'].endswith(':flash-acceptance'):
        if chosen.get('effectiveModel') != defaults['model']:
            chosen.pop('effectiveReasoning', None)
        chosen['effectiveModel'] = defaults['model']
    return chosen
