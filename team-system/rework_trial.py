"""Real-gateway regression for one Paperclip review return with a seeded CSV defect."""
import argparse
import json
from pathlib import Path
import re
import subprocess

import focus_check as focus
import live_project as project
import team


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def launch():
    create_agent = team.create_agent

    def provision(company, key, role, manager=None, *, live=False):
        agent = create_agent(company, key, role, manager, live=live)
        if role == 'developer':
            path = f'/agents/{agent}'
            config = team.http(path)['adapterConfig']
            config['args'] = [str(Path(__file__).resolve()), 'process', key]
            team.http(path, {'adapterConfig': config}, 'PATCH')
        return agent

    team.create_agent = provision
    project.launch()


def inject_bom_failure(root, issue, cwd, result):
    marker = root / 'rework-probe.json'
    if marker.exists():
        return
    project.independent_check(cwd, 'initial')
    source = cwd / focus.SOURCE
    original = source.read_text(encoding='utf-8')
    broken, edits = re.subn(r'''(["'])utf-8-sig\1''', r'\1utf-8\1', original, flags=re.IGNORECASE)
    require(edits, 'Cannot seed the decoder defect in this generated source')
    source.write_text(broken, encoding='utf-8')
    try:
        project.independent_check(cwd, 'initial')
    except RuntimeError as error:
        if not str(error).startswith('aggregation and BOM failed'):
            raise
        team.save(marker, {'issue': issue, 'case': 'aggregation and BOM', 'session': result['sessionId']})
        team.event(root, 'rework_probe_injected', issue=issue, case='aggregation and BOM')
    else:
        raise RuntimeError('The seeded decoder change did not reproduce the expected failure')


def process(key):
    normal_turn = project.turn

    def trial_turn(root, role, issue, cwd, prompt, phase, **options):
        result = normal_turn(root, role, issue, cwd, prompt, phase, **options)
        if role == 'developer' and phase == 'initial' and not options.get('retry_key'):
            inject_bom_failure(root, issue, cwd, result)
        return result

    project.turn = trial_turn
    project.process(key, 'developer')


def verify(key):
    root = team.project_root(key)
    route = team.load_optional(root / 'route.json')
    repo = root / 'repository'
    probe = team.load_optional(root / 'rework-probe.json')
    release = team.load_optional(root / 'release-initial.json')
    issue = probe['issue']
    approval = team.load_optional(root / f'review-{issue}.json')
    events = [json.loads(line) for line in (root / 'events.jsonl').read_text().splitlines()]
    returns = list(root.glob(f'returned-{issue}-*.json'))
    require(len(returns) == 1, 'Expected exactly one native review return')
    returned = team.load_optional(returns[0])
    turns = [e for e in events if e['event'] == 'harness_receipt']
    developer = [e for e in turns if e['actor'] == 'developer' and e['issue'] == issue]
    reviewer = [e for e in turns if e['actor'] == 'reviewer' and e['issue'] == issue]
    require(len(developer) == len(reviewer) == 2 and developer[1]['sessionId'] == probe['session']
            and developer[1]['resumed'], 'Original developer session did not perform the repair')
    require([e['decision']['decision'] for e in reviewer] == ['rejected', 'approved'],
            'Expected Reviewer to reject the injected defect and approve the repair')
    require(returned['status'] == 'in_progress' and returned['assignee'] == release['owner']
            == route['actors']['developer'], 'Paperclip did not hand the task back to its original owner')
    require(returned['sha'] != release['sha'] and returned['target'] == release['base']
            and approval['sha'] == release['sha'] and approval['reviewer'] == returned['reviewer']
            == route['actors']['reviewer'] and release['issue'] == issue
            and release['returnDecision'] == returned['decision']
            and team.git(repo, 'rev-parse', 'main') == team.git(repo, 'rev-parse', release['tag']) == release['sha']
            and team.git(repo, 'rev-parse', release['sha'] + '^') == returned['sha'],
            'Release did not preserve or supersede the exact rejected candidate')
    for actor, task in (('gura', 'plan'), ('helper', 'advise'), ('developer', 'implement')):
        require(any(e['event'] == 'issue_dispatched' and e['kind'] == task and e['role'] == actor
                    for e in events), f'No observable assignment for {actor}')
    require(all(t['source'] == 'real-gateway' for t in turns), 'A fixture model was used')
    item = team.http(f'/issues/{issue}')
    require(item['status'] == 'done' and item['assigneeAgentId'] is None, 'Release issue is not sealed')
    return {'projectKey': key, 'route': route, 'issue': issue, 'probe': probe,
            'returned': returned, 'approval': approval, 'release': release, 'turns': turns}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('action', choices=('launch', 'process', 'verify'))
    parser.add_argument('key', nargs='?')
    args = parser.parse_args()
    if team.GROUP != 'project-rework' or team.BASE != 'http://127.0.0.1:33121/api':
        parser.error('Use the reserved project-rework group with TEAM_PORT=33121.')
    if args.action == 'launch':
        launch()
    elif args.action == 'process':
        process(args.key)
    else:
        print(json.dumps(verify(args.key), ensure_ascii=False, indent=2))
