from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Barrier
import unittest
from unittest.mock import patch
from uuid import uuid4

from team import git, save
import parallel_delivery
import work_item_git


class WorkItemGitTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.repo = self.root / 'repository'
        self.repo.mkdir()
        git(self.repo, 'init', '-b', 'main')
        git(self.repo, 'config', 'user.name', 'Gura Test')
        git(self.repo, 'config', 'user.email', 'test@localhost')
        (self.repo / 'README.md').write_text('base\n')
        git(self.repo, 'add', 'README.md')
        git(self.repo, 'commit', '-m', 'base')
        self.base = git(self.repo, 'rev-parse', 'HEAD')

    def checkout(self, issue):
        workspace = self.root / 'worktrees' / issue
        work_item_git.provision(self.repo, workspace, 'employee/' + issue, self.base)
        return workspace

    def test_two_work_items_can_commit_and_retry_without_cross_writes(self):
        ids = [str(uuid4()), str(uuid4())]
        barrier = Barrier(2)

        def work(pair):
            issue, filename = pair
            workspace = self.checkout(issue)
            barrier.wait(timeout=15)
            self.assertFalse((workspace / 'other.txt').exists())
            (workspace / filename).write_text(issue + '\n')
            marker = [f'Paperclip issue: {issue}']
            sha = work_item_git.seal(workspace, self.base, [filename], 'Isolated contribution', marker)
            self.checkout(issue)
            self.assertEqual(work_item_git.seal(workspace, self.base, [filename], 'Isolated contribution', marker), sha)
            self.assertEqual(git(workspace, 'diff', '--name-only', self.base, sha), filename)
            return sha

        with ThreadPoolExecutor(max_workers=2) as pool:
            shas = list(pool.map(work, zip(ids, ('one.txt', 'two.txt'))))
        self.assertEqual(len(set(shas)), 2)
        self.assertEqual(git(self.repo, 'rev-parse', 'HEAD'), self.base)
        self.assertEqual(git(self.repo, 'status', '--porcelain'), '')

    def test_rejects_sibling_changes_and_a_replayed_commit_with_wrong_owner(self):
        work = self.checkout('first')
        (work / 'own.txt').write_text('one\n')
        (work / 'other.txt').write_text('must not stage\n')
        with self.assertRaisesRegex(RuntimeError, 'outside its authorized scope'):
            work_item_git.seal(work, self.base, ['own.txt'], 'local', ['Paperclip issue: one'])
        self.assertEqual(git(work, 'diff', '--cached', '--name-only'), '')
        (work / 'other.txt').unlink()
        work_item_git.seal(work, self.base, ['own.txt'], 'local', ['Paperclip issue: one'])
        with self.assertRaisesRegex(RuntimeError, 'clean scoped commit'):
            work_item_git.seal(work, self.base, ['own.txt'], 'local', ['Paperclip issue: two'])

    def test_integrated_review_sha_contains_only_selected_usage_revision(self):
        primary, usage = (str(uuid4()), str(uuid4()))
        main = self.checkout(primary)
        extra = self.checkout(usage)
        (main/'focus_summary.py').write_text('print("CLI")\n')
        (extra/'USAGE.md').write_text('CSV input is local.\n')
        core = work_item_git.seal(main,self.base,['focus_summary.py'],'main',[f'Paperclip issue: {primary}'])
        sha = work_item_git.seal(extra,self.base,['USAGE.md'],'usage',[f'Paperclip issue: {usage}'])
        save(self.root/'parallel-contribution.json',{'issue':usage,'revision':2})
        save(self.root/f'contribution-{usage}.json',{'issueId':usage,'sha':sha,'revision':2})
        with patch('team.http',return_value={'status':'done'}):
            candidate, receipt = parallel_delivery.integrate(self.root,main,core,self.base)
            self.assertEqual(parallel_delivery.integrate(self.root,main,core,self.base),(candidate,receipt))
        self.assertEqual(git(main,'rev-list','--parents','-n','1',candidate).split(),[candidate,core,sha])
        self.assertEqual(parallel_delivery.usage(self.repo,candidate),'CSV input is local.\n')
        self.assertEqual(git(self.repo,'rev-parse','main'),self.base)

    def test_rejects_symbolic_link_output(self):
        work = self.checkout('first')
        (work / 'own.txt').symlink_to('README.md')
        with self.assertRaisesRegex(RuntimeError, 'regular file'):
            work_item_git.seal(work, self.base, ['own.txt'], 'local', ['Paperclip issue: one'])


if __name__ == '__main__':
    unittest.main()
