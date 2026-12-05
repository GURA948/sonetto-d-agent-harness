"""Launch the pinned employee composition in an isolated, persistent DSH home."""
from contextlib import contextmanager
from fcntl import flock, LOCK_EX
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import shutil
import subprocess
import threading
import uuid
import yaml

HERE = Path(__file__).resolve().parent
UPSTREAM = Path('/home/user/dsh-harness')
OVERLAYS = Path('/home/user/plugin-eval/handoff')


def overlay(root, actor, role):
    local = root / 'plugins'
    for lane in ('hermes', 'pi', 'swe-agent', 'zcode', 'letta'):
        original = UPSTREAM / 'batches' / lane
        copied = local / lane
        if not copied.exists():
            copied.mkdir(parents=True)
            shutil.copytree(original / 'plugins', copied / 'plugins')
            (copied / 'node_modules').symlink_to(original / 'node_modules')
    entries = yaml.safe_load((OVERLAYS / (role + '.yml')).read_text())
    state = root / 'actors' / actor / 'plugin-state'

    def bind(value, key=None):
        if isinstance(value, dict):
            return {k: bind(v, k) for k, v in value.items()}
        if isinstance(value, list):
            return [bind(v, key) for v in value]
        if isinstance(value, str) and value.startswith('/root/'):
            if key == 'name':
                lane, path = value.removeprefix('/root/dsh-harness/batches/').split('/', 1)
                return str(local / lane / path)
            path = state / value.removeprefix('/root/')
            (path if key in ('root', 'stateDir', 'memoryDir', 'outputDir', 'allowedRoot', 'workdir', 'repoDir') else path.parent).mkdir(parents=True, exist_ok=True)
            return str(path)
        return value

    result = []
    missing = []
    for raw in entries:
        entry = bind(raw)
        if 'insert' in entry:
            for plugin in entry['insert']:
                if plugin['id'] == 'compaction-basic':
                    # The handoff uses a deliberately tiny stress-test window.
                    plugin['config']['contextWindowOverride'] = 65536
                if plugin['name'].startswith('/') and not Path(plugin['name']).exists():
                    missing.append(plugin['id'])
        result.append(entry)
    if missing != (['swe-agent-patch-ci'] if role == 'worker' else []):
        raise RuntimeError(f'unexpected missing plugins: {missing}')
    # Independent reviewer runs the actual project CI. The synced worker
    # overlay references a patch CI plugin absent from the synced source.
    return [entry for entry in result if not any(p['id'] in (*missing, 'compaction-tool-result-pruner') for p in entry.get('insert', []))], missing


@contextmanager
def fixture_model(actions, answer):
    observed = []
    run_id = uuid.uuid4().hex

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            payload = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            available = {t['function']['name'] for t in payload.get('tools', [])}
            action = actions[len(observed)] if available and len(observed) < len(actions) else None
            delta = {'role': 'assistant'}
            reason = 'stop'
            if action:
                name, args = action
                if name not in available:
                    self.send_error(422, 'Requested fixture tool unavailable')
                    return
                delta['tool_calls'] = [{'index': 0, 'id': f'call_{run_id}_{len(observed)}', 'type': 'function',
                                        'function': {'name': name, 'arguments': json.dumps(args)}}]
                observed.append(name)
                reason = 'tool_calls'
            else:
                delta['content'] = answer
            base = {'id': f'fixture-{len(observed)}', 'object': 'chat.completion.chunk', 'created': 1, 'model': 'fixture'}
            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream')
            self.end_headers()
            for chunk, finish in ((delta, None), ({}, reason)):
                event = {**base, 'choices': [{'index': 0, 'delta': chunk, 'finish_reason': finish}]}
                self.wfile.write(f'data: {json.dumps(event)}\n\n'.encode())
            self.wfile.write(b'data: [DONE]\n\n')

    server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f'http://127.0.0.1:{server.server_port}/v1', observed
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


def run(root, actor, role, cwd, issue, prompt, actions, answer='completed', peers=()):
    if subprocess.check_output(['dsh', '--version'], text=True).strip() != '0.2.2-rc.3':
        raise RuntimeError('DSH 0.2.2-rc.3 required')
    identity = root / 'actors' / actor
    identity.mkdir(parents=True, exist_ok=True)
    with (identity / 'lock').open('a') as lock:
        flock(lock, LOCK_EX)
        receipt = identity / 'session.json'
        previous = json.loads(receipt.read_text()) if receipt.exists() else {}
        entries, missing = overlay(root, actor, role)
        with fixture_model(actions, answer) as (url, observed):
            entries += [
                {'id': 'llm-deepseek', 'disabled': True},
                {'id': 'agent-default-model', 'config': {'provider': 'local-fixture', 'model': 'fixture'}},
                {'id': 'llm-pi-ai', 'config': {
                        'providers': {'local-fixture': {'apiKeyEnv': 'TEAM_FIXTURE_KEY', 'api': 'openai-completions',
                                                       'baseURL': url, 'models': [{'id': 'fixture', 'contextWindow': 65536}],
                                                       'retryPolicy': {'mode': 'normal', 'maxRetries': 0}}}}},
                {'insert': [
                    {'id': 'team-peer', 'name': str(HERE / 'peer.mjs'), 'config': {
                        'actor': actor, 'peers': list(peers), 'database': str(root / 'messages.sqlite'), 'issue': issue}},
                ]},
            ]
            # Cordis patch config can be JSON. No service or real model credential is inherited.
            patch = identity / 'patch.json'
            patch.write_text(json.dumps(entries))
            argv = ['dsh', 'headless', '--patch', str(patch), '--json', '--permission-mode',
                    'danger-full-access', '--approval-policy', 'never']
            if previous:
                argv += ['--session-id', previous['sessionId']]
            env = {'PATH': os.environ['PATH'], 'HOME': str(identity), 'DSH_HOME': str(identity / 'dsh'),
                   'TEAM_FIXTURE_KEY': 'loopback-fixture', 'PYTHONDONTWRITEBYTECODE': '1'}
            proc = subprocess.run(argv + ['-'], input=prompt, cwd=cwd, env=env, text=True, capture_output=True, timeout=70)
            attempt = issue + '-' + uuid.uuid4().hex
            (identity / (attempt + '.jsonl')).write_text(proc.stdout)
            (identity / (attempt + '.stderr')).write_text(proc.stderr)
            (identity / (issue + '.jsonl')).write_text(proc.stdout)
            (identity / (issue + '.stderr')).write_text(proc.stderr)
            events = []
            for line in proc.stdout.splitlines():
                if line.startswith('{'):
                    events.append(json.loads(line))
            finals = [event for event in events if event['type'] == 'final']
            if (proc.returncode or len(finals) != 1 or finals[0]['reason'].get('kind') != 'completed'
                    or [e['tool'] for e in events if e['type'] == 'tool_call'] != observed
                    or len([e for e in events if e['type'] == 'tool_result']) != len(actions)
                    or len(observed) != len(actions)
                    or any(e['status'] == 'error' for e in events if e['type'] == 'tool_result')):
                raise RuntimeError(f'Harness run failed for {actor}/{issue}. See isolated logs. {proc.stderr[-700:]}')
            final = finals[0]
            if previous and final['sessionId'] != previous['sessionId']:
                raise RuntimeError('session continuity violated')
            result = {'actor': actor, 'issue': issue, 'sessionId': final['sessionId'],
                      'resumed': bool(previous), 'tools': observed, 'text': final['text'], 'missingOverlay': missing}
            tmp = receipt.with_suffix('.tmp')
            tmp.write_text(json.dumps(result))
            tmp.replace(receipt)
            return result
