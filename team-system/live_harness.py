"""One real gateway turn with an isolated DSH home and a bounded tool surface."""
from collections import namedtuple
import ctypes
from fcntl import LOCK_EX, flock
import hashlib
import json
import os
import shutil
from pathlib import Path
import subprocess
import sys
import uuid

import yaml

import focus_check
from team import HERE, STATE, git, load_optional, save


GATEWAY_PATCH = Path('/home/user/dsh-gateway-patch.yml')
GATEWAY_ENV = Path('/home/user/muse-local-data/gateway.env')
BWRAP = '/home/user/Codex/sonetto-p2-bwrap.rXmuwc/usr/bin/bwrap'
DISABLED = ('tool-plugin-manager', 'tool-working-directory', 'tool-bash', 'tool-pwsh',
            'tool-jobs', 'tool-fs', 'tool-fs-search', 'tool-skill', 'tool-agent-team',
            'tool-subagent-control', 'tool-subagent', 'tool-subagent-fork', 'tool-workflow',
            'tool-todo', 'tool-goal', 'tool-web', 'mcp-resources', 'workflow-ptc',
            'tool-executor-ptc', 'agent-instructions', 'skill-filesystem', 'llm-deepseek',
            'llm-deepseek-account')


RC5_OPT_IN = 'SONETTO_PAPERCLIP_RC5_PILOT'
RC5_PROFILE = 'sonetto-paperclip-worker'
RC5_PACKAGES = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-sonetto-harness', '@deepseek-ai/dsh-sonetto-task-recovery']
RC5_MANIFEST = {'private': True, 'dsh': {'profile': {'bundles': RC5_PACKAGES}},
                'dependencies': dict(zip(RC5_PACKAGES[1:], ('0.2.2-rc.5', '0.1.0-h2w03')))}
RC5_CLI = 'b1f5aa321f97dc7a78e9a9d36d7809119d8e6a3c256fab918e3842aa52ca9512'
RC5_BOOT = '373c4429dff93dc8a44d673133cde9c6c5e92bd01af8e89a627b6a6d097ffe0b'
_RC5_PLATFORM_FILES = ('apps/cli/lib/bin.js', 'packages/boot/app-boot/lib/index.js')
_RC5_BUILDS = {'win32': (RC5_CLI, RC5_BOOT),
               'linux': ('36f86742e0c3cc1c3b2dbaa6582ee00b0c37bc4f5a190f7531b5303bf3efb6d9',
                         'a8d2138bb274bd982079df14a615f6c0d5d7589c9faeae81973128a72293b6de')}
_RC5_ARTIFACTS = {'packages/client/connection/lib/index.js': '0ebcca7583e082716f79b0b55bc1749d48269cc8db2989b043b321b57abd3684',
                  'packages/client/file-upload/lib/index.js': 'b17e3621ce127ceb4f68919acdeeac64c54cf64c5d42429be8a7a65b5d20bbfe'}


def rc5_worker(role):
    return RC5_OPT_IN in os.environ and role not in ('sonetto', 'gura')


def session_files(root, role, session):
    if rc5_worker(role):
        return sorted((root / 'actors' / role / 'rc5' / 'sessions').glob(f'*/{session}/session.v4.jsonl'))
    return sorted((root / 'actors' / role / 'dsh' / 'sessions').glob(f'*/{session}/session.v4.jsonl*'))


def interrupted_session(root, identity, role, issue):
    attempts = sorted(identity.glob(f'{issue}-*.raw'), key=lambda p: p.stat().st_mtime, reverse=True)
    for path in attempts:
        with path.open() as stream:
            for line in stream:
                try:
                    event = json.loads(line)
                    if event.get('type') != 'session':
                        continue
                    session = event['sessionId']
                    if session == f"session-{uuid.UUID(session.removeprefix('session-'))}" and session_files(root, role, session):
                        return session
                    break
                except (ValueError, KeyError):
                    continue
    return None


class RoleModelUnavailable(RuntimeError):
    """A configured role cannot run until its gateway route is available."""


EFFORTS = ('off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max')


def gateway_routes():
    gateway = yaml.safe_load(GATEWAY_PATCH.read_text())
    selection = next(row['config'] for row in gateway if row['id'] == 'agent-default-model')
    provider_options = next(row['config']['providers'] for row in gateway if row['id'] == 'llm-pi-ai')
    provider = provider_options[selection['provider']]
    if provider['apiKeyEnv'] != 'GATEWAY_CLIENT_TOKEN' or provider['baseURL'] != 'http://127.0.0.1:8765/v1':
        raise RuntimeError('Unexpected gateway binding')
    models = {model['id']: model for model in provider['models']}
    # The product operator can expose additional routes after checking them against the same gateway.
    supplemental = load_optional(STATE / 'product-models.json') or {}
    for model, levels in supplemental.items():
        if (model in models or not isinstance(levels, list) or not levels
                or any(level not in EFFORTS for level in levels) or len(set(levels)) != len(levels)):
            raise RuntimeError('Invalid product model configuration')
        models[model] = {'id': model, 'reasoningEfforts': {level: level if level != 'off' else None for level in levels}}
    return selection, models, provider


def gateway_models():
    selection, models, _ = gateway_routes()
    return selection, list(models)


def model_catalog():
    selection, models, provider = gateway_routes()
    default_reasoning = provider.get('reasoning')
    result = []
    for model, spec in models.items():
        efforts = spec.get('reasoningEfforts') or {}
        levels = [level for level in EFFORTS if level in efforts or (level == 'off' and False in efforts)]
        configured = selection.get('reasoningEffort', default_reasoning) if model == selection['model'] else default_reasoning
        result.append({'id': model, 'reasoningLevels': levels,
                       'defaultReasoningLevel': configured if configured in levels else None})
    return {'defaultModel': selection['model'], 'models': result}


def _rc5_bundles(profile):
    # These are the 30 frozen H0 files, not an operator-supplied package roster or a copy of an installation.
    digest = {}
    for name in ('sonetto-harness', 'sonetto-task-recovery'):
        base = profile / 'node_modules' / '@deepseek-ai' / ('dsh-' + name)
        if base.resolve(strict=True) != base:
            raise RuntimeError('Worker bundle is not a materialized private package')
        for p in base.rglob('*'):
            if p.is_symlink():
                raise RuntimeError('Unexpected link in the private worker bundle')
            if p.is_file():
                if len(digest) >= 30 or p.stat().st_size > 1_000_000:
                    raise RuntimeError('Unexpected private bundle contents')
                digest['bundles/' + name + '/' + p.relative_to(base).as_posix()] = hashlib.sha256(p.read_bytes()).hexdigest()
    checksum = hashlib.sha256(json.dumps(digest, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
    if checksum != '841d3d1c599ee13051acfc9f0200c322f3e2a61799858ea4ed2115e7807a9adf':
        raise RuntimeError('Frozen worker bundle fingerprint mismatch')


_Rc5Launch = namedtuple('_Rc5Launch', 'install template provider patch_sha node gateway', defaults=(None, None))


def _daily_gateway(rows, provider):
    selection, models, trusted = gateway_routes()
    # Parse the template only as a constraint; no template routing bytes execute with a credential.
    if provider != selection['provider'] or len(rows) != 2 or {r.get('id') for r in rows} != {'agent-default-model', 'llm-pi-ai'}:
        raise RuntimeError('Untrusted daily gateway profile')
    config = {r['id']: r['config'] for r in rows}
    default, adapter = config['agent-default-model'], config['llm-pi-ai']
    if (set(adapter) != {'providers'} or set(adapter['providers']) != {provider} or default.get('provider') != provider
            or set(default) - {'provider', 'model', 'reasoningEffort'}):
        raise RuntimeError('Unexpected daily gateway route')
    offered = adapter['providers'][provider]
    if (not isinstance(offered, dict) or not {'baseURL', 'apiKeyEnv', 'models'} <= offered.keys()
            or any(k not in trusted or trusted[k] != v for k, v in offered.items() if k != 'models')):
        raise RuntimeError('Daily gateway endpoint or configuration mismatch')
    def normalize(spec):
        efforts = spec.get('reasoningEfforts')
        return {**spec, 'reasoningEfforts': {('off' if k is False else k): v for k, v in efforts.items()}} if efforts else spec
    approved = {}
    for spec in offered['models']:
        model = spec['id']; allowed = normalize(models.get(model, {}))
        if model in approved or any(k not in allowed or allowed[k] != v for k, v in normalize(spec).items()):
            raise RoleModelUnavailable('Untrusted daily gateway model specification')
        approved[model] = allowed
    _daily_model(approved, default)
    return approved, trusted


def _daily_model(models, route, default=None):
    model = models.get(route['model']); level = route.get('reasoningEffort')
    if (model is None or (level is None and default is not None)
            or (level is not None and (level not in EFFORTS or level not in (model.get('reasoningEfforts') or {})))):
        raise RoleModelUnavailable('Daily gateway model, effort or default does not match the frozen route')
    return model


def rc5_launch(project):
    descriptor = Path(os.environ[RC5_OPT_IN])
    if not descriptor.is_absolute() or not descriptor.is_file() or descriptor.resolve(strict=True) != descriptor:
        raise RuntimeError('The explicit rc.5 launch descriptor is unavailable')
    spec = json.loads(descriptor.read_text(encoding='utf-8'))
    if (not isinstance(spec, dict) or set(spec) - {'node', 'credentialMode'} !=
            {'installation', 'profile', 'project', 'provider', 'profilePatchSha256'}
            or ('credentialMode' in spec and spec['credentialMode'] != 'daily-gateway')):
        raise RuntimeError('Invalid private rc.5 launch descriptor')
    paths = [Path(spec[k]) for k in ('installation', 'profile', 'project')]
    if not all(p.is_absolute() and p.is_dir() for p in paths):
        raise RuntimeError('Expected absolute isolated installation, profile and project directories')
    install, template, bound = (p.resolve(strict=True) for p in paths)
    if (bound != project.resolve(strict=True) or template.name != RC5_PROFILE
            or not isinstance(spec['provider'], str) or not spec['provider'].strip()
            or any(p.is_relative_to(bound) for p in (descriptor.resolve(), install, template))):
        raise RuntimeError('Private rc.5 profile is not bound to this project')
    node = None
    if 'node' in spec:
        path = Path(spec['node']); real = path.resolve(); kind = ctypes.c_ulong()
        if (not path.is_absolute() or path.is_relative_to(bound) or real.is_relative_to(bound) or not real.is_file()
                or not (ctypes.windll.kernel32.GetBinaryTypeW(str(real), ctypes.byref(kind)) and kind.value in (0, 6)
                        if os.name == 'nt' else os.access(real, os.X_OK))):
            raise RuntimeError('Expected an operator-owned absolute executable Node outside the project')
        node = str(real)
    for filename in ('package.json', 'cordis.patch.yml'):
        if (template / filename).resolve(strict=True) != template / filename:
            raise RuntimeError('Unexpected link in private profile metadata')
    if sys.platform not in _RC5_BUILDS:
        raise RuntimeError('Unsupported rc.5 worker platform')
    pins = {**_RC5_ARTIFACTS, **dict(zip(_RC5_PLATFORM_FILES, _RC5_BUILDS[sys.platform], strict=True))}
    for rel, expected in pins.items():
        if hashlib.sha256((install / rel).read_bytes()).hexdigest() != expected:
            raise RuntimeError('Unexpected private rc.5 installation or profile fingerprint')
    manifest = json.loads((template / 'package.json').read_text(encoding='utf-8'))
    if (manifest.get('private') is not True or any(manifest.get(k) != v for k, v in RC5_MANIFEST.items())
            or not (template / 'node_modules').is_dir()):
        raise RuntimeError('Unexpected isolated worker profile bundles')
    # Only the operator's model routing belongs in the private overlay. Host services/tools are fixed below.
    raw = (template / 'cordis.patch.yml').read_bytes()
    if hashlib.sha256(raw).hexdigest() != spec['profilePatchSha256']:
        raise RuntimeError('Private profile changed during admission')
    try:
        rows = json.loads(raw)
    except json.JSONDecodeError:
        rows = yaml.safe_load(raw)
    if not isinstance(rows, list):
        raise RuntimeError('Expected private model-route overlay')
    for row in rows:
        if (isinstance(row, dict) and set(row) == {'id', 'config'}
                and row['id'] in ('agent-default-model', 'llm-pi-ai') and isinstance(row['config'], dict)):
            continue
        if row != {'insert': [{'id': spec['provider'], 'name': './worker-model.mjs'}]}:
            raise RuntimeError('Private profile cannot add transports, tools or arbitrary plugins')
    _rc5_bundles(template)
    if 'credentialMode' in spec and (os.path.lexists(template / 'worker-model.mjs') or any('insert' in row for row in rows)):
        raise RuntimeError('A model fixture cannot receive gateway credentials')
    gateway = _daily_gateway(rows, spec['provider']) if 'credentialMode' in spec else None
    return _Rc5Launch(install, template, spec['provider'], spec['profilePatchSha256'], node, gateway)


def _durable(path, value):
    tmp = path.with_name(path.name + '.' + uuid.uuid4().hex)
    with tmp.open('x', encoding='utf-8') as stream:
        json.dump(value, stream); stream.flush(); os.fsync(stream.fileno())
    tmp.replace(path)
    if os.name == 'posix':
        fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


def rc5_patch(plugins, persona, worker):
    services = [('agent-preset-registry', 'agent-preset-registry'), ('connection', 'client-connection'),
                ('file-upload', 'client-file-upload'), ('workspace', 'workspace'), ('api-session', 'api-session-controller')]
    return ([{'id': name, 'disabled': True} for name in (*DISABLED, 'hmr', 'session-title', 'session-title-llm', 'deepseek-account')]
            + [{'id': 'session-persistence-jsonl', 'config': {'root': worker['sessions'], 'compression': 'none'}},
               {'id': 'permission', 'config': {'presets': {'read-only': {'sandbox': 'read-only', 'approval': 'never'}}}},
               {'id': 'approval', 'config': {'policy': 'never'}},
               {'id': 'system-prompt', 'config': {'includeHarnessIdentity': False, 'includeRuntimeContext': False,
                                                  'personaPrefix': persona}},
               {'insert': [{'id': key, 'name': '@deepseek-ai/dsh-' + package,
                            **({'config': {'default': 'sonetto-worker'}} if key == 'agent-preset-registry' else {})}
                           for key, package in services]
                + plugins + [{'id': 'sonetto-paperclip-worker-runner', 'name': './rc5-worker-runner.mjs', 'config': worker}]}])


def _rc5_run(identity, launch, turn, role, issue, phase, cwd, runtime_cwd, profile, prompt, persona, plugins):
    # The caller holds the same actor lock as the historical adapter. Native data never enters its rc.3 home.
    turn['recheck']()  # The actor lock may have waited behind another heartbeat.
    key = str(uuid.UUID(turn['requestId']))
    base = identity / 'rc5'
    inspect = turn.get('inspectReview') is True
    if not inspect:
        base.mkdir(exist_ok=True, mode=0o700)
    sessions = base / 'sessions'
    ledger = base / 'ledger.json'
    if inspect and (not ledger.is_file() or ledger.resolve(strict=True) != ledger):
        raise RuntimeError('A bound review journal is required')
    state = load_optional(ledger)
    if state is None:
        if inspect or any(base.iterdir()):
            raise RuntimeError('Missing rc.5 ledger in nonempty actor state; unknown, never recreate')
        state = {'sessionId': None, 'operations': {}}
        _durable(ledger, state)
    work, runtime = [p.resolve(strict=True) for p in (cwd, runtime_cwd)]
    scope = turn['generationRoot'].resolve(strict=True)
    if not all(p.is_dir() and p.is_relative_to(scope) for p in (work, runtime)):
        raise RuntimeError('Assigned worker directories are unavailable or outside this generation')
    route = {'provider': launch.provider, 'model': profile['effectiveModel']}
    level = profile['effectiveReasoning']
    if level is not None:
        if level not in EFFORTS:
            raise RoleModelUnavailable('Invalid frozen worker reasoning level')
        route['reasoningEffort'] = level
    config = plugins[0]['config']
    config.update(workspace=str(work), submission=str(base / f'{key}.decision.json'))
    seal = hashlib.sha256(json.dumps([role, phase, turn['mode'], str(runtime), route, profile, plugins],
                                     sort_keys=True).encode()).hexdigest()
    operation = state['operations'].get(key)
    fresh = operation is None
    if inspect and (turn['mode'] != 'review' or fresh or len(state['operations']) != 1
                    or operation.get('agentId') != turn['agentId'] or operation.get('runId') != turn['runId']
                    or operation.get('stage') not in ('bound', 'complete') or operation.get('sessionId') != state['sessionId']):
        raise RuntimeError('Original rc.5 review execution is not bound')
    if fresh:
        if any(op['stage'] != 'complete' for op in state['operations'].values()):
            raise RuntimeError('An earlier actor turn is unresolved; unknown, never submit another turn')
        operation = {'stage': 'intent', 'scope': seal, 'resumed': bool(state['sessionId']),
                     'agentId': turn['agentId'], 'runId': turn['runId']}
    elif operation['scope'] != seal or not operation.get('sessionId'):
        raise RuntimeError('Unconfirmed prior rc.5 creation or changed frozen assignment; never resubmit')
    node = launch.node or shutil.which('node', path=os.defpath)
    if not node:
        raise RuntimeError('Operator system Node is unavailable')
    daily = launch.gateway is not None
    if state['operations'] and bool(state.get('dailyGateway')) != daily:
        raise RuntimeError('Cannot switch gateway authority on an existing worker session')
    if daily:
        _daily_model(launch.gateway[0], route, launch.gateway[1].get('reasoning'))
        if os.path.lexists(runtime / '.env'):
            raise RuntimeError('Credentialed worker cannot import project environment')
        state['dailyGateway'] = True
    worker = {'requestId': key, 'ledger': str(ledger), 'sessions': str(sessions), 'runtimeCwd': str(runtime),
              'workspace': str(work), 'mode': turn['mode'], 'route': route, 'project': config}
    if inspect:
        native = _inspect_review(node, {**worker, 'artifactSha256': turn['artifactSha256']}, operation['sessionId'])
        if native['sessionId'] != operation['sessionId'] or native['requestId'] != key:
            raise RuntimeError('Recovered review identity changed')
        turn['recheck']()
        receipt = _rc5_receipt(role, issue, phase, profile, native, state, operation, ledger, route, persist=False)
        return {**receipt, **{k: native[k] for k in ('terminalSeq', 'journalSha256', 'check')}}
    auth = {'token': _gateway_token(isolated=True)} if daily else {}
    if fresh:
        state['operations'][key] = operation
        _durable(ledger, state)
        prepared = _rc5_cli(base, launch, node, worker, plugins, persona, 'prepare', timeout=45, **auth)
        if not prepared or prepared.get('requestId') != key or prepared.get('stage') != 'prepared':
            raise RuntimeError('Worker creation was not confirmed; never recreate')
        actual = prepared['sessionId']
        if (actual != 'session-' + str(uuid.UUID(actual.removeprefix('session-')))
                or state['sessionId'] not in (None, actual)):
            raise RuntimeError('Worker returned an unexpected actual session identity')
        # Read the physical header independently of CLI stdout. No CLI-supplied paths are used.
        logs = list(sessions.glob(f'*/{actual}/session.v4.jsonl'))
        if len(logs) != 1:
            raise RuntimeError('Prepared worker session was not materialized')
        with logs[0].open(encoding='utf-8') as stream:
            h = json.loads(stream.readline())
        if (h.get('id') != actual or h.get('agentPreset') != 'sonetto-worker' or h.get('type') != 'session'
                or Path(h['cwd']).resolve(strict=True) != runtime or h.get('version') != 4):
            raise RuntimeError('Prepared worker header is not the authorized session')
        state['sessionId'] = actual
        operation.update(stage='bound', sessionId=actual)
        _durable(ledger, state)
        turn['recheck']()  # Do not send after a generation change during preparation.
    native = _rc5_cli(base, launch, node, {**worker, **({'prompt': prompt} if fresh else {})}, plugins, persona,
                      'send' if fresh else 'reconcile', timeout=195 if fresh else 45, **auth)
    if (not native or native.get('requestId') != key or native.get('sessionId') != operation['sessionId']
            or native['sessionId'] != state['sessionId'] or operation['stage'] not in ('bound', 'complete')):
        raise RuntimeError('Isolated native terminal receipt not confirmed')
    return _rc5_receipt(role, issue, phase, profile, native, state, operation, ledger, route)


def _rc5_cli(base, launch, node, worker, plugins, persona, action, *, timeout, token=None):
    install, template, _, patch_sha, _, gateway = launch
    if (gateway is None) != (token is None):
        raise RuntimeError('Gateway authority mismatch')
    procdir = base / ('process-' + uuid.uuid4().hex)
    procdir.mkdir(mode=0o700)
    env = {'PATH': os.defpath, 'DSH_PRIMARY_RUNTIME': '', 'DSH_TELEMETRY_DISABLED': '1',
           'DSH_PERMISSION_MODE': 'read-only', 'DSH_INSTALLATION_PACKAGE_ROOT': str(install)}
    if os.name == 'nt':
        env['SystemRoot'] = os.environ['SystemRoot']  # Node's Windows CSPRNG needs this.
    for k, d in {'HOME': 'home', 'USERPROFILE': 'home', 'DSH_HOME': 'dsh_home', 'DSH_AGENTS_HOME': 'agents',
                 'XDG_CONFIG_HOME': 'config', 'XDG_DATA_HOME': 'data', 'XDG_CACHE_HOME': 'cache',
                 'APPDATA': 'appdata', 'LOCALAPPDATA': 'localappdata', 'TMPDIR': 'tmp', 'TMP': 'tmp', 'TEMP': 'tmp',
                 'NARB_NATIVE_CACHE_DIR': 'native-cache'}.items():
        directory = procdir / d; directory.mkdir(exist_ok=True, mode=0o700); env[k] = str(directory)
    active = procdir / 'dsh_home' / 'profiles' / RC5_PROFILE
    active.mkdir(parents=True)
    for filename in (('cordis.patch.yml',) if gateway else ('package.json', 'cordis.patch.yml', 'worker-model.mjs')):
        path = template / filename
        if path.exists():
            if path.resolve(strict=True) != path:
                raise RuntimeError('Unexpected link in private profile sources')
            shutil.copyfile(path, active / filename)
    if hashlib.sha256((active / 'cordis.patch.yml').read_bytes()).hexdigest() != patch_sha:
        raise RuntimeError('Private profile changed while preparing the worker')
    # The bounded loader rejects a node_modules link outside the private profile. Materialize only these bundles.
    for name in ('dsh-sonetto-harness', 'dsh-sonetto-task-recovery'):
        rel = Path('node_modules') / '@deepseek-ai' / name
        src = template / rel
        if src.resolve(strict=True) != src or any(p.is_symlink() for p in src.rglob('*')):
            raise RuntimeError('Worker bundle is not a materialized private package')
        shutil.copytree(src, active / rel)
    if gateway:
        _rc5_bundles(active)
        models, trusted = gateway; route = worker['route']
        save(active / 'package.json', {'name': 'dsh-profile-' + RC5_PROFILE, **RC5_MANIFEST})
        save(active / 'cordis.patch.yml', [{'id': 'agent-default-model', 'config': route}, {'id': 'llm-pi-ai', 'config': {
            'providers': {launch.provider: {**trusted, 'models': [_daily_model(models, route)]}}}}])
    # ESM imports in the two local host plugins need only these installed workspace packages. These are not profile bundles.
    imports = procdir / 'node_modules' / '@deepseek-ai'; imports.mkdir(parents=True)
    for name, rel in [('dsh-scope', 'packages/core/scope'), ('dsh-llm', 'packages/llm/llm')]:
        (imports / name).symlink_to((install / rel).resolve(strict=True), target_is_directory=True)
    local_plugins = []
    for plugin in plugins:
        path = Path(plugin['name']); shutil.copyfile(path, active / path.name)
        local_plugins.append({**plugin, 'name': './' + path.name})
    shutil.copyfile(HERE / 'rc5-worker-runner.mjs', active / 'rc5-worker-runner.mjs')
    result_path = procdir / 'result.json'
    patch = active / 'worker.patch.json'
    save(patch, rc5_patch(local_plugins, persona, {**worker, 'action': action, 'result': str(result_path)}))
    argv = [node, str(install / 'apps/cli/lib/bin.js'), '--profile', RC5_PROFILE, '--patch', str(patch)]
    opts = dict(cwd=worker['runtimeCwd'], env=env, stdin=subprocess.DEVNULL, timeout=timeout)
    # Keep the existing launcher until process-group ownership is opted into.
    use_guardian = os.environ.get('SONETTO_GUARDIAN_PGID') == '1'
    if gateway:
        if os.path.lexists(Path(worker['runtimeCwd']) / '.env'):
            raise RuntimeError('Credentialed worker cannot import project environment')
        env['GATEWAY_CLIENT_TOKEN'] = token
        if use_guardian:
            from resource_guardian_process import run_bounded
            bounded = run_bounded(argv, cwd=worker['runtimeCwd'], env=env, timeout=timeout,
                                  stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            status = bounded['status']
            exit_record = {'action': action, 'requestId': worker['requestId'], 'status': status}
            process_record = {**exit_record, 'pid': bounded['pid'], 'pgid': bounded['pgid']}
        else:
            try:
                status = subprocess.run(argv, **opts, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode
            except subprocess.TimeoutExpired:
                status = 'timeout'
            except OSError:
                status = 'spawn-error'
            exit_record = {'action': action, 'requestId': worker['requestId'], 'status': status}
            process_record = None
        save(procdir / 'exit.json', exit_record)
        if process_record is not None:
            save(procdir / 'process.json', process_record)
        if status != 0:
            raise RuntimeError(f'Gateway worker {action} failed ({status})')
    else:
        with (procdir / 'stdout.log').open('xb') as out, (procdir / 'stderr.log').open('xb') as err:
            if use_guardian:
                from resource_guardian_process import run_bounded
                bounded = run_bounded(argv, cwd=worker['runtimeCwd'], env=env, timeout=timeout,
                                      stdout=out, stderr=err)
                request = worker.get('requestId')
                if isinstance(request, str):
                    exit_record = {'action': action, 'requestId': request, 'status': bounded['status']}
                    save(procdir / 'exit.json', exit_record)
                    save(procdir / 'process.json', {**exit_record, 'pid': bounded['pid'], 'pgid': bounded['pgid']})
                if bounded['status'] != 0:
                    raise RuntimeError(f'Worker {action} failed ({bounded["status"]})')
            else:
                subprocess.run(argv, **opts, stdout=out, stderr=err, check=True)
    # Node JSON is UTF-8, independent of the Python host's locale (notably on Windows).
    return json.loads(result_path.read_bytes()) if result_path.is_file() else None


def _inspect_review(node, worker, session):
    program = ('import { readFileSync } from "node:fs";'
               'const { inspectWorkerReview } = await import(process.argv[1]);'
               'const { worker, session } = JSON.parse(readFileSync(0, "utf8"));'
               'process.stdout.write(JSON.stringify(inspectWorkerReview(worker, session)));')
    result = subprocess.run([node, '--input-type=module', '-e', program, (HERE / 'rc5-worker-runner.mjs').as_uri()],
                            input=json.dumps({'worker': worker, 'session': session}).encode(), timeout=12,
                            env={'PATH': os.defpath}, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    if result.returncode != 0:
        raise RuntimeError('Original rc.5 review terminal evidence is not confirmed')
    return json.loads(result.stdout)


def _rc5_receipt(role, issue, phase, profile, native, state, operation, ledger, route, *, persist=True):
    done = {'actor': role, 'issue': issue, 'sessionId': native['sessionId'], 'resumed': operation['resumed'],
            'recoveredAttempt': False, 'phase': phase, 'experimentRevision': git(HERE, 'rev-parse', 'HEAD'),
            'model': route['model'], 'provider': route['provider'], 'source': 'real-gateway' if state.get('dailyGateway') else 'isolated-rc5',
            'reasoningLevel': route.get('reasoningEffort'), 'roleVersion': profile['version'],
            'defaultRoleVersion': profile.get('defaultRoleVersion'),
            'skillVersions': [skill['version'] for skill in profile['skills']], 'rc5RequestId': native['requestId'],
            'agentId': operation['agentId'], 'runId': operation['runId'],
            'calls': native['calls'], 'decision': native['decision'], 'text': native['text']}
    if persist and operation['stage'] != 'complete':
        operation['stage'] = 'complete'; _durable(ledger, state)
    return done


def _rc3_route(profile):
    if subprocess.check_output(['dsh', '--version'], text=True).strip() != '0.2.2-rc.3':
        raise RuntimeError('DSH 0.2.2-rc.3 required')
    selection, models, provider_options = gateway_routes()
    selection = dict(selection)
    model = (profile or {}).get('effectiveModel') or (profile or {}).get('model') or selection['model']
    if model not in models:
        raise RoleModelUnavailable(f'Role model is unavailable in the team gateway: {model}')
    if model != selection['model']:
        selection.pop('reasoningEffort', None)
    selection['model'] = model
    if profile and 'effectiveReasoning' in profile:
        selection.pop('reasoningEffort', None)
        if profile['effectiveReasoning'] is not None:
            selection['reasoningEffort'] = profile['effectiveReasoning']
    if selection.get('reasoningEffort') is not None:
        level = selection['reasoningEffort']
        efforts = models[model].get('reasoningEfforts') or {}
        if level not in efforts and not (level == 'off' and False in efforts):
            raise RuntimeError('The role reasoning level is no longer configured for this model')
    return selection, models, provider_options, model, _gateway_token()


def _gateway_token(*, isolated=False):
    command = ['/bin/bash', '-c', 'source "$1" >/dev/null && printf "%s" "${GATEWAY_CLIENT_TOKEN:?}"',
               'load-gateway', str(GATEWAY_ENV)]
    try:
        token = subprocess.check_output(command, text=True, stderr=subprocess.DEVNULL, timeout=10,
                                        **({'env': {'PATH': os.defpath}} if isolated else {}))
    except (OSError, UnicodeError, subprocess.SubprocessError):
        if not isolated:
            raise
        token = ''  # Do not retain exception output from a failed/timed-out credential loader.
    token = token.strip() if isolated else token
    if not token or (isolated and not all('!' <= c <= '~' for c in token)):
        raise RuntimeError('Gateway credential is unavailable')
    return token


def run(root, role, issue, cwd, prompt, phase, *, fields=(), code=False, edit=False, peer=False,
        runtime_cwd=None, choices=None, profile=None, peer_actor=None, peers=None, isolate_issue=False, peer_targets=None,
        worker_turn=None):
    if rc5_worker(role):
        if not worker_turn or not profile or not profile.get('effectiveModel') or 'effectiveReasoning' not in profile:
            raise RuntimeError('rc.5 requires an authorized current-generation frozen worker turn')
        launch = rc5_launch(worker_turn['projectRoot'])
    else:
        if worker_turn is not None:
            raise RuntimeError('rc.5 selection changed during admission')
        selection, models, provider_options, model, token = _rc3_route(profile)
    actor_key = f'{role}--{uuid.UUID(issue)}' if isolate_issue else role
    identity = root / 'actors' / actor_key
    inspect = worker_turn is not None and worker_turn.get('inspectReview') is True
    lock_path = identity / 'lock'
    if inspect:
        if not lock_path.is_file() or lock_path.resolve(strict=True) != lock_path:
            raise RuntimeError('Original rc.5 reviewer lock is unavailable')
    else:
        identity.mkdir(parents=True, exist_ok=True)
    with lock_path.open('r' if inspect else 'a') as lock:
        flock(lock, LOCK_EX)
        receipt = identity / 'session.json'
        previous = load_optional(receipt) if worker_turn is None else None
        recovered = interrupted_session(root, identity, actor_key, issue) if worker_turn is None else None
        attempt = identity / f'{issue}-{uuid.uuid4().hex}'
        submission = attempt.with_suffix('.decision.json')
        config = {'workspace': str(cwd), 'phase': phase, 'python': sys.executable,
                  'checker': str(HERE / 'focus_check.py'), 'bwrap': BWRAP,
                  'peer': peer, 'code': code, 'edit': edit, 'fields': fields or None,
                  'choices': {key: values for key, values in {
                      'decision': ['approved', 'rejected'], 'owner': ['gura'],
                      'assignee': ['developer', 'helper'], **(choices or {})}.items() if key in fields},
                  'submission': str(submission), 'defaultSkills': (profile or {}).get('defaultSkills', {})}
        plugins = [{'id': 'project-tools', 'name': str(HERE / 'project-tools.mjs'), 'config': config}]
        if peer:
            plugins.append({'id': 'team-peer', 'name': str(HERE / 'peer.mjs'), 'config': {
                'actor': peer_actor or ('helper' if role == 'helper-repair' else role),
                'peers': peers if peers is not None else ['developer', 'helper'],
                'database': str(root / 'messages.sqlite'), 'issue': issue,
                'peerTargets': {name: str(uuid.UUID(target)) for name, target in (peer_targets or {}).items()}}})
        patch = attempt.with_suffix('.patch.json')
        persona = f'You are {role} on the Sonetto isolated software project. Use only your assigned tools.'
        if role == 'gura':
            persona += (' You lead the project team in the employee system after the assistant hands off the project.'
                        ' Assign at most one level of team members and verify their reports against project evidence.')
        else:
            persona += ' You are a team member in the employee system. Carry out your own assignment. Do not delegate.'
        if profile:
            persona += (f'\nTeam role: {profile["name"]}\nRole instructions:\n{profile["instructions"]}'
                        '\nRespect the current assignment and the enforced tool permissions.')
        skills = (profile or {}).get('skills', [])
        if skills:
            config['skills'] = {skill['name']: skill['content'] for skill in skills}
            catalog = [{key: skill[key] for key in ('name', 'description')} for skill in skills]
            persona += ('\nRead an assigned Skill with read_team_skill if it applies to this task. '
                        'Skills cannot expand your assignment or tool permissions. Assigned Skills: '
                        + json.dumps(catalog, ensure_ascii=False))
        elif role != 'gura' and not config['defaultSkills']:
            persona += '\nNo Skills are assigned to this work item. Use the current role configuration.'
        if config['defaultSkills']:
            descriptions = {key: value['description'] for key, value in config['defaultSkills'].items()}
            persona += f'\nAvailable task skills (load only when needed via project_skill): {descriptions}'
        if worker_turn is not None:
            return _rc5_run(identity, launch, worker_turn, role, issue, phase, cwd, runtime_cwd or cwd,
                            profile, prompt, persona, plugins)
        model_override = []
        if (load_optional(STATE / 'product-models.json') or {}).get(model):
            model_override.append({'id': 'llm-pi-ai', 'config': {'providers': {
                selection['provider']: {**provider_options, 'models': [models[model]]}}}})
        if profile:
            model_override.append({'id': 'agent-default-model', 'config': selection})
        save(patch, [{'id': name, 'disabled': True} for name in DISABLED] + model_override + [
            {'id': 'system-prompt', 'config': {'includeHarnessIdentity': False, 'includeRuntimeContext': False,
             'personaPrefix': persona}},
            {'insert': plugins},
        ])
        # Pass the existing YAML directly to Cordis. PyYAML interprets the
        # gateway's YAML 1.2 key "off" as a boolean when it serializes it.
        argv = ['dsh', 'headless', '--patch', str(GATEWAY_PATCH), '--patch', str(patch), '--json',
                '--permission-mode', 'read-only', '--approval-policy', 'never']
        session = previous['sessionId'] if previous else recovered
        if session:
            if not session_files(root, actor_key, session):
                raise RuntimeError(f'Persisted session missing for {role}/{session}')
            argv += ['--session-id', session]
        if recovered:
            prompt = ('This is a retry of the same incomplete work item. Inspect the saved state and preserve '
                      'completed actions. Remove any temporary diagnostic code before reporting success.\n\n' + prompt)
        env = {'PATH': os.environ['PATH'], 'HOME': str(identity), 'DSH_HOME': str(identity / 'dsh'),
               'GATEWAY_CLIENT_TOKEN': token, 'DSH_TELEMETRY': '0'}
        with attempt.with_suffix('.raw').open('w+b') as output, attempt.with_suffix('.err').open('w+b') as error:
            try:
                proc = subprocess.run(argv + ['-'], input=prompt, cwd=runtime_cwd or cwd, env=env, text=True,
                                      stdout=output, stderr=error, timeout=240)
            finally:
                for stream in (output, error):
                    stream.seek(0)
                    data = stream.read().replace(token.encode(), b'[REDACTED]')
                    stream.seek(0)
                    stream.write(data)
                    stream.truncate()
        events = [json.loads(line) for line in attempt.with_suffix('.raw').read_text().splitlines()
                  if line.startswith('{')]
        finals = [event for event in events if event.get('type') == 'final']
        if proc.returncode or len(finals) != 1 or (finals[0]['reason'] or {}).get('kind') != 'completed':
            raise RuntimeError(f'DSH did not complete {role}/{issue}; inspect {attempt.name}.raw')
        final = finals[0]
        if session and final['sessionId'] != session:
            raise RuntimeError('Session continuity violated')
        if not session_files(root, actor_key, final['sessionId']):
            raise RuntimeError('DSH did not durably persist the completed session')
        results = {event['callId']: event for event in events if event.get('type') == 'tool_result'}
        calls = [{'name': event['tool'], 'call': event['callId'],
                  'status': results.get(event['callId'], {}).get('status')}
                 for event in events if event.get('type') == 'tool_call']
        decision = load_optional(submission)
        if fields and (not isinstance(decision, dict) or set(decision) != set(fields)):
            raise RuntimeError(f'{role} omitted the structured submission for {issue}')
        # The persisted request header proves the effective route even across SDK/CLI resume.
        paths = session_files(root, actor_key, final['sessionId'])
        event_log = paths[-1]
        content = (subprocess.check_output(['node', '-e',
                   'process.stdout.write(require("node:zlib").zstdDecompressSync(require("node:fs").readFileSync(process.argv[1])))',
                   str(event_log)], text=True) if event_log.suffix == '.zstd' else event_log.read_text())
        request_route = {}
        for line in content.splitlines():
            entry = json.loads(line)
            if entry.get('type') == 'request/header':
                request_route = entry['data']['header']['config']
        if profile and (request_route.get('model') != model or
                        (selection.get('reasoningEffort') is not None and
                         request_route.get('reasoningEffort') != selection['reasoningEffort'])):
            raise RuntimeError('The saved CLI request did not use the selected role route')
        result = {'actor': role, 'issue': issue, 'sessionId': final['sessionId'], 'resumed': bool(session),
                  'recoveredAttempt': bool(recovered), 'phase': phase, 'experimentRevision': git(HERE, 'rev-parse', 'HEAD'),
                  'model': request_route.get('model', selection['model']), 'provider': selection['provider'], 'source': 'real-gateway',
                  'reasoningLevel': request_route.get('reasoningEffort'),
                  'roleVersion': (profile or {}).get('version'),
                  'skillVersions': [skill['version'] for skill in skills],
                  'defaultRoleVersion': (profile or {}).get('defaultRoleVersion'),
                  'calls': calls, 'decision': decision, 'text': final['text']}
        save(receipt, result)
        return result
