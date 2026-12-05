"""P4 admission contracts: thresholds, work classes, dispatch gate, JS parity."""
from __future__ import annotations

import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import resource_guardian_admission as admission  # noqa: E402

HERE = Path(__file__).resolve().parent
PLUGIN = HERE.parent / 'harness' / 'plugins' / 'sonetto-resource-guardian' / 'guardian.mjs'
MEM_OK = 'MemTotal: 1000000 kB\nMemAvailable: 500000 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n'
MEM_EMERGENCY = 'MemTotal: 1000000 kB\nMemAvailable: 40000 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n'
MOUNTINFO = '36 25 8:1 / / rw - ext4 root rw\n'


class Stats:
    def __init__(self, blocks, free, available):
        self.f_blocks = blocks
        self.f_bfree = free
        self.f_bavail = available


class FakeIo:
    def __init__(self, *, platform='linux', meminfo=MEM_OK, mountinfo=MOUNTINFO,
                 blocks=1000, free=500, available=500):
        self._platform = platform
        self.meminfo = meminfo
        self.mountinfo = mountinfo
        self.stats = Stats(blocks, free, available)

    def platform(self):
        return self._platform

    def read_file(self, path):
        if Path(path).name == 'meminfo':
            return self.meminfo
        if Path(path).name == 'mountinfo':
            return self.mountinfo
        raise FileNotFoundError(path)

    def statvfs(self, path):
        return self.stats

    def now(self):
        return 0


class AdmissionTest(unittest.TestCase):
    def test_thresholds_match_the_plugin_bands(self):
        self.assertEqual(admission.level_usage(0.8), 'warn')
        self.assertEqual(admission.level_usage(0.9), 'severe')
        self.assertEqual(admission.level_usage(0.95), 'emergency')
        self.assertEqual(admission.level_usage(0.7999), 'ok')
        self.assertEqual(admission.level_available(0.2), 'ok')
        self.assertEqual(admission.level_available(0.1999), 'warn')
        self.assertEqual(admission.level_available(0.05), 'severe')
        self.assertEqual(admission.level_available(0.0499), 'emergency')
        self.assertEqual(admission.level_usage(float('nan')), 'unknown')

    def test_work_classes(self):
        self.assertEqual(admission.class_for_kind('plan'), 'large')
        self.assertEqual(admission.class_for_kind('implement'), 'large')
        self.assertEqual(admission.class_for_kind('review'), 'necessary')
        self.assertEqual(admission.class_for_kind('usage'), 'necessary')
        self.assertEqual(admission.class_for_kind('something-new'), 'necessary')

    def test_disk_pressure_blocks_only_the_right_classes(self):
        decision = admission.evaluate(io=FakeIo(blocks=1000, free=40, available=20))
        self.assertEqual(decision['level'], 'emergency')
        self.assertFalse(decision['allowLarge'])
        self.assertFalse(decision['allowNonEssential'])
        self.assertTrue(decision['allowNecessary'])
        with self.assertRaises(admission.AdmissionDenied) as large:
            admission.require_dispatch(Path('/tmp'), 'large', io=FakeIo(blocks=1000, free=40, available=20))
        self.assertEqual(large.exception.work_class, 'large')
        admission.require_dispatch(Path('/tmp'), 'necessary', io=FakeIo(blocks=1000, free=40, available=20))

    def test_warn_allows_large_work(self):
        decision = admission.evaluate(io=FakeIo(blocks=1000, free=199, available=199))
        self.assertEqual(decision['level'], 'warn')
        self.assertTrue(decision['allowLarge'])
        admission.require_dispatch(Path('/tmp'), 'large', io=FakeIo(blocks=1000, free=199, available=199))

    def test_unknown_or_non_linux_blocks_large_but_allows_necessary(self):
        cases = [(FakeIo(platform='win32'), ('/',)),
                 (FakeIo(mountinfo=''), ('/data',))]
        for io, mounts in cases:
            decision = admission.evaluate(io=io, mounts=mounts)
            self.assertFalse(decision['allowLarge'])
            self.assertTrue(decision['allowNecessary'])
            with self.assertRaises(admission.AdmissionDenied):
                admission.require_dispatch(Path('/tmp'), 'large', io=io, mounts=mounts)

    def test_missing_mount_is_unknown_not_healthy(self):
        io = FakeIo()
        io.mountinfo = ''
        decision = admission.evaluate(io=io, mounts=('/data',))
        self.assertEqual(decision['level'], 'unknown')
        self.assertFalse(decision['allowLarge'])

    def test_dispatch_samples_workspace_and_shared_repository_without_mount_table(self):
        class WorkspaceIo(FakeIo):
            def __init__(self, pressure_path):
                super().__init__(mountinfo='')
                self.pressure_path = pressure_path
                self.sampled = []

            def statvfs(self, path):
                physical = Path(path).resolve(strict=True)
                self.sampled.append(physical)
                if physical == self.pressure_path:
                    return Stats(1000, 10, 10)
                return self.stats

        with tempfile.TemporaryDirectory() as temporary:
            base = Path(temporary)
            scope, repository = base / 'generation', base / 'shared-repo'
            scope.mkdir()
            repository.mkdir()
            (scope / 'repository').symlink_to(repository, target_is_directory=True)
            for path in (scope, repository):
                with self.subTest(path=path):
                    io = WorkspaceIo(path)
                    with self.assertRaises(admission.AdmissionDenied) as rejected:
                        admission.require_dispatch(scope, 'large', io=io)
                    self.assertEqual(rejected.exception.decision['level'], 'emergency')
                    self.assertEqual(io.sampled, [Path('/'), scope, repository])
            io = WorkspaceIo(None)
            self.assertEqual(admission.require_dispatch(scope, 'large', io=io)['level'], 'ok')
            repository.rmdir()
            io = WorkspaceIo(None)
            self.assertEqual(admission.require_dispatch(scope, 'necessary', io=io)['level'], 'unknown')
            with self.assertRaises(admission.AdmissionDenied):
                admission.require_dispatch(scope, 'large', io=io)
            (scope / 'repository').unlink()
            self.assertEqual(admission.require_dispatch(scope, 'large', io=io)['level'], 'ok')

    def test_proc_root_reads_real_meminfo_and_mountinfo_files(self):
        class RealIo:
            @staticmethod
            def platform():
                return 'linux'

            @staticmethod
            def read_file(path):
                return Path(path).read_text(encoding='utf-8')

            @staticmethod
            def statvfs(path):
                return Stats(1000, 500, 500)

            @staticmethod
            def now():
                return 0

        with tempfile.TemporaryDirectory() as temporary:
            proc = Path(temporary)
            (proc / 'meminfo').write_text(
                'MemTotal: 1000000 kB\nMemAvailable: 80000 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n',
                encoding='utf-8')
            (proc / 'self').mkdir()
            (proc / 'self' / 'mountinfo').write_text(MOUNTINFO, encoding='utf-8')
            decision = admission.evaluate(io=RealIo(), proc_root=str(proc))
            self.assertEqual(decision['level'], 'severe')
            self.assertFalse(decision['allowLarge'])
            self.assertTrue(decision['allowNonEssential'])
            self.assertTrue(decision['allowNecessary'])

    def test_dispatch_hook_is_present_and_guarded(self):
        source = (HERE / 'live_project.py').read_text(encoding='utf-8')
        self.assertIn("SONETTO_GUARDIAN_ADMISSION", source)
        self.assertIn('require_dispatch(root, class_for_kind(kind))', source)
        self.assertLess(source.index('require_dispatch(root, class_for_kind(kind))'),
                        source.index('"/companies/{route'))

    def test_python_decision_matches_the_plugin(self):
        if shutil.which('node') is None or not PLUGIN.exists():
            self.skipTest('node or plugin unavailable')
        healthy = {'meminfo': MEM_OK, 'mountinfo': MOUNTINFO,
                   'blocks': 1000, 'bfree': 500, 'bavail': 500}
        cases = (
            ('disk and memory', dict(healthy, meminfo=MEM_EMERGENCY, bfree=40, bavail=20),
             'emergency', 'unsupported'),
            ('below warn', dict(healthy, files=1000, ffree=201), 'ok', 'ok'),
            ('warn', dict(healthy, files=1000, ffree=200), 'warn', 'ok'),
            ('severe', dict(healthy, files=1000, ffree=100), 'severe', 'ok'),
            ('emergency', dict(healthy, files=1000, ffree=50), 'emergency', 'ok'),
            ('nearly exhausted', dict(healthy, files=1000, ffree=10), 'emergency', 'ok'),
            ('exhausted', dict(healthy, files=1000, ffree=0), 'emergency', 'ok'),
            ('no inode attributes', healthy, 'ok', 'unsupported'),
            ('no free inode attribute', dict(healthy, files=1000), 'ok', 'unsupported'),
            ('zero inode capacity', dict(healthy, files=0, ffree=0), 'ok', 'unsupported'),
            ('inconsistent inode count', dict(healthy, files=1000, ffree=1001), 'ok', 'unsupported'),
        )
        program = f"""
import {{ readFileSync }} from 'node:fs';
import {{ pathToFileURL }} from 'node:url';
const {{ createGuardian }} = await import(pathToFileURL({json.dumps(str(PLUGIN))}).href);
const inputs = JSON.parse(readFileSync(0, 'utf8'));
const results = [];
for (const input of inputs) {{
  const io = {{
    platform: () => 'linux', now: () => 0,
    readFile: async p => p === '/proc/meminfo' ? input.meminfo : input.mountinfo,
    statfs: async () => ({{ ...input, bsize: 4096 }}),
  }};
  const report = await createGuardian({{ config: {{ mounts: ['/'] }}, io }}).check();
  results.push({{ decision: report.decision, inodes: report.mounts[0].inodes }});
}}
process.stdout.write(JSON.stringify(results));
"""
        result = subprocess.run(['node', '--input-type=module', '-e', program],
                                input=json.dumps([fixture for _, fixture, _, _ in cases]),
                                capture_output=True, text=True, timeout=30, check=False)
        self.assertEqual(result.returncode, 0, result.stderr)
        for (name, fixture, expected_level, inode_status), native in zip(
                cases, json.loads(result.stdout), strict=True):
            with self.subTest(name=name):
                io = FakeIo(meminfo=fixture['meminfo'], blocks=fixture['blocks'],
                            free=fixture['bfree'], available=fixture['bavail'])
                for field in ('files', 'ffree'):
                    if field in fixture:
                        setattr(io.stats, f'f_{field}', fixture[field])

                report = admission.sample(io)
                decision = report['decision']
                self.assertEqual(decision['level'], expected_level)
                self.assertEqual(decision, native['decision'])
                self.assertEqual(report['mounts'][0]['inodes'], native['inodes'])
                self.assertEqual(native['inodes']['status'], inode_status)

                dispatch = admission.require_dispatch
                self.assertEqual(dispatch(Path('/'), 'necessary', io=io), decision)
                if decision['allowLarge']:
                    self.assertEqual(dispatch(Path('/'), 'large', io=io), decision)
                else:
                    with self.assertRaises(admission.AdmissionDenied) as error:
                        dispatch(Path('/'), 'large', io=io)
                    self.assertEqual(error.exception.decision, decision)
                if decision['allowNonEssential']:
                    self.assertEqual(dispatch(Path('/'), 'normal', io=io), decision)
                else:
                    with self.assertRaises(admission.AdmissionDenied):
                        dispatch(Path('/'), 'normal', io=io)


if __name__ == '__main__':
    unittest.main()
