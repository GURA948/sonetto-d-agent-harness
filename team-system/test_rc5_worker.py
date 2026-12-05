"""Focused adapter contracts; no daemon, live gateway, credential file or external HTTP."""
from copy import deepcopy
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
import uuid

import live_harness as harness
import live_project as project
import team


class WorkerAdmissionTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory(); self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve(); self.project = self.root / 'project'; self.project.mkdir()
        self.issue = str(uuid.uuid4()); self.actor = str(uuid.uuid4()); self.phase = 'initial'
        self.profile = {'name': 'Reviewer', 'instructions': '', 'skills': [], 'agentId': self.actor,
                        'version': 'v1', 'effectiveModel': 'frozen', 'effectiveReasoning': 'high'}
        self.assignment = {'roleSettings': {'reviewer': self.profile}, 'sessionRole': 'reviewer'}
        self.task = {'generation': 1, 'requestId': str(uuid.uuid4())}
        team.save(self.project / 'product-task.json', self.task)
        for ctx in [patch.object(team, 'AGENT', self.actor), patch.object(team, 'RUN', str(uuid.uuid4())),
                    patch.object(team, 'KEY', 'fake-only'), patch.dict(os.environ, {harness.RC5_OPT_IN: 'invalid'})]:
            ctx.start(); self.addCleanup(ctx.stop)

    def claimed(self, fn):
        return project._under_claim(fn, root=self.project, route={'company': 'c', 'project': 'p'}, issue=self.issue,
                                    role='reviewer', phase=self.phase, task=self.task, assignment=self.assignment,
                                    mode='review', args=())

    def identity(self, retry=None):
        return self.claimed(lambda: project._worker_turn(self.project, 'reviewer', self.issue, self.phase,
                                                         retry, self.profile)['requestId'])

    def test_default_gate_and_parameters_remain_rc3(self):
        with patch.dict(os.environ, clear=True), patch.object(harness, 'rc5_launch') as candidate, \
                patch.object(harness.subprocess, 'check_output', return_value='0.2.2-rc.5') as version:
            with self.assertRaisesRegex(RuntimeError, 'rc.3 required'):
                harness.run(self.project, 'reviewer', self.issue, self.project, 'hello', 'initial')
            version.assert_called_once_with(['dsh', '--version'], text=True); candidate.assert_not_called()
            with patch.object(harness, 'run', return_value={'text': 'legacy'}) as run, patch.object(project, 'event') as event:
                args = (self.project, 'reviewer', self.issue, self.project, 'hello', 'initial')
                self.assertEqual(project.turn(*args, code=True), project.turn(*args, code=True))
                run.assert_called_once_with(*args, code=True); event.assert_called_once()

    def test_explicit_candidate_never_selects_gura_or_intake(self):
        self.assertTrue(harness.rc5_worker('reviewer')); self.assertFalse(harness.rc5_worker('gura'))
        self.assertFalse(harness.rc5_worker('sonetto'))
        with self.assertRaisesRegex(RuntimeError, 'descriptor'):
            harness.rc5_launch(self.project)

    def test_request_excludes_heartbeat_but_includes_rework_review_sha_and_generation(self):
        first = self.identity(); team.RUN = str(uuid.uuid4()); self.assertEqual(first, self.identity())
        self.assertEqual(len({first, self.identity('a' * 40), self.identity('b' * 40), self.identity(str(uuid.uuid4()))}), 4)
        self.task['generation'] = 2; team.save(self.project / 'product-task.json', self.task)
        self.assertNotEqual(first, self.identity())

    def test_absent_claim_old_snapshot_or_stale_generation_never_admits(self):
        with self.assertRaises(PermissionError):
            project._worker_turn(self.project, 'reviewer', self.issue, self.phase, None, self.profile)
        with patch.dict(self.profile, {'agentId': 'other'}), self.assertRaisesRegex(RuntimeError, 'frozen assigned'):
            self.identity()
        with patch.dict(self.assignment, {'roleSettings': {}}), self.assertRaisesRegex(RuntimeError, 'frozen assigned'):
            self.identity()
        team.save(self.project / 'product-task.json', {**self.task, 'invalidated': True})
        with self.assertRaisesRegex(RuntimeError, 'current isolated'):
            self.identity()

    def test_old_session_and_legacy_receipt_are_not_rc5_proof(self):
        old = self.project / 'actors/reviewer/dsh/sessions/work/session-old'; old.mkdir(parents=True)
        (old / 'session.v4.jsonl').touch()
        self.assertEqual(harness.session_files(self.project, 'reviewer', 'session-old'), [])
        with patch.dict(os.environ, clear=True):
            self.assertEqual(len(harness.session_files(self.project, 'reviewer', 'session-old')), 1)
        team.save(self.project / f'turn-{self.issue}-reviewer.json', {'sessionId': 'session-old'})
        with patch.object(harness, 'rc5_launch'), patch.object(harness, 'run') as launch:
            with self.assertRaisesRegex(RuntimeError, 'not this isolated'):
                self.claimed(lambda: project.turn(self.project, 'reviewer', self.issue, self.project, 'test',
                                                   self.phase, profile=self.profile))
            launch.assert_not_called()

    def test_unknown_creation_cannot_launch_another_process_or_new_operation(self):
        identity = self.project / 'actor'; identity.mkdir()
        turn = {'requestId': str(uuid.uuid4()), 'mode': 'review', 'agentId': self.actor, 'runId': team.RUN,
                'generationRoot': self.project, 'recheck': lambda: None}
        def invoke():
            return harness._rc5_run(identity, harness._Rc5Launch(self.root, self.root, 'frozen-provider', ''), turn, 'reviewer', self.issue,
                                    self.phase, self.project, self.project, self.profile, 'prompt', 'persona',
                                    [{'id': 'project-tools', 'name': 'project-tools.mjs', 'config': {}}])
        with patch.object(harness.shutil, 'which', return_value='fixed-node'), \
                patch.object(harness, '_rc5_cli', side_effect=TimeoutError('unconfirmed create')) as cli:
            with self.assertRaises(TimeoutError):
                invoke()
            with self.assertRaisesRegex(RuntimeError, 'never resubmit'):
                invoke()
            turn['requestId'] = str(uuid.uuid4())
            with self.assertRaisesRegex(RuntimeError, 'earlier actor turn is unresolved'):
                invoke()
            self.assertEqual(cli.call_count, 1)
            state = team.load_optional(identity / 'rc5/ledger.json')
            self.assertIsNone(state['sessionId']); self.assertEqual(len(state['operations']), 1)

    def test_old_frozen_role_without_skills_fails_before_worker_launch(self):
        del self.profile['skills']
        with self.assertRaisesRegex(RuntimeError, 'frozen assigned'):
            self.identity()

    def test_private_cli_has_fixed_command_isolated_homes_and_no_credentials(self):
        base = self.root / 'actor'; base.mkdir(); template = self.root / harness.RC5_PROFILE; template.mkdir()
        for package in ('dsh-sonetto-harness', 'dsh-sonetto-task-recovery'):
            (template / 'node_modules' / '@deepseek-ai' / package).mkdir(parents=True)
        for package in ('packages/core/scope', 'packages/llm/llm'):
            (self.root / package).mkdir(parents=True)
        team.save(template / 'package.json', {'private': True}); (template / 'cordis.patch.yml').write_bytes(b'[]')
        digest = harness.hashlib.sha256(b'[]').hexdigest()
        worker = {'runtimeCwd': str(self.project), 'sessions': str(base / 'sessions')}
        invocations = []
        def inspect(command, **kwargs):
            env = kwargs['env']; overlay = Path(command[-1]); config = json.loads(overlay.read_text())[-1]['insert'][-1]['config']
            self.assertEqual(command[:-1], ['fixed-node', str(self.root / 'apps/cli/lib/bin.js'), '--profile',
                                             harness.RC5_PROFILE, '--patch'])
            self.assertEqual(config['runtimeCwd'], str(self.project)); self.assertTrue(overlay.is_relative_to(base))
            self.assertFalse({'PAPERCLIP_API_KEY', 'GATEWAY_CLIENT_TOKEN', 'NODE_OPTIONS', 'PYTHONPATH'} & env.keys())
            self.assertTrue(all(Path(env[key]).is_relative_to(base) for key in ('DSH_HOME', 'HOME', 'DSH_AGENTS_HOME', 'TMPDIR')))
            invocations.append(env['DSH_HOME']); team.save(Path(config['result']), {'stage': config['action']})
        # The default path calls subprocess.run; the PGID opt-in calls
        # subprocess.Popen. Patch both so the same command/env contract is
        # asserted whichever launcher the environment selects.
        class GuardedProcess:
            def __init__(self, command, **kwargs):
                inspect(command, **kwargs)
                self.pid = os.getpid()
                self.returncode = 0

            def communicate(self, timeout=None):
                return (b'', b'')

            def wait(self, timeout=None):
                return 0

            def kill(self):
                pass

        with patch.object(harness.subprocess, 'run', side_effect=inspect), \
                patch.object(harness.subprocess, 'Popen', GuardedProcess), \
                patch.dict(os.environ, {
                'GATEWAY_CLIENT_TOKEN': 'ambient-not-allowed', 'PAPERCLIP_API_KEY': 'ambient-not-allowed'}):
            for action in ('prepare', 'send'):
                value = harness._rc5_cli(base, harness._Rc5Launch(self.root, template, 'provider', digest), 'fixed-node', worker,
                                         [], 'fixed persona', action, timeout=2)
                self.assertEqual(value, {'stage': action})
        self.assertNotEqual(*invocations)


# A process-boundary probe, NOT a DSH model: no HTTP, no external modules. It deliberately
# echoes its inherited credential on both streams, but saves only a one-way digest and key names.
_CHILD = """const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const read = p => JSON.parse(fs.readFileSync(p)), save = (p, v) => fs.writeFileSync(p, JSON.stringify(v));
const c = read(process.argv.at(-1)).at(-1).insert.at(-1).config, token = process.env.GATEWAY_CLIENT_TOKEN || '';
fs.writeSync(1, 'stdout:' + token); fs.writeSync(2, 'stderr:' + token);
save(path.join(path.dirname(c.result), 'witness.json'), {action:c.action, prompt:'prompt' in c, argv:process.argv,
  keys:Object.keys(process.env), digest:crypto.createHash('sha256').update(token).digest('hex')});
if (c.project.probe === 'timeout') setInterval(() => {}, 1000);
else if (c.project.probe === 'failure') process.exit(23);
else if (c.action === 'prepare') {
  const id = read(c.ledger).sessionId || 'session-' + crypto.randomUUID(), dir = path.join(c.sessions, 'fixture', id);
  fs.mkdirSync(dir, {recursive:true}); save(path.join(dir, 'session.v4.jsonl'), {id, agentPreset:'sonetto-worker',
    type:'session', version:4, cwd:c.runtimeCwd}); save(c.result, {stage:'prepared', requestId:c.requestId, sessionId:id});
} else save(c.result, {requestId:c.requestId, sessionId:read(c.ledger).sessionId, calls:[], decision:null, text:'fixture result'});
"""


class DailyGatewayTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory(); self.addCleanup(temp.cleanup); self.root = Path(temp.name).resolve()
        self.project = self.root / 'project'; self.project.mkdir()
        self.actor = self.project / 'actor'; self.actor.mkdir(); self.install = self.root / 'install'
        self.template = self.root / harness.RC5_PROFILE; self.template.mkdir()
        self.desc = self.root / 'descriptor.json'; self.daily = self.root / 'operator-route.json'
        self.secret = 'synthetic-' + uuid.uuid4().hex
        node = os.environ.get('SONETTO_TEST_NODE') or harness.shutil.which('node')
        self.assertTrue(node, 'Node is required for the offline child test'); self.node = Path(node).resolve(strict=True)
        self.provider = 'operator-route'
        self.role = {'effectiveModel': 'worker', 'effectiveReasoning': 'high', 'version': 'v1', 'skills': []}
        self.route = {'provider': self.provider, 'model': 'worker', 'reasoningEffort': 'high'}
        spec = {'api': 'openai-completions', 'baseURL': 'http://127.0.0.1:8765/v1', 'apiKeyEnv': 'GATEWAY_CLIENT_TOKEN',
                'models': [{'id': 'planner'}, {'id': 'worker', 'reasoningEfforts': {'off': None, 'high': 'high'}}]}
        self.rows = [{'id': 'agent-default-model', 'config': {'provider': self.provider, 'model': 'planner'}},
                     {'id': 'llm-pi-ai', 'config': {'providers': {self.provider: spec}}}]
        team.save(self.daily, self.rows)
        for package in ('dsh-sonetto-harness', 'dsh-sonetto-task-recovery'):
            (self.template / 'node_modules' / '@deepseek-ai' / package).mkdir(parents=True)
        for package in ('packages/core/scope', 'packages/llm/llm'):
            (self.install / package).mkdir(parents=True)
        team.save(self.template / 'package.json', {**harness.RC5_MANIFEST, 'imports': {'#other': './untrusted.mjs'}})
        pins = {}
        for rel in (*harness._RC5_PLATFORM_FILES, *harness._RC5_ARTIFACTS):
            p = self.install / rel; p.parent.mkdir(parents=True); p.write_bytes(_CHILD.encode() if rel.endswith('bin.js') else rel.encode())
            pins[rel] = hashlib.sha256(p.read_bytes()).hexdigest()
        plat = tuple(pins.pop(rel) for rel in harness._RC5_PLATFORM_FILES)
        for cm in [patch.object(harness, '_RC5_BUILDS', {sys.platform: plat}),patch.dict(os.environ, {harness.RC5_OPT_IN: str(self.desc), 'GATEWAY_CLIENT_TOKEN': 'wrong-ambient',
                                           'PAPERCLIP_API_KEY': 'wrong-ambient', 'NODE_OPTIONS': 'wrong-ambient'}),
                   patch.object(harness, '_RC5_ARTIFACTS', pins), patch.object(harness, '_rc5_bundles'),
                   patch.object(harness, 'GATEWAY_PATCH', self.daily), patch.object(harness, 'STATE', self.root),
                   patch.object(harness, 'GATEWAY_ENV', self.root / 'never-opened'), patch.object(harness, 'git', return_value='fixture'),
                   patch.object(harness.yaml, 'safe_load', side_effect=json.loads, create=True)]:
            cm.start(); self.addCleanup(cm.stop)
        cm = patch.object(harness.subprocess, 'check_output', return_value=self.secret); self.loader = cm.start(); self.addCleanup(cm.stop)
        self.turn = {'requestId': str(uuid.uuid4()), 'generationRoot': self.project, 'agentId': 'actor', 'runId': 'run',
                     'mode': 'review', 'recheck': lambda: None}

    def descriptor(self, rows=None, **changes):
        p = self.template / 'cordis.patch.yml'; team.save(p, self.rows if rows is None else rows)
        spec = {'installation': str(self.install), 'project': str(self.project), 'profile': str(self.template),
                'profilePatchSha256': hashlib.sha256(p.read_bytes()).hexdigest(), 'provider': self.provider,
                'node': str(self.node), 'credentialMode': 'daily-gateway', **changes}
        team.save(self.desc, {k: v for k, v in spec.items() if v is not None})
        return harness.rc5_launch(self.project)

    def invoke(self, launch):
        return harness._rc5_run(self.actor, launch, self.turn, 'reviewer', 'issue', 'initial', self.project,
                                self.project, self.role, 'test prompt', 'test persona',
                                [{'id': 'project-tools', 'name': str(harness.HERE / 'project-tools.mjs'), 'config': {}}])

    def assert_no_secret_files(self):
        leaked = [str(p.relative_to(self.root)) for p in self.root.rglob('*') if p.is_file() and self.secret.encode() in p.read_bytes()]
        self.assertEqual(leaked, [])

    def test_legacy_route_still_uses_original_loader_and_selection(self):
        self.loader.side_effect = ['0.2.2-rc.3', self.secret]
        selection, models, provider, model, token = harness._rc3_route(self.role)
        self.assertEqual(selection, self.route); self.assertIn(model, models); self.assertEqual(model, 'worker')
        self.assertEqual(provider['apiKeyEnv'], 'GATEWAY_CLIENT_TOKEN'); self.assertEqual(token, self.secret)
        self.assertEqual(self.loader.call_args_list[0].args, (['dsh', '--version'],))
        self.assertEqual(self.loader.call_args_list[1].kwargs, {'text': True, 'stderr': subprocess.DEVNULL, 'timeout': 10})

    def test_yaml_off_and_operator_supplemental_model_retain_their_approved_efforts(self):
        selection, models, provider = harness.gateway_routes()
        models['worker']['reasoningEfforts'] = {False: None, 'high': 'high'}  # PyYAML 1.1 spelling in operator input.
        with patch.object(harness, 'gateway_routes', return_value=(selection, models, provider)):
            approved, _ = self.descriptor().gateway
            self.assertEqual(harness._daily_model(approved, {**self.route, 'reasoningEffort': 'off'})['reasoningEfforts']['off'], None)
        team.save(self.root / 'product-models.json', {'supplemental': ['low']}); rows = deepcopy(self.rows)
        rows[1]['config']['providers'][self.provider]['models'].append({'id': 'supplemental'})
        approved, _ = self.descriptor(rows).gateway
        self.assertEqual(harness._daily_model(approved, {'model': 'supplemental', 'reasoningEffort': 'low'})['id'], 'supplemental')
        with self.assertRaises(harness.RoleModelUnavailable): harness._daily_model(approved, {'model': 'supplemental', 'reasoningEffort': 'high'})

    def test_descriptor_route_mutations_refused_before_loading_auth(self):
        for what in ('same-name-wrong-endpoint', 'other-reference', 'other-provider', 'extra-provider', 'rogue-header',
                     'unknown-model', 'wrong-default-effort', 'fixture-insert', 'other-plugin', 'duplicate-selection'):
            rows = deepcopy(self.rows); providers = rows[1]['config']['providers']; offered = providers[self.provider]
            if what == 'same-name-wrong-endpoint': offered['baseURL'] = 'http://127.0.0.1:8766/v1'
            if what == 'other-reference': offered['apiKeyEnv'] = 'OTHER'
            if what == 'other-provider': rows[0]['config']['provider'] = 'other'
            if what == 'extra-provider': providers['other'] = offered
            if what == 'rogue-header': offered['headers'] = {'Authorization': 'other'}
            if what == 'unknown-model': offered['models'].append({'id': 'absent'})
            if what == 'wrong-default-effort': rows[0]['config']['reasoningEffort'] = 'max'
            if what in ('fixture-insert', 'other-plugin'):
                rows.append({'insert': [{'id': self.provider, 'name': './worker-model.mjs' if what == 'fixture-insert' else './other.mjs'}]})
            if what == 'duplicate-selection': rows.append(rows[0])
            with self.subTest(what=what), self.assertRaises(RuntimeError): self.descriptor(rows)
        (self.template / 'worker-model.mjs').touch()
        with self.assertRaisesRegex(RuntimeError, 'fixture'): self.descriptor()
        self.assertIsNone(self.descriptor(credentialMode=None, node=None).gateway)
        self.loader.assert_not_called(); self.assertFalse((self.actor / 'rc5').exists())

    def test_platform_requires_its_own_complete_artifact_pair(self):
        files = [self.install / rel for rel in harness._RC5_PLATFORM_FILES]
        payload = {platform: tuple(f'{platform}-{i}'.encode() for i in range(2)) for platform in ('linux', 'win32')}
        pins = {k: tuple(hashlib.sha256(b).hexdigest() for b in v) for k, v in payload.items()}
        with patch.object(harness, '_RC5_BUILDS', pins):
            for platform, other in [('linux', 'win32'), ('win32', 'linux')]:
                with patch.object(sys, 'platform', platform):
                    for p, b in zip(files, payload[platform]): p.write_bytes(b)
                    self.assertTrue(self.descriptor().gateway)
                    for i, p in enumerate(files):
                        p.write_bytes(payload[other][i])
                        with self.subTest(platform=platform, mixed=i), self.assertRaisesRegex(RuntimeError, 'fingerprint'): self.descriptor()
                        p.write_bytes(payload[platform][i])
                    with self.assertRaisesRegex(RuntimeError, 'descriptor'): self.descriptor(cliSha256=pins[other][0])
            with patch.object(sys, 'platform', 'other'), self.assertRaisesRegex(RuntimeError, 'Unsupported'): self.descriptor()
        self.loader.assert_not_called()

    def test_operator_node_is_optional_and_cannot_come_from_project(self):
        self.assertEqual(self.descriptor().node, str(self.node)); self.assertIsNone(self.descriptor(node=None).node)
        alias = self.root / self.node.name; alias.symlink_to(self.node)
        self.assertEqual(self.descriptor(node=str(alias)).node, str(self.node))
        local = self.project / self.node.name; local.symlink_to(self.node)
        not_executable = self.root / 'not-a-binary.exe'; not_executable.write_bytes(b'plain text, not a native executable')
        for value in ['relative-node', str(local), str(self.root), str(self.root / 'missing-node'), str(not_executable)]:
            with self.subTest(node=value), self.assertRaisesRegex(RuntimeError, 'absolute executable Node'): self.descriptor(node=value)
        self.loader.assert_not_called()

    def test_frozen_model_effort_and_local_environment_fail_before_intent(self):
        launch = self.descriptor()
        for fields in [{'effectiveModel': 'unlisted'}, {'effectiveReasoning': 'medium'}]:
            with self.subTest(fields=fields), patch.dict(self.role, fields), self.assertRaises(harness.RoleModelUnavailable): self.invoke(launch)
        self.rows[1]['config']['providers'][self.provider]['reasoning'] = 'high'; team.save(self.daily, self.rows)
        with patch.dict(self.role, {'effectiveReasoning': None}), self.assertRaisesRegex(harness.RoleModelUnavailable, 'default'):
            self.invoke(self.descriptor())
        (self.project / '.env').write_text('EXAMPLE=ignored')
        with self.assertRaisesRegex(RuntimeError, 'project environment'): self.invoke(launch)
        self.assertEqual(team.load_optional(self.actor / 'rc5/ledger.json')['operations'], {}); self.loader.assert_not_called()
        self.assertFalse(list((self.actor / 'rc5').glob('process-*')))

    def test_loader_failure_has_no_secret_no_intent_and_same_key_can_retry(self):
        launch = self.descriptor()
        for result in ['', '   ', 'broken\ninside', subprocess.TimeoutExpired('fixture-loader', 1, output=self.secret.encode()),
                       subprocess.CalledProcessError(1, 'fixture-loader', output=self.secret.encode())]:
            self.loader.side_effect = result if isinstance(result, Exception) else None; self.loader.return_value = result
            with self.assertRaisesRegex(RuntimeError, 'credential is unavailable') as caught: self.invoke(launch)
            self.assertNotIn(self.secret, repr(caught.exception)); self.assertIsNone(caught.exception.__context__)
            self.assertEqual(team.load_optional(self.actor / 'rc5/ledger.json')['operations'], {})
        self.assertFalse(list((self.actor / 'rc5').glob('process-*')))
        self.loader.side_effect = None; self.loader.return_value = self.secret
        self.assertEqual(self.invoke(launch)['rc5RequestId'], self.turn['requestId']); self.assert_no_secret_files()

    def test_authorized_child_uses_only_the_named_credential_and_reconcile_never_prompts(self):
        launch = self.descriptor(); receipt = self.invoke(launch); self.assertEqual(receipt['source'], 'real-gateway')
        self.assertEqual(receipt, self.invoke(launch)); self.assertEqual(self.loader.call_count, 2)
        for args, opts in self.loader.call_args_list:
            self.assertEqual(args[0][-1], str(self.root / 'never-opened')); self.assertEqual(opts['env'], {'PATH': os.defpath})
        witnesses = [team.load_optional(p) for p in self.actor.rglob('witness.json')]
        self.assertCountEqual([(w['action'], w['prompt']) for w in witnesses], [('prepare', False), ('send', True), ('reconcile', False)])
        for w in witnesses:
            self.assertEqual(w['digest'], hashlib.sha256(self.secret.encode()).hexdigest()); self.assertIn('GATEWAY_CLIENT_TOKEN', w['keys'])
            self.assertFalse({'PAPERCLIP_API_KEY', 'NODE_OPTIONS', 'HTTP_PROXY'} & set(w['keys']))
            self.assertEqual(Path(w['argv'][0]), self.node); self.assertNotIn(self.secret, ' '.join(w['argv']))
            active = Path(w['argv'][-1]).parent; self.assertNotIn('imports', team.load_optional(active / 'package.json'))
            selection, adapter = team.load_optional(active / 'cordis.patch.yml'); self.assertEqual(selection['config'], self.route)
            selected = adapter['config']['providers'][self.provider]; self.assertEqual(selected['baseURL'], 'http://127.0.0.1:8765/v1')
            self.assertEqual([m['id'] for m in selected['models']], ['worker'])
        self.assertFalse(list(self.actor.rglob('*.log'))); self.assert_no_secret_files()
        with self.assertRaisesRegex(RuntimeError, 'switch gateway'): self.invoke(self.descriptor(credentialMode=None))

    def test_same_provider_without_explicit_authority_runs_fixture_without_credential(self):
        launch = self.descriptor(credentialMode=None)
        with patch.dict(os.environ, {'HTTP_PROXY': 'synthetic-proxy', 'AMBIENT_TEST_SECRET': 'synthetic-secret'}):
            self.assertEqual(self.invoke(launch)['source'], 'isolated-rc5')
        self.loader.assert_not_called(); witnesses = list(self.actor.rglob('witness.json')); self.assertEqual(len(witnesses), 2)
        for p in witnesses:
            observed = team.load_optional(p)
            keys = {key.casefold() for key in observed['keys']}
            self.assertEqual('systemroot' in keys, os.name == 'nt')
            self.assertFalse({'gateway_client_token', 'paperclip_api_key', 'node_options',
                              'http_proxy', 'ambient_test_secret'} & keys)
            self.assertEqual(observed['digest'], hashlib.sha256(b'').hexdigest())
            self.assertEqual((p.parent / 'stdout.log').read_bytes(), b'stdout:'); self.assertEqual((p.parent / 'stderr.log').read_bytes(), b'stderr:')
        self.assert_no_secret_files()

    def test_child_exit_timeout_and_spawn_error_keep_only_fixed_status_fields(self):
        launch = self.descriptor(); old = self.actor / 'old.log'; old.write_bytes(b'old diagnostics are retained')
        for probe, status in [('failure', 23), ('timeout', 'timeout'), ('missing', 'spawn-error')]:
            with self.subTest(probe=probe):
                key = str(uuid.uuid4()); worker = {'requestId': key, 'runtimeCwd': str(self.project), 'route': self.route,
                    'project': {'probe': probe}, 'sessions': str(self.actor / 'sessions')}
                with self.assertRaises(RuntimeError) as caught:
                    harness._rc5_cli(self.actor, launch, str(self.node if probe != 'missing' else self.root / 'no-bin'), worker,
                                     [], '', 'send', timeout=1.5, token=self.secret)
                self.assertNotIn(self.secret, str(caught.exception)); self.assertIsNone(caught.exception.__context__)
                statuses = [team.load_optional(p) for p in self.actor.rglob('exit.json')]
                self.assertIn({'action': 'send', 'requestId': key, 'status': status}, statuses)
        self.assertEqual(len(list(self.actor.rglob('witness.json'))), 2)
        self.assertEqual(list(self.actor.rglob('*.log')), [old]); self.assertEqual(old.read_bytes(), b'old diagnostics are retained')
        self.assert_no_secret_files()


if __name__ == '__main__':
    unittest.main()
