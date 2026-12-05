from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from uuid import uuid4

import peer_wakeup
import team


class PeerWakeTest(unittest.TestCase):
    def test_only_matching_directed_wait_resumes_and_replay_never_patches_twice(self):
        origin, target, agent = (str(uuid4()) for _ in range(3))
        route = {'company':'company', 'project':'project', 'actors':{'developer':agent}}
        common = {'companyId':'company', 'projectId':'project', 'parentId':'plan', 'blockedBy':[]}
        source = {**common, 'status':'done'}
        item = {**common, 'status':'blocked', 'assigneeAgentId':agent,
                'unblockDescriptor':{'owner':{'agentId':agent}, 'action':'Unrelated review'}}
        patches = []

        def request(path, data=None, method=None, agent=False):
            if path == '/issues/'+origin:
                return source
            self.assertEqual(path, '/issues/'+target)
            if data:
                patches.append(data)
                item.update(status='todo')
            return item

        with TemporaryDirectory() as directory, patch.object(team, 'http', side_effect=request):
            root = Path(directory)
            team.save(root / f'peer-wait-{target}.json', {'agentId':agent})
            self.assertIsNone(peer_wakeup.dispatch(root,route,'plan','message',target,origin))
            item['unblockDescriptor']['action'] = peer_wakeup.WAIT_ACTION
            self.assertEqual(peer_wakeup.dispatch(root,route,'plan','message',target,origin),'dispatched')
            self.assertEqual(peer_wakeup.dispatch(root,route,'plan','message',target,origin),'dispatched')
            self.assertEqual(len(patches),1)
            source['projectId'] = 'different'
            self.assertEqual(peer_wakeup.dispatch(root,route,'plan','message',target,origin),'discarded')


if __name__ == '__main__':
    unittest.main()
