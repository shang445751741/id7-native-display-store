'use strict';
const assert = require('assert');
const { EventEmitter } = require('events');
const fs = require('fs'), path = require('path'), vm = require('vm');
const { status } = require('../app/src/status');
const root = path.join(__dirname, '../app');
const desc = JSON.parse(fs.readFileSync(path.join(root, 'package/rhmiData/application.json')));
const ep = desc.application.entryPoints[0];
const run = '/run/native-gforce/', marker = '/var/opt/native-gforce/joint-state/boost-attempted.version';
const modulePath = '/var/opt/id7-native-display-fix/current/payload/module.sha256';
const now = Date.UTC(2026, 0, 1), utc = new Date(now).toISOString(), hash = '1'.repeat(64);
const g = {type:'native-gforce-supervisor', utc, sourcePid:345, statusAgeMs:100, healthAcknowledged:true};
const boost = {type:'native-boost-trial', utc, active:false, reason:'idle'};
const data = {[run+'boot.mode']:'joint',[run+'status.json']:JSON.stringify(g),
    [run+'boost-status.json']:JSON.stringify(boost),[modulePath]:hash};
const read = file => {
    const value = data[file];
    if (value instanceof Error) throw value;
    if (value === undefined) throw Object.assign(new Error(), {code:'ENOENT'});
    return value;
};
const view = () => status(read, now);
assert.deepStrictEqual(view(), ['G 圆点：供数进程运行中','启动健康：已确认','增压压力：未开启']);
data[marker] = hash;
assert(view()[2].includes('已用完'));
data[run+'boost-status.json'] = JSON.stringify(Object.assign({}, boost, {active:true, reason:'running'}));
assert(view()[2].includes('试验中'));
assert(!status(read, now+6000).join(' ').includes('试验中'));
data[run+'boost-status.json'] = JSON.stringify(boost);
for (const value of ['2'.repeat(64), Object.assign(new Error(), {code:'EACCES'})]) {
    data[marker] = value;
    assert.strictEqual(view()[2], '增压压力：未运行');
}
data[run+'status.json'] = '{';
assert(view()[0].includes('不可用'));
data[run+'status.json'] = JSON.stringify(Object.assign({}, g, {paused:true}));
assert(view()[0].includes('暂停'));
data[run+'boot.mode'] = 'baseline';
assert(view()[2].includes('不启用'));
data[run+'boot.mode'] = Object.assign(new Error(), {code:'EACCES'});
assert(view()[0].includes('不可用'));
console.log('PASS status rows: live, consumed, running, unreadable, stale, paused and fallback');

(async () => {
    let instance, tick = null, exited = false, reads = 0;
    const page = new EventEmitter(), rhmi = new EventEmitter(), writes = {}, calls = [];
    page.updateResources = async () => calls.push('resources');
    rhmi.getByName = key => key === 'ST_OnlineApps_DisplayStatus' ? page : {setValue: async (r, c, val) => {writes[key] = val;}};
    rhmi.mapEntryState = async (uuid, state) => {assert.strictEqual(uuid, ep.uuid);assert.strictEqual(state,page);calls.push('mapped');};
    rhmi.openEntryState = async uuid => {assert.strictEqual(uuid, ep.uuid);calls.push('opened');};
    class OnlineApp extends EventEmitter {
        constructor() {super(); instance=this; this.appDescription=desc; this.rhmiApplication=rhmi; this.startReason='ENTRY_POINT';}
        getEntryPoints() {return [{getDescription:()=>ep, init:async()=>{}, entryPoint:{setText:async t=>assert.strictEqual(t,ep.textId),
            setIcon:async i=>assert.strictEqual(i,ep.icon)}, setAvailability:async v=>calls.push(v)}];}
        initialized() {this._initialized=true;calls.push('initialized');}
        start() {return Promise.resolve();}
        registerActive() {} registerHmiVisible() {} unregisterHmiVisible() {} registerInactive() {}
        destroyBundles() {return Promise.resolve();}
    }
    vm.runInNewContext(fs.readFileSync(path.join(root, 'src/app.js'),'utf8'), {
        require: id => {
            if (id==='oap-sdk/src/core/OnlineApp.js') return OnlineApp;
            assert.strictEqual(id,'./status.js'); return {snapshot:()=>{reads++;return ['G','health','boost'];}};
        }, console, process:{exit:()=>{exited=true;}},
        setInterval: fn=>{assert.strictEqual(tick,null);tick=fn;return 1;}, clearInterval:()=>{tick=null;},
    });
    instance.emit('entryPointExecute', ep.uuid); // The manager may send the launch before mapping finishes.
    instance.emit('initialized'); await new Promise(setImmediate);
    assert.deepStrictEqual(calls, ['resources','mapped','ENABLED','initialized','opened']);
    assert.deepStrictEqual(writes, {gStatus:'G', healthStatus:'health', boostStatus:'boost'});
    tick(); assert.strictEqual(reads, 2);
    instance.emit('changeVisibility', {visible:false}); assert.strictEqual(tick,null);
    rhmi.emit('restoreHmi'); assert.strictEqual(reads,2);
    page.emit('visible',{visible:1}); assert.strictEqual(reads,3); assert(tick);
    delete writes.gStatus; rhmi.emit('restoreHmi'); assert.strictEqual(writes.gStatus,'G');
    instance.emit('shutdown'); await new Promise(setImmediate); assert(exited); assert.strictEqual(tick,null);
    console.log('PASS tile lifecycle: early launch, map and open, render, hide, resume, restore and shutdown');
})().catch(err=>{console.error(err);process.exitCode=1;});
