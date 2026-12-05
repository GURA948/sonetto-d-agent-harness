import unittest
from unittest.mock import patch
from pathlib import Path

import live_project
import team

import gura_profiles


class GuraProfilesTest(unittest.TestCase):
    def test_profiles_have_independent_allowlists(self):
        profiles = {name: gura_profiles.load(name) for name in gura_profiles.ROLES.values()}
        self.assertEqual(len({profile['version'] for profile in profiles.values()}), 5)
        self.assertEqual(set(profiles['lead']['skills']), {'product-discovery'})
        self.assertEqual(set(profiles['qa']['skills']), {'verify-evidence'})
        self.assertIn('root-cause-debugging', profiles['developer']['skills'])
        profiles['lead']['skills'].clear()
        self.assertIn('product-discovery', profiles['analyst']['skills'])
        self.assertIn('product-discovery', gura_profiles.load('lead')['skills'])

    def test_member_dispatch_is_rejected_before_paperclip_write(self):
        route = {'actors': {'gura': 'lead-id'}}
        with patch.multiple(team, KEY='member-key', AGENT='member-id', RUN='run-id'):
            with patch.object(live_project, 'http') as request:
                with self.assertRaises(PermissionError):
                    live_project.dispatch(Path('/unused'), route, 'implement', 'initial', 'developer')
                with self.assertRaises(PermissionError):
                    live_project.dispatch(Path('/unused'), route, 'plan', 'initial', 'gura')
                request.assert_not_called()

    def test_profile_id_cannot_be_used_to_read_a_path(self):
        with self.assertRaisesRegex(ValueError, 'unknown_gura_role'):
            gura_profiles.load('../common')


if __name__ == '__main__':
    unittest.main()
