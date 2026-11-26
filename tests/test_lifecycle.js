'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const {migrate} = require('../tool/lifecycle');

const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const guard = 'current/guard.sh', src = 'current/start-source.sh', selector = 'compatible-baseline.name';
const control = 'baseline-control.sha256', upgradeSource = 'upgrade-source.sh';
const previous = 'joint-verified-fixture-v0.2.2', target = 'joint-display-fixture-v0.2.3-store';
const descriptor = name => name + '\n';
const guardFor = name => 'guard for ' + name + '\n';
const sourceFor = name => 'source for ' + name + '\n';
const sum = (bytes, file) => sha(bytes) + '  ' + file + '\n';
const oldFallback = 'verified fallback guard\n';
const runtime = 'verified runtime baseline manifest\n';

// A synthetic native installer for tests only: writes into the test's tmp base.
// It models the order of the real installer and can fail at the guard-first boundary.
const installer = `#!/bin/sh
set -eu
p=$(dirname "$0")
b=$NDT_INSTALL_BASE
if [ "$#" = 1 ]; then
    test "$1" = --check
    test ! -e "$b/fixture-deny-preflight"
    exit 0
fi
release=$(cat "$p/release.name")
prior=$(cat "$p/upgrade.name")
if [ ! -d "$b/releases/$release" ]; then cp -R "$p" "$b/releases/$release"; fi
if [ ! -d "$b/compat-baselines/$release" ]; then cp -R "$b/compat-baselines/$prior" "$b/compat-baselines/$release"; fi
printf '%s\\n' "$release" > "$b/compatible-baseline.name"
cp "$p/upgrade-source.sh" "$b/upgrade-source.sh"
(cd "$b" && sha256sum fallback-guard.sh baseline-runtime.sha256 compatible-baseline.name "compat-baselines/$release/SHA256SUMS" upgrade-source.sh) > "$b/baseline-control.sha256"
cp "$p/entry-guard.sh" "$b/current/guard.sh"
test ! -e "$b/fixture-interrupt-after-guard"
cp "$p/entry-source.sh" "$b/current/start-source.sh"
`;

function mkdir(dir) { fs.mkdirSync(dir, {recursive: true}); }
function mkdirWrite(file, text) {
    mkdir(path.dirname(file));
    fs.writeFileSync(file, text);
}
function seal(dir) {
    const manifest = fs.readdirSync(dir).sort().map(f => sum(fs.readFileSync(path.join(dir, f)), f)).join('');
    fs.writeFileSync(path.join(dir, 'SHA256SUMS'), manifest);
    return manifest;
}
function fixture(test) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'id7-store-lifecycle-'));
    const paths = {base: path.join(root, 'native-gforce'), payload: path.join(root, 'payload'), sysroot: path.join(root, 'sysroot')};
    const at = name => path.join(paths.base, name);
    const write = (key, text) => mkdirWrite(at(key), text);
    const read = name => fs.readFileSync(at(name), 'utf8');
    const targetDir = at('releases/' + target);
    try {
        const prior = at('releases/' + previous);
        const oldUpgrade = 'rc1 entry source fixture\n';
        for (const [file, text] of Object.entries({
            'entry-guard.sh': guardFor(previous), 'entry-source.sh': sourceFor(previous),
            'upgrade-source.sh': oldUpgrade, 'release.name': descriptor(previous),
        })) mkdirWrite(path.join(prior, file), text);
        const oldManifest = seal(prior);
        const compat = at('compat-baselines/' + previous);
        mkdirWrite(path.join(compat, 'module.so'), 'verified compatible baseline\n');
        const compatManifest = seal(compat);
        const original = {
            [guard]: guardFor(previous), [src]: sourceFor(previous),
            [selector]: descriptor(previous), [upgradeSource]: oldUpgrade,
            [control]: sum(oldFallback, 'fallback-guard.sh') + sum(runtime, 'baseline-runtime.sha256') +
                sum(descriptor(previous), selector) + sum(compatManifest, 'compat-baselines/' + previous + '/SHA256SUMS') +
                sum(oldUpgrade, upgradeSource),
        };
        for (const [file, text] of Object.entries(original)) write(file, text);
        write('fallback-guard.sh', oldFallback);
        write('baseline-runtime.sha256', runtime);
        write('joint-state/boost-attempted.version', 'same trusted module\n');
        write('runtime/status.json', 'untouched running state\n');
        for (const [file, text] of Object.entries({
            'install.sh': installer, 'base-guard.sh': oldFallback,
            'entry-guard.sh': guardFor(target), 'entry-source.sh': sourceFor(target), 'release.name': descriptor(target),
            'upgrade-guard.sh': guardFor(previous), 'upgrade-source.sh': sourceFor(previous),
            'upgrade-SHA256SUMS': oldManifest, 'upgrade.name': descriptor(previous),
        })) mkdirWrite(path.join(paths.payload, file), text);
        const plan = {
            previousRelease: previous, targetRelease: target, previousManifestSha256: sha(oldManifest),
            targetManifestSha256: sha(seal(paths.payload)), baselineRuntimeSha256: sha(runtime),
            compatibilityManifestSha256: sha(compatManifest),
        };
        const run = action => migrate(action, paths, plan);
        const checkOriginal = () => {
            for (const file of Object.keys(original)) assert.strictEqual(read(file), original[file], file);
            assert.strictEqual(read('joint-state/boost-attempted.version'), 'same trusted module\n');
            assert.strictEqual(read('runtime/status.json'), 'untouched running state\n');
        };
        test({at, read, write, run, original, checkOriginal, paths, plan, targetDir});
    } finally { fs.rmSync(root, {recursive: true, force: true}); }
}

function check(label, test) {
    fixture(test);
    console.log('PASS ' + label);
}

check('activate, repeat, deactivate, repeat and re-activate', f => {
    assert(f.run('activate').reboot);
    assert.strictEqual(f.read(src), sourceFor(target));
    assert.strictEqual(f.read(guard), guardFor(target));
    assert(f.run('activate').reboot);
    assert(f.run('deactivate').reboot);
    f.checkOriginal();
    assert(f.run('deactivate').status);
    assert(fs.existsSync(f.targetDir), 'staged native release stays available until reboot');
    assert(f.run('activate').reboot);
    assert(f.run('deactivate').reboot);
    f.checkOriginal();
});

check('no existing patch is not an install target, and failed install cleanup is a no-op', f => {
    const missing = Object.assign({}, f.paths, {base: f.at('absent')});
    assert.throws(() => migrate('activate', missing, f.plan), /Missing or unsafe directory/);
    assert(migrate('deactivate', missing, f.plan).status);
    assert(!fs.existsSync(missing.base));
    f.checkOriginal();
});

check('preflight and an owner disable marker cannot be bypassed', f => {
    f.write('fixture-deny-preflight', 'true\n');
    assert.throws(() => f.run('activate'), /Native preflight failed/);
    assert(!fs.existsSync(f.targetDir));
    f.checkOriginal();
    f.write('joint-state/disabled', 'owner stopped this\n');
    assert.throws(() => f.run('activate'), /Owner disable marker/);
    assert.strictEqual(f.read('joint-state/disabled'), 'owner stopped this\n');
    f.checkOriginal();
});

check('interrupted guard-first activation is reversible without reboot or pressure changes', f => {
    f.write('fixture-interrupt-after-guard', 'true\n');
    assert.throws(() => f.run('activate'), /Native install failed/);
    assert.strictEqual(f.read(guard), guardFor(target));
    assert.strictEqual(f.read(src), sourceFor(previous));
    assert(f.run('deactivate').reboot);
    f.checkOriginal();
});

check('interrupted removal with only an upgrade-source change can complete', f => {
    f.run('activate');
    for (const file of [guard, src, selector, control]) f.write(file, f.original[file]);
    assert.strictEqual(f.read(upgradeSource), sourceFor(previous));
    assert(f.run('deactivate').reboot);
    f.checkOriginal();
});

check('unknown owner entries are not replaced on install or removal', f => {
    f.write(guard, 'unknown guard\n');
    assert.throws(() => f.run('activate'), /Unknown startup or fallback file/);
    assert(f.run('deactivate').status);
    assert(!fs.existsSync(f.targetDir));
    f.write(guard, f.original[guard]);
    f.run('activate');
    f.write(src, 'owner edited source\n');
    assert.throws(() => f.run('deactivate'), /Unknown startup or fallback file/);
    assert.strictEqual(f.read(guard), guardFor(target));
    assert.strictEqual(f.read(src), 'owner edited source\n');
});

check('damaged payload and predecessor are both refused', f => {
    const previousFile = 'releases/' + previous + '/entry-guard.sh';
    f.write(previousFile, 'damaged predecessor\n');
    assert.throws(() => f.run('activate'), /Modified file/);
    f.write(previousFile, guardFor(previous));
    mkdirWrite(path.join(f.paths.payload, 'install.sh'), '# broken payload\n');
    assert.throws(() => f.run('activate'), /Modified file/);
    assert(!fs.existsSync(f.targetDir));
    f.checkOriginal();
});

check('source-first sequence is refused without touching the other entry', f => {
    f.run('activate');
    f.write(guard, f.original[guard]);
    assert.throws(() => f.run('deactivate'), /unexpected source-first/);
    assert.strictEqual(f.read(src), sourceFor(target));
});
