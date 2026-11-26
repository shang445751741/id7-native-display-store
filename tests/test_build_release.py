import importlib.util
import io
import json
from pathlib import Path
import tarfile
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[1]
_spec = importlib.util.spec_from_file_location('build_release', ROOT / 'tools/build_release.py')
builder = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(builder)


class StoreBuildTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='id7-store-build-')
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.input = self.root / 'native.tar.gz'
        self.profile = {
            'id': 'id7-native-display-fix', 'version': '0.2.3',
            'inputRelease': 'native-hysteresis-fixture', 'previousRelease': 'native-recovery-fixture',
            'previousManifestSha256': builder.sha(b'fixture older manifest'),
            'compatibilityManifestSha256': '2' * 64, 'baselineRuntimeSha256': '3' * 64,
        }
        self.files = {
            'release.name': b'native-hysteresis-fixture\n', 'upgrade.name': b'native-recovery-fixture\n',
            'upgrade-SHA256SUMS': b'fixture older manifest',
            'entry-guard.sh': builder.entry('native-hysteresis-fixture', 'guard.sh'),
            'entry-source.sh': builder.entry('native-hysteresis-fixture', 'start-source.sh'),
            'hmi-native-gforce.so': b'fixture module', 'source.js': b'// fixture source\n',
            'package.json': builder.json_bytes({
                'moduleSha256': '4' * 64, 'gSourceSha256': '5' * 64,
                'gSmoothingTauMs': 120, 'gDisplayHysteresisG': 0.003, 'pressureTrialSeconds': 180,
                'startupEvidenceBootId': 'fixture-local-evidence', 'archive': '/local/private/build.tar.gz',
            }),
        }
        self.files['payload.sha256'] = builder.manifest(self.files)
        self.files['SHA256SUMS'] = builder.manifest(self.files)
        self.profile['inputManifestSha256'] = builder.sha(self.files['SHA256SUMS'])
        self.write_source({f'approved/{n}': b for n, b in self.files.items()})

    def write_source(self, tree):
        archive = builder.make_tar(tree)
        self.input.write_bytes(archive)
        self.profile['inputArchiveSha256'] = builder.sha(archive)

    def test_catalog_and_component_match_and_payload_excludes_local_evidence(self):
        out = self.root / 'release'
        catalog = builder.build(self.input, out, self.profile)
        self.assertEqual(json.loads((out / 'catalog.json').read_bytes()), catalog)
        item = catalog['components'][0]
        pkg = item['artifact']
        self.assertEqual(item['kind'], 'tool')
        self.assertEqual(item['mguHmi'], ['ID7'])
        self.assertTrue(item['uninstallable'] and item['optional'])
        self.assertEqual(pkg['url'], pkg['name'])
        archive = (out / pkg['name']).read_bytes()
        self.assertEqual((len(archive), builder.sha(archive)), (pkg['size'], pkg['sha256']))
        with tarfile.open(fileobj=io.BytesIO(archive), mode='r:gz') as tar:
            files = {member.name: tar.extractfile(member).read() for member in tar}
        comp = json.loads(files.pop('component.json'))
        self.assertEqual(comp['activate'], ['node', 'lifecycle.js', 'activate'])
        self.assertEqual(comp['deactivate'], ['node', 'lifecycle.js', 'deactivate'])
        self.assertEqual(comp['units'], [])
        self.assertEqual(comp['restart'], [])
        self.assertEqual({f['path']: f['sha256'] for f in comp['files']},
                         {f.removeprefix('files/'): builder.sha(b) for f, b in files.items()})
        patch = {f.removeprefix('files/payload/'): b for f, b in files.items() if f.startswith('files/payload/')}
        plan = json.loads(files['files/migration.json'])
        seal = patch.pop('SHA256SUMS')
        self.assertEqual(seal, builder.manifest(patch))
        self.assertEqual(builder.sha(seal), plan['targetManifestSha256'])
        self.assertEqual(patch.pop('payload.sha256'), builder.manifest(patch))
        for preserved in ('source.js', 'hmi-native-gforce.so', 'upgrade-SHA256SUMS'):
            self.assertEqual(patch[preserved], self.files[preserved])
        self.assertEqual(patch['release.name'], b'native-hysteresis-fixture-store\n')
        self.assertNotIn(b'fixture-local-evidence', patch['package.json'])
        self.assertNotIn(b'/local/private', patch['package.json'])

    def test_identical_tool_bytes_with_a_github_catalog_url(self):
        a, b = self.root / 'usb', self.root / 'github'
        url = 'https://github.com/example/example/releases/download/v0.2.3/id7-native-display-fix@0.2.3.tgz'
        one = builder.build(self.input, a, self.profile)['components'][0]['artifact']
        two = builder.build(self.input, b, self.profile, url)['components'][0]['artifact']
        self.assertEqual(two['url'], url)
        self.assertEqual((a / one['name']).read_bytes(), (b / two['name']).read_bytes())
        with self.assertRaises(FileExistsError):
            builder.build(self.input, a, self.profile)
        self.assertEqual((a / one['name']).read_bytes(), (b / two['name']).read_bytes())

    def test_changed_archive_is_refused_without_creating_output(self):
        self.input.write_bytes(b'different archive')
        out = self.root / 'out'
        with self.assertRaisesRegex(ValueError, 'reviewed SHA-256'):
            builder.build(self.input, out, self.profile)
        self.assertFalse(out.exists())

    def test_traversal_rejected_even_if_archive_hash_is_listed(self):
        self.write_source({'approved/../outside': b'not a native file'})
        with self.assertRaisesRegex(ValueError, 'Unsafe payload path'):
            builder.read_payload(self.input, self.profile)

    def test_manifest_still_required_when_outer_hash_matches(self):
        self.files['source.js'] = b'changed after sealing'
        self.write_source({f'approved/{n}': b for n, b in self.files.items()})
        with self.assertRaisesRegex(ValueError, 'manifest or file contents'):
            builder.read_payload(self.input, self.profile)


if __name__ == '__main__':
    unittest.main()
