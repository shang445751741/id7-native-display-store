#!/usr/bin/env python3
"""Build a Store tool and catalog from the reviewed, local native payload."""
import argparse
import gzip
import hashlib
import io
import json
from pathlib import Path
import re
import tarfile
from urllib.parse import urlsplit


ROOT = Path(__file__).resolve().parents[1]
MAX_PAYLOAD_BYTES = 4 * 1024 * 1024
SAFE_NAME = re.compile(r'[A-Za-z0-9][A-Za-z0-9_.-]*')
BASE = '/var/opt/native-gforce/releases/'
ENTRIES = {'entry-guard.sh': 'guard.sh', 'entry-source.sh': 'start-source.sh'}
FEATURE_FILES = {
    'shared': ('hmi-native-gforce.so', 'supervisor.js', 'control.js', 'module.sha256'),
    'G-dot': ('source.js', 'worker.js', 'g_supervisor.js', 'status.js'),
    'boost': ('boost_worker.js', 'boost_status.js', 'pressure_supervisor.js', 'pressure_source.js', 'tasu_pressure.js'),
}
STORE_DESCRIPTION = ('功能一：原厂两处 G 圆点防抖，正常重启后自动供数。'
                     '功能二：原厂增压条适配，手动一次、最多 180 秒，默认关闭，有负荷显示待验证。'
                     '只支持指定的 v0.2.2 恢复版。要显示应用图标，请安装「仪表修复」应用。')


def sha(data):
    return hashlib.sha256(data).hexdigest()


def json_bytes(value):
    return (json.dumps(value, ensure_ascii=False, indent=2) + '\n').encode()


def manifest(files):
    return ''.join(f'{sha(data)}  {name}\n' for name, data in sorted(files.items())).encode()


def entry(release, target):
    return f'#!/bin/sh\nset -eu\nexec /bin/sh "{BASE}{release}/{target}"\n'.encode()


def read_payload(archive, profile):
    if archive.stat().st_size > MAX_PAYLOAD_BYTES:
        raise ValueError('Native payload archive is too large')
    contents = archive.read_bytes()
    if sha(contents) != profile['inputArchiveSha256']:
        raise ValueError('Native payload archive differs from the reviewed SHA-256')
    files = {}
    directory = None
    total = 0
    with tarfile.open(fileobj=io.BytesIO(contents), mode='r:gz') as pack:
        for item in pack:
            parts = item.name.split('/')
            if not all(SAFE_NAME.fullmatch(part) for part in parts):
                raise ValueError(f'Unsafe payload path: {item.name}')
            if directory is None:
                directory = parts[0]
            if parts[0] != directory:
                raise ValueError('Payload must be under one directory')
            if item.isdir() and len(parts) == 1:
                continue
            if not item.isfile() or len(parts) != 2 or parts[1] in files:
                raise ValueError(f'Unexpected payload entry: {item.name}')
            total += item.size
            if total > MAX_PAYLOAD_BYTES:
                raise ValueError('Native payload is too large after decompression')
            with pack.extractfile(item) as source:
                files[parts[1]] = source.read()
    seal = files.pop('SHA256SUMS', b'')
    # The source builder orders these files lexically and seals the complete tree.
    if sha(seal) != profile['inputManifestSha256'] or seal != manifest(files):
        raise ValueError('Native payload manifest or file contents differ')
    return files


def make_payload(archive, profile):
    files = read_payload(archive, profile)
    old = profile['inputRelease']
    target = old + '-store'
    previous = profile['previousRelease']
    if files['release.name'] != (old + '\n').encode() or files['upgrade.name'] != (previous + '\n').encode():
        raise ValueError('Unexpected native release or predecessor')
    if sha(files['upgrade-SHA256SUMS']) != profile['previousManifestSha256']:
        raise ValueError('Unexpected predecessor manifest')
    for name, suffix in ENTRIES.items():
        if files[name] != entry(old, suffix):
            raise ValueError(f'Unexpected {name}')
        files[name] = entry(target, suffix)
    files['release.name'] = (target + '\n').encode()
    # Keep build evidence local. Copy only the metadata fields needed to describe
    # the Store payload; these metadata fields are not used by the installer.
    meta = json.loads(files['package.json'])
    for feature, names in FEATURE_FILES.items():
        for filename in names:
            if not files.get(filename):
                raise ValueError(f'Incomplete {feature} feature: {filename}')
    if meta.get('gContinuous') is not True or meta.get('gSmoothingTauMs') != 120 or meta.get('gDisplayHysteresisG') != 0.003:
        raise ValueError('Unexpected G-dot display settings')
    if meta.get('manualPressureStart') is not True or meta.get('pressureTrialSeconds') != 180:
        raise ValueError('Expected a manual 180-second boost trial')
    # The consumed trial is keyed by the module digest, not by the Store release.
    if files['module.sha256'] != (sha(files['hmi-native-gforce.so']) + '\n').encode():
        raise ValueError('Boost trial module fingerprint differs')
    files['package.json'] = json_bytes({
        'version': target, 'releasePath': BASE + target, 'upgradeFrom': previous,
        'moduleSha256': meta['moduleSha256'], 'gSourceSha256': meta['gSourceSha256'],
        'gSmoothingTauMs': meta['gSmoothingTauMs'], 'gDisplayHysteresisG': meta['gDisplayHysteresisG'],
        'manualPressureStart': True, 'pressureTrialSeconds': meta['pressureTrialSeconds'],
        'stage': 'store-candidate-not-vehicle-validated',
    })
    del files['payload.sha256']
    files['payload.sha256'] = manifest(files)
    files['SHA256SUMS'] = manifest(files)
    migration = {key: profile[key] for key in (
        'previousRelease', 'previousManifestSha256', 'compatibilityManifestSha256', 'baselineRuntimeSha256')}
    migration.update(targetRelease=target, targetManifestSha256=sha(files['SHA256SUMS']))
    return files, migration


def make_tar(files):
    dest = io.BytesIO()
    with gzip.GzipFile(filename='', fileobj=dest, mode='wb', mtime=0) as gz:
        with tarfile.open(fileobj=gz, mode='w', format=tarfile.USTAR_FORMAT) as pack:
            for name, data in sorted(files.items()):
                item = tarfile.TarInfo(name)
                item.size = len(data)
                item.mode = 0o644
                pack.addfile(item, io.BytesIO(data))
    return dest.getvalue()


def source_app():
    # Explicit inputs, never recursively archive a working tree or vendor the BMW SDK.
    root = ROOT / 'app'
    resources = ['package.json', 'manifest.json', 'permissions.json', 'config/base.json', 'npm-shrinkwrap.json',
                 'rhmiData/application.json', 'rhmiData/uiDescriptions/ID7/application.xml',
                 'rhmiData/uiDescriptions/ID7/uiDescription.json', 'rhmiData/variantGroups/Common/images/display_repair.png',
                 'rhmiData/variantGroups/Common/texts/en_GB.json', 'rhmiData/variantGroups/Common/texts/zh_CN.json']
    spec = json.loads((root / 'mgu-app.json').read_bytes())
    package = json.loads((root / 'package/package.json').read_bytes())
    if spec['tree'] != 'package' or (package['name'], package['version']) != (spec['id'], spec['version']):
        raise ValueError('OAP source and package identity differ')
    names = ['mgu-app.json'] + spec['modules'] + ['package/' + file for file in resources]
    return spec, make_tar({file: (root / file).read_bytes() for file in names})


def build(archive, output, profile, asset_url=None, app_asset_url=None):
    if bool(asset_url) != bool(app_asset_url):
        raise ValueError('GitHub catalogs need both the tool and app asset URLs')
    for target in (asset_url, app_asset_url):
        if not target:
            continue
        url = urlsplit(target)
        if url.scheme != 'https' or not url.hostname or url.username is not None or url.password is not None:
            raise ValueError('Catalog asset URL must use HTTPS without embedded credentials')
    tool_id, version = profile['id'], profile['version']
    name = f'{tool_id}@{version}.tgz'
    files, migration = make_payload(archive, profile)
    body = {f'payload/{name}': data for name, data in files.items()}
    body.update({'lifecycle.js': (ROOT / 'tool/lifecycle.js').read_bytes(), 'migration.json': json_bytes(migration)})
    overview = {
        'id': tool_id, 'kind': 'tool', 'version': version, 'title': 'ID7 原厂仪表显示修复',
        'description': 'G 圆点防抖内测：只支持指定的 v0.2.2 恢复版。增压显示尚未完成有负荷验证。',
        'requires': {'mgu-deploy': '0.7.0'}, 'mguHmi': ['ID7'],
    }
    component = dict(overview, files=[{'path': n, 'mode': '0644', 'sha256': sha(d)} for n, d in sorted(body.items())],
                     activate=['node', 'lifecycle.js', 'activate'], deactivate=['node', 'lifecycle.js', 'deactivate'],
                     units=[], restart=[])
    artifact = make_tar(dict({f'files/{n}': d for n, d in body.items()}, **{'component.json': json_bytes(component)}))
    # Only the catalog wording changes: do not replace a versioned .tgz with different bytes.
    catalog = {'schema': 2, 'components': [dict(overview, description=STORE_DESCRIPTION, optional=True, uninstallable=True, artifact={
        'name': name, 'size': len(artifact), 'sha256': sha(artifact), 'url': asset_url or name})]}
    spec, app = source_app()
    app_name = f"{spec['id']}@{spec['version']}.tgz"
    catalog['components'].append({
        'id': spec['id'], 'kind': 'app', 'version': spec['version'], 'title': '仪表修复',
        'description': '在 iDrive 应用列表打开，查看原厂 G 圆点供数和增压试验状态。只读，无启动试验开关。',
        'build': 'unit', 'mguHmi': spec['mguHmi'], 'uninstallable': True, 'requires': {tool_id: version},
        'artifact': {'name': app_name, 'size': len(app), 'sha256': sha(app), 'url': app_asset_url or app_name},
    })
    output.mkdir(parents=True, exist_ok=False)
    (output / name).write_bytes(artifact)
    (output / app_name).write_bytes(app)
    (output / 'catalog.json').write_bytes(json_bytes(catalog))
    return catalog


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--payload', required=True, type=Path, help='Approved local v0.2.3 tar.gz (not read from the network)')
    parser.add_argument('--output', required=True, type=Path, help='New output directory; refuses to overwrite')
    parser.add_argument('--asset-url', help='HTTPS Release asset URL for the native tool (omit both URLs for USB)')
    parser.add_argument('--app-asset-url', help='HTTPS Release asset URL for the OAP status app')
    args = parser.parse_args()
    profile = json.loads((ROOT / 'tool/profile.json').read_text())
    try:
        result = build(args.payload, args.output, profile, args.asset_url, args.app_asset_url)
    except (OSError, KeyError, ValueError, tarfile.TarError) as error:
        parser.exit(1, f'Build refused: {error}\n')
    print(json_bytes(result).decode(), end='')


if __name__ == '__main__':
    main()
