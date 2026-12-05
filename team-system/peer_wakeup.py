"""Dispatch durable, explicitly authorized action messages to Paperclip."""
from fcntl import LOCK_EX, flock
import hashlib
import sqlite3
from urllib.error import URLError

import generation_store
import team
import work_item_permission


WAIT_ACTION = 'Resume on an authorized directed team message.'


def flush(root, route, plan):
    db = root / 'messages.sqlite'
    if not db.is_file():
        return
    with sqlite3.connect(db, timeout=3) as con:
        if not con.execute("SELECT 1 FROM sqlite_master WHERE name='peer_wakes' AND type='table'").fetchone():
            return
        rows = con.execute("""SELECT w.id, w.target, m.issue FROM peer_wakes w
                              JOIN messages m ON m.id=w.id WHERE w.state='pending' LIMIT 24""").fetchall()
        for key, target, origin in rows:
            try:
                state = dispatch(root, route, plan, key, target, origin)
            except (RuntimeError, URLError, OSError, ValueError):
                continue
            if state:
                con.execute('UPDATE peer_wakes SET state=? WHERE id=?', (state, key))
                con.commit()


def park(root, issue, agent):
    """Leave the current authenticated work item waiting for an action message."""
    issue, agent = team.checked_id(issue), team.checked_id(agent)
    if not team.KEY or team.AGENT != agent:
        raise PermissionError('Only the active worker can park its work item')
    with work_item_permission.publication(root, issue) as permitted:
        if not permitted:
            return
        current = team.http(f'/issues/{issue}')
        if current['assigneeAgentId'] != agent or current['status'] != 'in_progress':
            raise RuntimeError('Work item is not actively assigned')
        team.save(root / f'peer-wait-{issue}.json', {'agentId': agent})
        team.http(f'/issues/{issue}', {'status':'blocked', 'comment':'Waiting for a directed team message.',
                  'unblockDescriptor':{'owner':{'agentId':agent},
                                       'action':WAIT_ACTION}}, 'PATCH')


def dispatch(root, route, plan, key, target, origin):
    target, origin = team.checked_id(target), team.checked_id(origin)
    if origin == target or work_item_permission.revoked(root, origin):
        return 'discarded'
    with work_item_permission.publication(root, target) as permitted:
        if not permitted:
            return 'discarded'
        source = team.http(f'/issues/{origin}', agent=False)
        item = team.http(f'/issues/{target}', agent=False)
        for issue in (source, item):
            if (issue['companyId'], issue['projectId'], issue['parentId']) != (route['company'], route['project'], plan):
                return 'discarded'
        if source['status'] == 'cancelled' or item['status'] == 'cancelled':
            return 'discarded'
        agent = item.get('assigneeAgentId')
        if not agent or agent not in route['actors'].values():
            return 'discarded'
        waiting_path = root / f'peer-wait-{target}.json'
        waiting = team.load_optional(waiting_path)
        if waiting and waiting['agentId'] == agent and waiting.get('wakeKey') == key and item['status'] in (
                'todo', 'in_progress', 'done'):
            return 'dispatched'
        if item['status'] == 'done':
            return 'discarded'
        if any(dep['status'] != 'done' for dep in item.get('blockedBy', ())):
            return None
        if (item['status'] == 'blocked' and waiting and waiting['agentId'] == agent and
                item.get('unblockDescriptor') == {'owner': {'agentId': agent}, 'action': WAIT_ACTION}):
            team.save(waiting_path, {**waiting, 'wakeKey': key})
            team.http(f'/issues/{target}', {'status':'todo',
                      'comment':'Directed team message ready.'}, 'PATCH', agent=False)
            return 'dispatched'
        if item['status'] not in ('todo', 'in_progress'):
            return None
        fingerprint = hashlib.sha256(f'{route["project"]}:{target}:{key}'.encode()).hexdigest()
        run = team.http(f'/agents/{agent}/wakeup',
                        {'source': 'automation', 'triggerDetail': 'callback', 'reason': 'project_peer_action',
                         'payload': {'issueId': target}, 'idempotencyKey': f'peer:{fingerprint}'}, agent=False)
        return 'dispatched' if run and run.get('id') else None


def sweep(state, read_route):
    for binding in (state / 'projects').glob('*/product-binding.json'):
        project = binding.parent
        with (project / 'product.lock').open('a') as lock:
            flock(lock, LOCK_EX)
            task = generation_store.current_task(project)
            if task and task.get('planIssueId') and not task.get('invalidated'):
                route = read_route(project)
                if route:
                    flush(generation_store.task_root(project, task), route, task['planIssueId'])
