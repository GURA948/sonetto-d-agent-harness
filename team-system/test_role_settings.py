"""Regress role-setting revisions and the freeze before a plan invokes the model."""
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from uuid import uuid4

import live_harness
import live_project
import role_profiles


CATALOG = {'defaultModel': 'flash', 'models': [
    {'id': 'flash', 'reasoningLevels': ['high', 'max'], 'defaultReasoningLevel': 'max'},
    {'id': 'pro', 'reasoningLevels': ['high'], 'defaultReasoningLevel': 'high'},
]}


class RoleSettingsTest(unittest.TestCase):
    def setUp(self):
        root=TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.root=Path(root.name)
        self.route={'actors': {'gura':'gura-id','developer':'developer-id','helper':'helper-id','reviewer':'reviewer-id'}}
        (self.root/'route.json').write_text(json.dumps(self.route))
        catalog=patch.object(live_harness,'model_catalog',return_value=CATALOG)
        catalog.start()
        self.addCleanup(catalog.stop)

    def test_update_is_versioned_idempotent_and_does_not_change_actor(self):
        old=role_profiles.editable_profiles(self.root,role_profiles.read_route(self.root))['developer']
        value={'instructions':'Prompt revision','modelStrategy':'fixed','model':'pro','reasoningLevel':'high'}
        saved=role_profiles.update(self.root,'developer',old['version'],**value)
        self.assertEqual(saved['agentId'],old['agentId'])
        self.assertNotEqual(saved['version'],old['version'])
        self.assertEqual(role_profiles.update(self.root,'developer',old['version'],**value),saved)
        with self.assertRaisesRegex(ValueError,'role_version_conflict'):
            role_profiles.update(self.root,'developer',old['version'],**{**value,'instructions':'Different edit'})
        with self.assertRaisesRegex(ValueError,'role_model_unavailable'):
            role_profiles.update(self.root,'developer',saved['version'],**{**value,'reasoningLevel':'max'})
        self.assertEqual(role_profiles.editable_profiles(self.root,role_profiles.read_route(self.root))['developer'],saved)

    def test_gura_can_only_choose_models_supporting_the_saved_effort(self):
        profile={'modelStrategy':'gura','model':'','reasoningLevel':'max'}
        self.assertEqual(role_profiles.eligible_models(profile,CATALOG),['flash'])
        with self.assertRaisesRegex(RuntimeError,'outside the role policy'):
            role_profiles.freeze(profile,CATALOG,'pro')
        self.assertEqual(role_profiles.freeze(profile,CATALOG,'flash')['effectiveReasoning'],'max')
        inherited={**profile,'modelStrategy':'inherit','reasoningLevel':None}
        picked=role_profiles.freeze(inherited,CATALOG)
        self.assertEqual((picked['effectiveModel'],picked['effectiveReasoning']),('flash','max'))

    def test_member_skills_default_empty_and_frozen_assignment_survives_unmount(self):
        route = role_profiles.read_route(self.root)
        profiles = role_profiles.editable_profiles(self.root, route)
        self.assertTrue(all(profile['skills'] == [] for profile in profiles.values()))
        skill = {'name': 'verify-result', 'description': 'Verify the result', 'version': str(uuid4()),
                 'scope': 'project', 'content': 'Check the output independently.'}
        fields = {'instructions': 'Keep the role prompt', 'modelStrategy': 'fixed',
                  'model': 'pro', 'reasoningLevel': 'high'}
        old = profiles['developer']
        saved = role_profiles.update(self.root, 'developer', old['version'], skills=[skill], **fields)
        self.assertNotEqual(saved['version'], old['version'])
        self.assertEqual(role_profiles.update(self.root, 'developer', old['version'], skills=[skill], **fields), saved)
        with self.assertRaisesRegex(ValueError, 'role_version_conflict'):
            role_profiles.update(self.root, 'developer', old['version'], skills=[], **fields)
        edited = role_profiles.update(self.root, 'developer', saved['version'],
                                      **{**fields, 'instructions': 'Legacy edit preserves Skills'})
        self.assertEqual(edited['skills'], [skill])
        frozen = live_project.freeze_product_roles(self.root, route, 'initial')
        resume = role_profiles.update(self.root, 'developer', edited['version'], skills=[], **fields)
        self.assertEqual(resume['skills'], [])
        self.assertEqual(resume['agentId'], old['agentId'])
        self.assertEqual(live_project.freeze_product_roles(self.root, route, 'initial'), frozen)
        self.assertEqual(frozen['roles']['developer']['skills'], [skill])
        self.assertEqual(frozen['roles']['reviewer']['skills'], [])
        next_plan = live_project.freeze_product_roles(self.root, route, 'day')
        self.assertEqual(next_plan['roles']['developer']['skills'], [])

    def test_planning_retry_keeps_catalog_and_role_revision(self):
        (self.root/'product-task.json').write_text(json.dumps({'brief':'Synthetic brief'}))
        route=role_profiles.read_route(self.root)
        with patch.object(live_project,'turn',side_effect=RuntimeError('simulated model discontinuity')):
            with self.assertRaisesRegex(RuntimeError,'discontinuity'):
                live_project.manage(self.root,route,'issue','initial')
            path=self.root/'role-planning-initial.json'
            before=json.loads(path.read_text())
            old=before['roles']['reviewer']
            role_profiles.update(self.root,'reviewer',old['version'],instructions='new',
                                 modelStrategy='gura',model=None,reasoningLevel='max')
            with self.assertRaisesRegex(RuntimeError,'discontinuity'):
                live_project.manage(self.root,route,'issue','initial')
            self.assertEqual(json.loads(path.read_text()),before)


if __name__=='__main__':
    unittest.main()
