"""Read back independent runtime, Git, and control plane evidence."""
import json
import sqlite3
import sys

import team

root = team.project_root(sys.argv[1])
route = team.load_optional(root / 'route.json')
db_company = route['company']
rows = [item for item in team.http(f'/companies/{db_company}/issues') if item['projectId'] == route['project']]
assert len(rows) == 6 and all(i['status'] == 'done' for i in rows)
releases = [team.load_optional(root / (tag + '.json')) for tag in ('v1.0.0', 'v1.0.1')]
assert releases[1]['owner'] == route['owners']['api/portal.py']
handover = team.load_optional(root / 'handover.json')
if handover:
    assert releases[0]['owner'] == handover['original'] and releases[1]['owner'] == handover['successor']
    assert releases[0]['developerSession'] == handover['originalSession'] != releases[1]['developerSession']
else:
    assert releases[0]['owner'] == releases[1]['owner']
    assert releases[0]['developerSession'] == releases[1]['developerSession']
for release in releases:
    assert team.git(root / 'repository', 'rev-parse', release['tag']) == release['sha']
    comments = team.http('/issues/' + release['issue'] + '/comments')
    assert any(c.get('authorAgentId') == route['actors']['reviewer'] and release['sha'] in c['body'] for c in comments)
    assert any(f"Delivered {release['tag']}" in c['body'] for c in comments)
assert team.git(root / 'repository', 'rev-parse', 'main') == releases[1]['sha']
assert releases[0]['sha'] != releases[1]['sha']
with sqlite3.connect(root / 'messages.sqlite') as db:
    messages = db.execute('SELECT id, sender, recipient, body, reply_to, issue FROM messages ORDER BY rowid').fetchall()
assert any(m[0] == 'developer:search-reply' and m[4] == 'helper:search-advice' for m in messages)
for message in messages:
    comments = team.http('/issues/' + message[5] + '/comments')
    assert any(c.get('authorAgentId') == route['actors'][message[1]] and f'Peer message {message[0]} ' in c['body'] for c in comments)
events = [json.loads(line) for line in (root / 'events.jsonl').read_text().splitlines()]
assert any(e['event'] == 'post_delivery_bug_reproduced' for e in events)
assert any(e['event'] == 'harness_receipt' and e['issue'] == releases[1]['issue'] and e['actor'] == ('helper-repair' if handover else 'developer')
           and e['resumed'] == (not handover) and 'pi_bash' in e['tools'] for e in events)
print(json.dumps({'project': route['project'], 'key': root.name, 'group': route['group'], 'issues':
                  [{k: i.get(k) for k in ('id', 'title', 'status', 'assigneeAgentId')} for i in rows],
                  'directMessages': messages, 'releases': releases, 'verified': True}, indent=2))
