import importlib.util
import io
import json
from pathlib import Path
import tarfile
import tempfile
import unittest
import xml.etree.ElementTree as ET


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
            'module.sha256': (builder.sha(b'fixture module') + '\n').encode(),
            'package.json': builder.json_bytes({
                'moduleSha256': builder.sha(b'fixture module'), 'gSourceSha256': builder.sha(b'// fixture source\n'),
                'gContinuous': True, 'manualPressureStart': True,
                'gSmoothingTauMs': 120, 'gDisplayHysteresisG': 0.003, 'pressureTrialSeconds': 180,
                'startupEvidenceBootId': 'fixture-local-evidence', 'archive': '/local/private/build.tar.gz',
            }),
        }
        for name in ('supervisor.js', 'control.js', 'worker.js', 'g_supervisor.js', 'status.js',
                     'boost_worker.js', 'boost_status.js', 'pressure_supervisor.js', 'pressure_source.js', 'tasu_pressure.js'):
            self.files[name] = f'// fixture {name}\n'.encode()
        self.seal_source()

    def seal_source(self):
        self.files.pop('payload.sha256', None)
        self.files.pop('SHA256SUMS', None)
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
        self.assertIn('G 圆点', item['description'])
        self.assertIn('原厂增压条', item['description'])
        for name, original in self.files.items():
            if name not in ('entry-guard.sh', 'entry-source.sh', 'release.name', 'package.json', 'payload.sha256', 'SHA256SUMS'):
                self.assertEqual(patch[name], original, name)
        self.assertEqual(patch['release.name'], b'native-hysteresis-fixture-store\n')
        self.assertNotIn(b'fixture-local-evidence', patch['package.json'])
        self.assertNotIn(b'/local/private', patch['package.json'])

    def test_identical_tool_bytes_with_a_github_catalog_url(self):
        a, b = self.root / 'usb', self.root / 'github'
        url = 'https://github.com/example/example/releases/download/v0.2.3/id7-native-display-fix@0.2.3.tgz'
        app_url = 'https://api.github.com/repos/example/example/releases/assets/2'
        usb = builder.build(self.input, a, self.profile)['components']
        remote = builder.build(self.input, b, self.profile, url, app_url)['components']
        self.assertEqual([row['artifact']['url'] for row in remote], [url, app_url])
        for row in usb:
            name = row['artifact']['name']
            self.assertEqual((a / name).read_bytes(), (b / name).read_bytes())
        with self.assertRaises(FileExistsError):
            builder.build(self.input, a, self.profile)
        with self.assertRaisesRegex(ValueError, 'both'):
            builder.build(self.input, self.root / 'incomplete', self.profile, url)

    def test_app_tile_screen_resources_and_dependency(self):
        out = self.root / 'catalog'
        tool, app = builder.build(self.input, out, self.profile)['components']
        self.assertEqual((app['kind'], app['build'], app['mguHmi']), ('app', 'unit', ['ID7']))
        self.assertEqual(app['requires'], {tool['id']: tool['version']})
        a = app['artifact']
        payload = (out / a['name']).read_bytes()
        self.assertEqual((len(payload), builder.sha(payload)), (a['size'], a['sha256']))
        with tarfile.open(fileobj=io.BytesIO(payload)) as tar:
            content = {f.name: tar.extractfile(f).read() for f in tar}
        spec = json.loads(content['mgu-app.json'])
        self.assertEqual((spec['id'], spec['version']), (app['id'], app['version']))
        self.assertTrue(all(f in content for f in spec['modules']))
        self.assertFalse(any('node_modules/' in f or f.endswith('.so') for f in content))
        root = spec['tree'] + '/rhmiData/'
        desc = json.loads(content[root + 'application.json'])['application']
        entry = desc['entryPoints'][0]
        group = desc['variantGroups'][0]
        title = json.loads(content[root + group['stringsPath'][2:] + '/zh_CN.json'])[entry['textId']]
        self.assertEqual((title, entry['insertionStateId']), ('仪表修复', 20974))
        self.assertTrue(content[root + group['resourcesPath'][2:] + '/' + entry['icon']].startswith(b'\x89PNG'))
        layout = desc['uiDescriptions'][0]
        page = json.loads(content[root + layout['uiDescriptionFilePath'][2:]])['containers']['1']
        nodes = ET.fromstring(content[root + layout['applicationFilePath'][2:]]).findall('.//component')
        self.assertEqual(set(n.attrib['id'] for n in nodes), set(page['components']))
        self.assertTrue({'gStatus', 'healthStatus', 'boostStatus'} <= {r['name'] for r in page['components'].values()})

    def test_resealed_input_cannot_omit_either_feature(self):
        for feature, file in [('boost', 'boost_worker.js'), ('G-dot', 'worker.js')]:
            with self.subTest(file=file):
                saved = self.files.pop(file)
                self.seal_source()
                with self.assertRaisesRegex(ValueError, f'Incomplete {feature} feature: {file}'):
                    builder.make_payload(self.input, self.profile)
                self.files[file] = saved

    def test_resealed_input_cannot_change_pressure_policy_or_consumption_key(self):
        original = self.files['package.json']
        for changes in [{'manualPressureStart': False}, {'pressureTrialSeconds': 181}]:
            with self.subTest(changes=changes):
                self.files['package.json'] = builder.json_bytes(dict(json.loads(original), **changes))
                self.seal_source()
                with self.assertRaisesRegex(ValueError, 'manual 180-second boost trial'):
                    builder.make_payload(self.input, self.profile)
        self.files['package.json'] = original
        self.files['module.sha256'] = b'different fingerprint\n'
        self.seal_source()
        with self.assertRaisesRegex(ValueError, 'module fingerprint differs'):
            builder.make_payload(self.input, self.profile)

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
