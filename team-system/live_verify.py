"""Validate and export the synthetic project receipts without raw session logs."""
import argparse
import hashlib
import json
import sqlite3
import subprocess

import focus_check as focus
import live_harness
from live_project import TAGS
from team import BASE, GROUP, git, http, load_optional, project_root, save, wait_for


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def restart(key):
    root = project_root(key)
    route = load_optional(root / 'route.json')
    first = load_optional(root / 'release-initial.json')
    require(first and not load_optional(root / 'plan-day.json'), 'Restart only after first delivery and before the first follow-up')
    path = f"/companies/{route['company']}"

    def snapshot():
        health = http('/health')
        issues = http(f'{path}/issues')
        sessions = {role: load_optional(root / 'actors' / role / 'session.json')['sessionId']
                    for role in ('gura', 'developer', 'reviewer')}
        require(all(live_harness.session_files(root, role, sid) for role, sid in sessions.items()),
                'An accepted employee session could not be read')
        project = http(f"/projects/{route['project']}")
        return {'processStartedAt': health['serverInfo']['processStartedAt'], 'project': project['id'],
                'sessions': sessions, 'sha': git(root / 'repository', 'rev-parse', 'main'),
                'issues': {i['id']: {'status': i['status'], 'agent': i['assigneeAgentId']} for i in issues}}

    before = snapshot()
    active = http(f'{path}/heartbeat-runs?limit=100')
    require(not any(r['status'] in ('queued', 'running') for r in active), 'Paperclip still has active job attempts')
    subprocess.run(['systemctl', '--user', 'restart', 'sonetto-project-management-real-20261125.service'],
                   check=True, timeout=40)
    def ready():
        try:
            current = snapshot()
        except (OSError, RuntimeError):
            return None
        return current if current['processStartedAt'] != before['processStartedAt'] else None

    after = wait_for(ready, 'Paperclip did not restart', seconds=60)
    for key in ('project', 'sessions', 'sha', 'issues'):
        require(before[key] == after[key], f'Restart changed {key}')
    save(root / 'restart-observation.json', {'before': before, 'after': after})
    print(json.dumps({'before': before, 'after': after}, ensure_ascii=False), flush=True)


def verify(key):
    root = project_root(key)
    route = load_optional(root / 'route.json')
    project = route['project']
    company_path = f"/companies/{route['company']}"
    issues = http(f'{company_path}/issues')
    replacements = [m for phase in TAGS if (m := load_optional(root / f'review-retry-{phase}.json'))]
    superseded = {m['original'] for m in replacements}
    require(len(issues) == 7 + len(superseded)
            and all(i['projectId'] == project and
                    (i['status'] in ('blocked', 'in_review') if i['id'] in superseded else i['status'] == 'done')
                    for i in issues),
            'Expected three planning issues, one helper issue and three sealed implementations')
    ledger = {i['id']: {'status': i['status'], 'title': i['title'], 'agent': i['assigneeAgentId']} for i in issues}
    runs = [{field: r.get(field) for field in
             ('id', 'issueId', 'agentId', 'status', 'errorCode', 'startedAt', 'finishedAt')}
            for r in http(f'{company_path}/heartbeat-runs?limit=100') if r.get('issueId') in ledger]
    repository = root / 'repository'
    events = [json.loads(line) for line in (root / 'events.jsonl').read_text().splitlines()]
    history = [event for event in events if event['event'] == 'harness_receipt']
    nonaccepting = [t for t in history if t['actor'] == 'reviewer' and t['decision']['decision'] != 'approved']
    turns = [t for t in history if t not in nonaccepting]
    claims = [event for event in events if event['event'] == 'issue_claimed']
    require(all(t['source'] == 'real-gateway' for t in turns) and len(turns) == 13, 'Real role receipts incomplete')
    intake = [t for t in turns if t['actor'] == 'sonetto']
    require(len(intake) == 3 and len({t['sessionId'] for t in intake}) == 1
            and all(t['resumed'] for t in intake[1:]), 'Sonetto intake session was not preserved')
    plans = [t for t in turns if t['actor'] == 'gura']
    require(len(plans) == 3 and len({p['sessionId'] for p in plans}) == 1
            and all(p['resumed'] for p in plans[1:]), 'Gura session was not preserved')
    releases = {}
    for phase, tag in TAGS.items():
        release = load_optional(root / f'release-{phase}.json')
        issue = release['issue']
        review = load_optional(root / f'review-{issue}.json')
        require(ledger[issue]['agent'] is None and git(repository, 'rev-parse', tag) == release['sha'],
                f'Release issue or tag mismatch for {phase}')
        require(review['sha'] == release['sha'] and review['reviewer'] == route['actors']['reviewer']
                and review['reviewer'] != release['owner'] and review['checks'] == release['checks'],
                f'Independent review mismatch for {phase}')
        require(git(repository, 'rev-parse', f'{tag}^') == release['base'], f'Incorrect base for {phase}')
        require(git(repository, 'diff', '--name-only', release['base'], release['sha']) == focus.SOURCE,
                f'Out-of-scope candidate file for {phase}')
        if release.get('reviewRetryOf'):
            original = release['reviewRetryOf']
            require(original in superseded and load_optional(root / f'candidate-{original}.json')['sha'] == release['sha'],
                    f'Replacement review changed the original candidate for {phase}')
        releases[phase] = {'delivery': release, 'review': review}
    first, day, topic = (v['delivery'] for v in releases.values())
    require(first['session'] == day['session'] and first['owner'] == day['owner']
            and day['base'] == first['sha'], 'Original developer/handoff base did not survive')
    require(topic['session'] != day['session'] and topic['owner'] == route['actors']['helper']
            and topic['base'] == day['sha'], 'Unavailable-session successor or base mismatch')
    require(git(repository, 'rev-parse', 'main') == topic['sha'], 'Final target is not the reviewed candidate')
    require(not live_harness.session_files(root, day['sessionRole'], day['session']), 'Original session still active')
    archived = sorted((root / 'session-archives' / day['session']).glob('session.v4.jsonl*'))
    require(bool(archived), 'Original session evidence missing')
    archive = [{'name': p.name, 'sha256': hashlib.sha256(p.read_bytes()).hexdigest()} for p in archived if p.is_file()]
    with sqlite3.connect(root / 'messages.sqlite') as db:
        messages = db.execute('SELECT id,sender,recipient,reply_to,issue FROM messages ORDER BY rowid').fetchall()
    require(any(m[1:3] == ('developer', 'helper') and any(p[0] == m[3] and p[1:3] == ('helper', 'developer')
                for p in messages) for m in messages), 'Real peer reply is missing')
    for message, _, _, _, issue in messages:
        require(any(message in c['body'] for c in http(f'/issues/{issue}/comments')), 'Peer message not mirrored')
    restart = load_optional(root / 'restart-observation.json')
    require(restart and restart['before']['processStartedAt'] != restart['after']['processStartedAt']
            and restart['before']['issues'] == restart['after']['issues'], 'Restart ledger verification missing')
    recovery = [e for e in events if e['event'].startswith('operator_') or e['event'] in ('session_handover', 'session_archived')]
    return {'projectKey': key, 'route': route, 'issues': ledger, 'turns': turns, 'claims': claims,
            'paperclipRuns': runs, 'nonAcceptingTurns': nonaccepting, 'recovery': recovery, 'reviewReplacements': replacements,
            'releases': releases, 'restart': restart, 'peerMessages': messages,
            'archivedSession': archive, 'finalTree': git(repository, 'rev-parse', 'main^{tree}'),
            'finalSourceBlob': git(repository, 'rev-parse', f'main:{focus.SOURCE}')}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('key')
    parser.add_argument('--restart', action='store_true')
    args = parser.parse_args()
    if GROUP != 'project-real' or BASE != 'http://127.0.0.1:33120/api':
        parser.error('Use the reserved project-real group with TEAM_PORT=33120.')
    if args.restart:
        restart(args.key)
    else:
        print(json.dumps(verify(args.key), indent=2, ensure_ascii=False))
