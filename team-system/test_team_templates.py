"""Exercise the actual product adapter HTTP service and its project persistence."""
from concurrent.futures import ThreadPoolExecutor
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import threading
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen
import uuid

import live_harness
import live_project
import product_adapter
import role_profiles
import team


CATALOG = {'defaultModel': 'flash', 'models': [
    {'id': 'flash', 'reasoningLevels': ['high'], 'defaultReasoningLevel': 'high'},
]}


class TemplatesTest(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.state = Path(directory.name)
        self.project = 'synthetic'
        self.token = 'a' * 64
        self.binding = {'sessionId': 'sonetto', 'guraSessionId': 'gura', 'workspaceId': 'workspace'}
        self.agents = {}
        self.created = []
        self.lists = {}
        self.fault = None
        self.issues = []
        for context in (patch.object(team, 'STATE', self.state), patch.object(team, 'http', side_effect=self.native),
                        patch.object(live_project, 'prepare_repository', return_value='a' * 40),
                        patch.object(live_harness, 'model_catalog', return_value=CATALOG)):
            context.start()
            self.addCleanup(context.stop)
        self.start_server()
        self.addCleanup(self.stop_server)

    def start_server(self):
        self.server = ThreadingHTTPServer(('127.0.0.1', 0), product_adapter.API)
        self.server.authorization = ('Bearer ' + self.token).encode()
        self.server.seed_review = False
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def stop_server(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(3)

    def native(self, path, data=None, method=None, agent=True):
        if path.startswith('/agents/'):
            return self.agents[path.split('/')[-1]]
        if path.endswith('/issues'):
            return self.issues
        rows = self.lists.setdefault(path, [])
        if data is None:
            return rows.copy()
        row = {'id': str(uuid.uuid4()), **data}
        rows.append(row)
        if path.endswith('/agents'):
            self.agents[row['id']] = row
            self.created.append(data['name'])
            if data['name'] == self.fault:
                self.fault = None
                raise TimeoutError('Paperclip committed before the connection dropped')
        return row

    def call(self, path, method='GET', payload=None, token=None, project=None):
        return self.request('/v1/projects/' + (project or self.project) + path, method, payload, token)

    def request(self, path, method, payload, token):
        req = Request(f'http://127.0.0.1:{self.server.server_port}{path}',
                      method=method, data=json.dumps(payload).encode() if payload is not None else None,
                      headers={'Authorization': 'Bearer ' + (self.token if token is None else token),
                               'Content-Type': 'application/json'})
        try:
            with urlopen(req, timeout=5) as response:
                return response.status, json.load(response)
        except HTTPError as response:
            with response:
                return response.code, json.load(response)

    def directory(self):
        code, directory = self.global_call()
        self.assertEqual(code, 200)
        self.assertEqual(set(directory), {'templates'})
        return {row['id']: row for row in directory['templates']}

    def global_call(self, path='', method='GET', payload=None, token=None):
        return self.request('/v1/team/templates' + path, method, payload, token)

    def test_member_skill_configuration_is_per_project_and_hides_contents(self):
        code, settings = self.call('/role-settings')
        self.assertEqual(code, 200)
        self.assertTrue(settings['supportsRoleSkills'])
        self.assertTrue(all(role['skills'] == [] for role in settings['roles']))
        self.assertEqual(self.call('', 'PUT', self.binding)[0], 200)
        self.assertEqual(self.call('', 'PUT', self.binding, project='another')[0], 200)
        role = next(row for row in settings['roles'] if row['code'] == 'developer')
        skill = {'name': 'member-check', 'description': 'Validate the result', 'version': str(uuid.uuid4()),
                 'scope': 'gura', 'content': 'Private fixture body. Inspect the candidate.'}
        mutation = {'expectedVersion': role['version'], 'instructions': 'Independently check the candidate',
                    'modelStrategy': 'inherit', 'model': None, 'reasoningLevel': None, 'skills': [skill]}
        self.assertEqual(self.call('/role-settings/developer', 'PUT', mutation, token='wrong')[0], 401)
        self.assertEqual(self.call('/role-settings/developer', 'PUT', {**mutation, 'skills': [skill, skill]})[0], 400)
        status, saved = self.call('/role-settings/developer', 'PUT', mutation)
        self.assertEqual(status, 200)
        self.assertEqual(saved['skills'], [{key: value for key, value in skill.items() if key != 'content'}])
        self.assertEqual(self.call('/role-settings/developer', 'PUT', mutation), (200, saved))
        roles = self.call('/role-settings')[1]['roles']
        self.assertEqual(next(row for row in roles if row['code'] == 'developer'), saved)
        self.assertTrue(all(row['skills'] == [] for row in roles if row['code'] != 'developer'))
        self.assertTrue(all(row['skills'] == [] for row in self.call('/role-settings', project='another')[1]['roles']))
        self.assertEqual(self.call('/role-settings/developer', 'PUT', {**mutation, 'skills': []}),
                         (409, {'error': 'role_version_conflict'}))
        status, cleared = self.call('/role-settings/developer', 'PUT',
                                    {**mutation, 'expectedVersion': saved['version'], 'skills': []})
        self.assertEqual(status, 200)
        self.assertEqual(cleared['skills'], [])
        self.assertEqual(cleared['instructions'], mutation['instructions'])

    def test_global_crud_idempotency_and_compare_and_set(self):
        self.assertEqual(self.global_call(token='wrong'), (401, {'error': 'unauthorized'}))
        initial = self.directory()
        self.assertEqual(list(initial), ['dev', 'video'])
        self.assertTrue(all(row['builtin'] and len(row['roles']) == 3 for row in initial.values()))
        self.assertTrue(all(role['preset'] is True for row in initial.values() for role in row['roles']))
        self.assertEqual(self.global_call('/dev'), (200, initial['dev']))
        self.assertFalse((self.state / 'projects').exists())
        create = {'requestId': str(uuid.uuid4()), 'name': '自己的小组', 'description': '真实用途'}
        with ThreadPoolExecutor(2) as pool:
            both = list(pool.map(lambda _: self.global_call('', 'POST', create), range(2)))
        self.assertEqual(both[0], both[1])
        self.assertEqual(both[0][0], 201)
        saved = both[0][1]
        self.assertEqual(saved['roles'], [])
        self.assertFalse(saved['builtin'])
        self.assertEqual(self.global_call('', 'POST', {**create, 'name': 'Other'}),
                         (409, {'error': 'team_request_id_conflict'}))
        roles = f"/{saved['id']}/roles"
        row = {'requestId': str(uuid.uuid4()), 'code': 'custom-reviewer', 'name': '审查',
               'purpose': '复核', 'instruction': '初版', 'toolTemplate': 'review', 'model': 'gateway-default'}
        created = self.global_call(roles, 'POST', row)
        self.assertEqual(created[0], 201)
        self.assertEqual(created[1]['modelStrategy'], 'inherit')
        self.assertEqual(created[1]['model'], None)
        self.assertIs(created[1]['preset'], False)
        self.assertEqual(self.global_call(roles, 'POST', row), created)
        self.assertEqual(self.global_call(roles, 'POST', {**row, 'instruction': 'Other'}),
                         (409, {'error': 'team_request_id_conflict'}))
        self.assertEqual(self.global_call(roles, 'POST', {**row, 'requestId': str(uuid.uuid4())}),
                         (409, {'error': 'role_code_conflict'}))
        self.assertEqual(self.global_call('/missing/roles', 'POST', {**row, 'requestId': str(uuid.uuid4())}),
                         (404, {'error': 'team_template_not_found'}))
        before = self.directory()[saved['id']]
        self.assertNotEqual(before['version'], saved['version'])
        edit = {'expectedVersion': before['version'], 'instructions': '  新版  ', 'modelStrategy': 'fixed',
                'model': 'flash', 'reasoningLevel': 'high'}
        path = roles + '/' + row['code']
        for fields, error in [({'reasoningLevel': 'unsupported'}, 'role_model_unavailable'),
                              ({'model': 'not-configured'}, 'role_model_unavailable'),
                              ({'modelStrategy': 'inherit'}, 'invalid_role_settings'),
                              ({'modelStrategy': 'gura', 'model': None}, 'invalid_role_settings')]:
            self.assertEqual(self.global_call(path, 'PUT', {**edit, **fields}), (400, {'error': error}))
            self.assertEqual(self.directory()[saved['id']], before)
        with ThreadPoolExecutor(2) as pool:
            changes = list(pool.map(lambda _: self.global_call(path, 'PUT', edit), range(2)))
        self.assertEqual(sorted(result[0] for result in changes), [200, 409])
        edited = next(result[1] for result in changes if result[0] == 200)
        self.assertNotEqual(edited['version'], before['version'])
        self.assertEqual(edited['roles'][0]['instructions'], '  新版  ')
        self.assertEqual(edited['roles'][0]['reasoningLevel'], 'high')
        self.assertIs(edited['roles'][0]['preset'], False)
        self.assertEqual(self.global_call(path, 'PUT', edit), (409, {'error': 'team_template_version_conflict'}))
        self.assertEqual(self.directory()[saved['id']], edited)
        gura = {**edit, 'expectedVersion': edited['version'], 'instructions': '',
                'modelStrategy': 'gura', 'model': None, 'reasoningLevel': None}
        self.assertEqual(self.global_call(path, 'PUT', gura)[1]['roles'][0]['modelStrategy'], 'gura')
        self.stop_server()
        self.start_server()
        self.assertEqual(self.directory()[saved['id']]['roles'][0]['modelStrategy'], 'gura')
        self.assertEqual(self.global_call(roles, 'POST', row), created)
        self.assertEqual(self.global_call('', 'POST', create), (201, saved))
        self.assertFalse((self.state / 'projects').exists())

    def test_default_preset_uses_the_existing_template_version_and_survives_restart(self):
        initial = self.directory()['dev']
        self.assertNotIn('defaultPreset', initial)
        create = {'requestId': str(uuid.uuid4()), 'name': 'Preset fixture', 'description': '',
                  'defaultPreset': 'minimal'}
        status, issued = self.global_call('', 'POST', create)
        self.assertEqual(status, 201)
        self.assertEqual(issued['defaultPreset'], 'minimal')
        path = '/' + issued['id']
        self.assertEqual(self.global_call('', 'POST', create), (201, issued))
        self.assertEqual(self.global_call('', 'POST', {**create, 'defaultPreset': 'standard'}),
                         (409, {'error': 'team_request_id_conflict'}))
        update = {'expectedVersion': issued['version'], 'defaultPreset': 'standard'}
        self.assertEqual(self.global_call(path, 'PUT', update, token='wrong'), (401, {'error': 'unauthorized'}))
        self.assertEqual(self.global_call(path, 'PUT', {**update, 'defaultPreset': ''}),
                         (400, {'error': 'invalid_role_settings'}))
        with ThreadPoolExecutor(2) as pool:
            results = list(pool.map(lambda _index: self.global_call(path, 'PUT', update), range(2)))
        self.assertEqual(sorted(code for code, _body in results), [200, 409])
        edited = next(body for code, body in results if code == 200)
        self.assertNotEqual(edited['version'], issued['version'])
        self.assertEqual(edited['defaultPreset'], 'standard')
        self.stop_server()
        self.start_server()
        self.assertEqual(self.global_call(path), (200, edited))
        self.assertEqual(self.global_call(path, 'PUT', update), (409, {'error': 'team_template_version_conflict'}))
        cleared_status, cleared = self.global_call(path, 'PUT', {'expectedVersion': edited['version'], 'defaultPreset': None})
        self.assertEqual(cleared_status, 200)
        self.assertNotIn('defaultPreset', cleared)
        self.assertNotEqual(cleared['version'], edited['version'])
        self.assertEqual(self.global_call('/dev'), (200, initial))

    def test_new_project_copy_matches_original_snapshot_and_isolated_from_template_edits(self):
        dev = self.directory()['dev']
        self.assertEqual(self.call('', 'PUT', self.binding)[0], 200)
        before = (self.call('/roles'), self.call('/role-settings'))
        self.assertEqual(self.call('/template', 'PUT', {'templateId': 'dev'}), (404, {'error': 'not_found'}))
        self.assertEqual(self.call('/templates'), (404, {'error': 'not_found'}))

        seed = {**self.binding, 'templateRoles': dev['roles']}
        self.fault = 'dev-reviewer'
        self.assertEqual(self.call('', 'PUT', seed, project='fresh'), (503, {'error': 'operation_incomplete'}))
        self.assertEqual(self.call('/roles', project='fresh'), (404, {'error': 'project_not_bound'}))
        role_edit = {'expectedVersion': dev['version'], 'instructions': 'Updated template',
                     'modelStrategy': 'fixed', 'model': 'flash', 'reasoningLevel': 'high'}
        edited = self.global_call('/dev/roles/dev-reviewer', 'PUT', role_edit)[1]
        self.assertEqual(self.call('', 'PUT', {**seed, 'templateRoles': edited['roles']}, project='fresh'),
                         (409, {'error': 'project_template_creation_conflict'}))
        self.assertEqual(self.call('', 'PUT', seed, project='fresh')[0], 200)
        self.assertEqual(self.created.count('dev-reviewer'), 1)
        old = self.call('/role-settings', project='fresh')[1]
        original = next(role for role in old['roles'] if role['code'] == 'dev-reviewer')
        self.assertEqual(original['instructions'], dev['roles'][-1]['instructions'])
        self.assertEqual(original['modelStrategy'], 'inherit')
        self.assertEqual(self.call('', 'PUT', {**seed, 'templateRoles': edited['roles']}, project='newer')[0], 200)
        newer = self.call('/role-settings', project='newer')[1]
        updated = next(role for role in newer['roles'] if role['code'] == 'dev-reviewer')
        self.assertNotEqual(original['employeeId'], updated['employeeId'])
        self.assertEqual(updated['instructions'], 'Updated template')
        self.assertEqual((updated['model'], updated['reasoningLevel']), ('flash', 'high'))
        self.assertEqual(self.call('/role-settings', project='fresh')[1], old)
        self.assertEqual((self.call('/roles'), self.call('/role-settings')), before)
        self.assertEqual(self.call('', 'PUT', seed, project='fresh')[0], 200)
        self.assertEqual(self.call('/role-settings', project='fresh')[1], old)

    def test_delete_is_persistent_and_preserves_frozen_roles_and_create_receipts(self):
        initial = self.directory()
        protected = (409, {'error': 'builtin_protected'})
        for path in ('/dev', '/dev/roles/dev-reviewer', '/video', '/video/roles/video-editor'):
            self.assertEqual(self.global_call(path, 'DELETE'), protected)
        self.assertEqual(self.directory(), initial)
        create = {'requestId': str(uuid.uuid4()), 'name': 'Custom group', 'description': ''}
        created = self.global_call('', 'POST', create)
        template_id = created[1]['id']
        path = '/' + template_id
        roles = path + '/roles'
        row = {'requestId': str(uuid.uuid4()), 'code': 'custom-reviewer', 'name': 'Reviewer',
               'purpose': 'Review releases', 'instruction': 'Verify the SHA.',
               'toolTemplate': 'review', 'model': 'gateway-default'}
        added = self.global_call(roles, 'POST', row)
        self.assertEqual(added[0], 201)
        snapshot = self.directory()[template_id]
        self.assertEqual(self.call('', 'PUT', {**self.binding, 'templateRoles': snapshot['roles']})[0], 200)
        frozen = self.call('/role-settings')
        role_path = roles + '/custom-reviewer'
        self.assertEqual(self.global_call(role_path, 'DELETE', token='wrong'), (401, {'error': 'unauthorized'}))
        self.assertEqual(self.global_call(role_path, 'DELETE', {}), (400, {'error': 'invalid_body'}))
        self.assertEqual(self.global_call(role_path, 'DELETE'),
                         (200, {'deleted': True, 'templateId': template_id, 'code': row['code']}))
        self.assertEqual(self.global_call(role_path, 'DELETE'), (404, {'error': 'team_role_not_found'}))
        self.assertEqual(self.global_call(roles, 'POST', row), added)
        self.assertNotEqual(self.directory()[template_id]['version'], snapshot['version'])
        self.assertEqual(self.directory()[template_id]['roles'], [])
        self.assertEqual(self.global_call(roles, 'POST', {**row, 'requestId': str(uuid.uuid4())})[0], 201)
        status, custom = self.global_call('/dev/roles', 'POST', {**row, 'requestId': str(uuid.uuid4())})
        self.assertEqual(status, 201)
        self.assertIs(custom['preset'], False)
        self.assertEqual(self.directory()['dev']['roles'][-1], custom)
        self.assertEqual(self.global_call('/dev/roles/custom-reviewer', 'DELETE')[0], 200)
        self.assertEqual(self.global_call(path, 'DELETE'), (200, {'deleted': True, 'templateId': template_id}))
        self.stop_server()
        self.start_server()
        self.assertEqual(self.global_call(path, 'GET'), (404, {'error': 'team_template_not_found'}))
        self.assertEqual(self.global_call('', 'POST', create), created)
        self.assertNotIn(template_id, self.directory())
        self.assertEqual(self.call('/role-settings'), frozen)


if __name__ == '__main__':
    unittest.main()
