'use strict';
const OnlineApp = require('oap-sdk/src/core/OnlineApp.js');
const status = require('./status.js');
const app = new OnlineApp();
const report = err => console.error('仪表修复: ' + String(err && err.message || err));
let entry, rows, visible = false, closed = false, timer = null, pending, last = [], epoch = 0;

function refresh() {
    if (!visible || !rows || closed) return;
    const generation = epoch;
    status.snapshot().forEach((text, i) => {
        if (last[i] === text) return;
        last[i] = text;
        Promise.resolve(rows[i].setValue(0, 'Text', text, 'Text')).catch(err => {
            if (generation === epoch && last[i] === text) last[i] = null;
            report(err);
        });
    });
}
function show(on) {
    if (closed || visible === on || !rows) return;
    visible = on;
    if (on) {
        last = []; refresh();
        timer = setInterval(refresh, 2000);
    } else { clearInterval(timer); timer = null; }
    if (app._initialized) {
        const operations = on ? [app.registerActive(), app.registerHmiVisible()] :
            [app.unregisterHmiVisible(), app.registerInactive()];
        operations.forEach(p => Promise.resolve(p).catch(report));
    }
}
async function open(uuid) {
    if (closed || !uuid) return;
    if (!entry) { pending = uuid; return; }
    if (entry !== uuid) return;
    await app.rhmiApplication.openEntryState(uuid);
    show(true);
}
async function setup() {
    const rhmi = app.rhmiApplication;
    if (!rhmi) return app.initialized();
    const page = rhmi.getByName('ST_OnlineApps_DisplayStatus');
    const fields = ['gStatus', 'healthStatus', 'boostStatus'].map(n => rhmi.getByName(n));
    if (!page || fields.some(f => !f)) throw Error('RHMI 状态页资源不完整');
    const desc = app.appDescription.application.entryPoints[0];
    const ep = app.getEntryPoints().find(e => e.getDescription().uuid === desc.uuid);
    if (!ep) throw Error('应用管理器未提供仪表修复入口');
    rows = fields;
    page.on('visible', ev => show(!!ev && [true, 1, '1', 'true'].includes(ev.visible)));
    rhmi.on('restoreHmi', () => { last = []; epoch++; refresh(); });
    await page.updateResources();
    await ep.init();
    await rhmi.mapEntryState(desc.uuid, page);
    // Static tile resources are already supplied in application.json. Some HMIs
    // do not allow rewriting them at runtime; that must not block the entry.
    try { await ep.entryPoint.setText(desc.textId); } catch (err) { report(err); }
    try { await ep.entryPoint.setIcon(desc.icon); } catch (err) { report(err); }
    await ep.setAvailability('ENABLED');
    const visibility = app.getVisibilityData && app.getVisibilityData();
    const foreground = ['ENTRY_POINT', 'LUM', 'BOOKMARK', 'TRIGGER_HMI', 'SPEECH_COMMAND'].includes((visibility && visibility.reason) || app.startReason);
    if (foreground) await app.registerActive();
    await app.initialized();
    entry = desc.uuid;
    const uuid = pending || (app.getLastExecutedEntryPointUuid && app.getLastExecutedEntryPointUuid());
    if (uuid) await open(uuid);
    else if (foreground) show(true);
}
app.on('initialized', () => setup().catch(report));
app.on('entryPointExecute', uuid => open(uuid).catch(report));
app.on('changeVisibility', data => { if (data && data.visible === false) show(false); });
app.on('error', report);
app.on('shutdown', () => {
    if (closed) return;
    closed = true; epoch++; clearInterval(timer);
    Promise.resolve().then(() => app.destroyBundles()).catch(report).then(() => process.exit(0));
});
app.start().catch(report);
