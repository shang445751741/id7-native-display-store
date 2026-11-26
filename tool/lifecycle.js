'use strict';
// Store lifecycle for one reviewed upgrade. It installs only the sealed payload
// and never restarts the head unit, mounts /, or changes pressure trial state.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');

const sha = data => crypto.createHash('sha256').update(data).digest('hex');
const hex = /^[0-9a-f]{64}$/;
const name = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const guard = 'current/guard.sh';
const source = 'current/start-source.sh';
const selector = 'compatible-baseline.name';
const upgradeSource = 'upgrade-source.sh';
const control = 'baseline-control.sha256';
const line = (digest, file) => digest + '  ' + file + '\n';
const named = value => Buffer.from(value + '\n');

function requireThat(ok, message) {
    if (!ok) throw Error(message);
}

function stat(file) {
    try { return fs.lstatSync(file); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function directory(dir) {
    const info = stat(dir);
    requireThat(info && info.isDirectory(), 'Missing or unsafe directory: ' + dir);
}

function read(file) {
    const info = stat(file);
    requireThat(info && info.isFile(), 'Missing or unsafe file: ' + file);
    return fs.readFileSync(file);
}

function matches(file, bytes) {
    const info = stat(file);
    return !!(info && info.isFile() && fs.readFileSync(file).equals(bytes));
}

function verifyTree(root, digest) {
    directory(root);
    const seal = read(path.join(root, 'SHA256SUMS'));
    requireThat(sha(seal) === digest, 'Unexpected manifest: ' + root);
    const lines = seal.toString('ascii').split('\n');
    requireThat(lines.pop() === '' && lines.length, 'Invalid manifest: ' + root);
    const seen = new Set(['SHA256SUMS']);
    for (const row of lines) {
        const match = /^([0-9a-f]{64})  ([A-Za-z0-9][A-Za-z0-9_.-]*)$/.exec(row);
        requireThat(match && !seen.has(match[2]), 'Invalid manifest entry: ' + root);
        seen.add(match[2]);
        requireThat(sha(read(path.join(root, match[2]))) === match[1], 'Modified file: ' + match[2]);
    }
    requireThat(fs.readdirSync(root).every(file => seen.has(file)), 'Extra files in sealed tree: ' + root);
}

function readPlan(payload, plan) {
    requireThat(name.test(plan.previousRelease || '') && name.test(plan.targetRelease || '') &&
        plan.previousRelease !== plan.targetRelease, 'Invalid release names');
    for (const key of ['targetManifestSha256', 'previousManifestSha256', 'compatibilityManifestSha256', 'baselineRuntimeSha256'])
        requireThat(hex.test(plan[key] || ''), 'Invalid migration pin: ' + key);
    verifyTree(payload, plan.targetManifestSha256);
    const get = file => read(path.join(payload, file));
    requireThat(get('release.name').equals(named(plan.targetRelease)) &&
        get('upgrade.name').equals(named(plan.previousRelease)) &&
        sha(get('upgrade-SHA256SUMS')) === plan.previousManifestSha256, 'Wrong release or upgrade manifest');
    return {
        old: {release: plan.previousRelease, seal: plan.previousManifestSha256, guard: get('upgrade-guard.sh'), src: get('upgrade-source.sh')},
        next: {release: plan.targetRelease, seal: plan.targetManifestSha256, guard: get('entry-guard.sh'), src: get('entry-source.sh')},
        fallbackGuard: get('base-guard.sh'), compatibilitySeal: plan.compatibilityManifestSha256,
        baselineRuntimeSeal: plan.baselineRuntimeSha256,
    };
}

function hasStoreChanges(base, spec) {
    if (!stat(base)) return false;
    directory(base);
    if (stat(path.join(base, 'current'))) directory(path.join(base, 'current'));
    const owns = (file, data) => matches(path.join(base, file), data);
    if (owns(guard, spec.next.guard) || owns(source, spec.next.src) || owns(selector, named(spec.next.release))) return true;
    if (!stat(path.join(base, 'releases', spec.next.release))) return false;
    const savedControl = path.join(base, control);
    const referencesTarget = stat(savedControl) && read(savedControl).toString('ascii')
        .includes('  compat-baselines/' + spec.next.release + '/SHA256SUMS\n');
    // Covers an interrupted removal after switching the selector back.
    return referencesTarget || (owns(guard, spec.old.guard) && owns(source, spec.old.src) && owns(upgradeSource, spec.old.src));
}

function inspect(base, spec) {
    for (const sub of ['', 'current', 'releases', 'compat-baselines']) directory(path.join(base, sub));
    const at = file => path.join(base, file);
    const prior = at('releases/' + spec.old.release);
    verifyTree(prior, spec.old.seal);
    requireThat(matches(path.join(prior, 'entry-guard.sh'), spec.old.guard) &&
        matches(path.join(prior, 'entry-source.sh'), spec.old.src), 'Predecessor dispatchers differ');
    verifyTree(at('compat-baselines/' + spec.old.release), spec.compatibilitySeal);
    requireThat(matches(at('fallback-guard.sh'), spec.fallbackGuard) &&
        sha(read(at('baseline-runtime.sha256'))) === spec.baselineRuntimeSeal, 'Fallback runtime files differ');
    const beforeUpgradeSource = read(path.join(prior, upgradeSource));
    const controlFile = (release, upgrade) => Buffer.from(
        line(sha(spec.fallbackGuard), 'fallback-guard.sh') + line(spec.baselineRuntimeSeal, 'baseline-runtime.sha256') +
        line(sha(named(release)), selector) + line(spec.compatibilitySeal, 'compat-baselines/' + release + '/SHA256SUMS') +
        line(sha(upgrade), upgradeSource));
    const before = {
        [guard]: spec.old.guard, [source]: spec.old.src, [selector]: named(spec.old.release),
        [upgradeSource]: beforeUpgradeSource, [control]: controlFile(spec.old.release, beforeUpgradeSource),
    };
    const after = {
        [guard]: spec.next.guard, [source]: spec.next.src, [selector]: named(spec.next.release),
        [upgradeSource]: spec.old.src, [control]: controlFile(spec.next.release, spec.old.src),
    };
    const changed = new Set();
    for (const file of Object.keys(before)) {
        const bytes = read(at(file));
        if (bytes.equals(after[file])) changed.add(file);
        else requireThat(bytes.equals(before[file]), 'Unknown startup or fallback file: ' + file);
    }
    requireThat(!changed.has(source) || changed.has(guard), 'Refusing an unexpected source-first entry pair');
    if (changed.size) {
        verifyTree(at('releases/' + spec.next.release), spec.next.seal);
        verifyTree(at('compat-baselines/' + spec.next.release), spec.compatibilitySeal);
    }
    return { before, changed };
}

function replaceFile(file, data) {
    const temp = file + '.store-' + crypto.randomBytes(8).toString('hex');
    const fd = fs.openSync(temp, 'wx', 0o644);
    try {
        try {
            fs.writeFileSync(fd, data);
            fs.fchmodSync(fd, 0o644);
            fs.fsyncSync(fd);
        } finally { fs.closeSync(fd); }
        fs.renameSync(temp, file);
    } finally { if (stat(temp)) fs.unlinkSync(temp); }
    const parent = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
}

function preflightOrInstall(payload, base, sysroot, checkOnly) {
    const args = [path.join(payload, 'install.sh')];
    if (checkOnly) args.push('--check');
    const result = cp.spawnSync('/bin/sh', args, {
        encoding: 'utf8', timeout: 35000, maxBuffer: 1024 * 1024,
        env: Object.assign({}, process.env, {NDT_INSTALL_BASE: base, NDT_INSTALL_SYSROOT: sysroot}),
    });
    if (result.status !== 0) {
        const detail = result.error || (result.stderr + '\n' + result.stdout).trim().split('\n').slice(-4).join('\n');
        throw Error((checkOnly ? 'Native preflight failed: ' : 'Native install failed: ') + detail);
    }
}

function migrate(action, paths, plan) {
    const base = paths.base, payload = paths.payload;
    const spec = readPlan(payload, plan);
    if (action === 'deactivate') {
        if (!hasStoreChanges(base, spec)) return {status: 'No Store-owned native display entries to restore.'};
        const state = inspect(base, spec);
        // Reverse guard-first install, before replacing its fallback controls.
        for (const file of [source, guard, selector, upgradeSource, control])
            if (state.changed.has(file)) replaceFile(path.join(base, file), state.before[file]);
        requireThat(inspect(base, spec).changed.size === 0, 'Predecessor was not fully restored');
        return {reboot: 'Restart normally to use the verified v0.2.2 display release.'};
    }
    requireThat(action === 'activate', 'Expected activate or deactivate');
    inspect(base, spec);
    for (const marker of ['disabled', 'joint-state/disabled'])
        requireThat(!stat(path.join(base, marker)), 'Owner disable marker is set: ' + marker);
    preflightOrInstall(payload, base, paths.sysroot, true);
    preflightOrInstall(payload, base, paths.sysroot, false);
    const state = inspect(base, spec);
    requireThat(state.changed.size === Object.keys(state.before).length, 'Upgrade was not fully staged');
    return {reboot: 'Restart normally to start the ID7 G-dot hysteresis candidate.'};
}

if (require.main === module) {
    try {
        requireThat(process.getuid() === 0, 'Run through the owner-authorized MGU Store deploy tool.');
        const action = process.argv[2];
        const plan = JSON.parse(read(path.join(__dirname, 'migration.json')));
        const result = migrate(action, {base: '/var/opt/native-gforce', payload: path.join(__dirname, 'payload'), sysroot: '/'}, plan);
        console.log(JSON.stringify(result));
    } catch (error) {
        console.error(error.message || String(error));
        process.exitCode = 1;
    }
}

module.exports = { migrate };
