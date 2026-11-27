'use strict';
// Only read backend status. Never open the live token, SDK, sockets or control files for writing.
const fs = require('fs');
const RUN = '/run/native-gforce/';
const ATTEMPT = '/var/opt/native-gforce/joint-state/boost-attempted.version';
const MODULE = '/var/opt/id7-native-display-fix/current/payload/module.sha256';
const MAX_AGE = 5000;

function optional(read, filename) {
    try { return read(filename, 'utf8').trim(); }
    catch (err) { return err.code === 'ENOENT' ? null : undefined; }
}
function fresh(read, file, type, now) {
    try {
        const v = JSON.parse(optional(read, RUN + file));
        const age = now - Date.parse(v.utc);
        return v.type === type && age >= 0 && age <= MAX_AGE ? v : null;
    } catch (err) { return null; }
}

function status(read, now) {
    const mode = optional(read, RUN + 'boot.mode');
    if (mode !== 'joint') {
        const fallback = mode === 'baseline' || mode === 'legacy';
        return [fallback ? 'G 圆点：当前为回退版本' : 'G 圆点：状态不可用',
            fallback ? '未在运行联合修复模式' : '未读到当前启动模式',
            fallback ? '增压压力：回退模式下不启用' : '增压压力：状态不可用'];
    }
    const g = fresh(read, 'status.json', 'native-gforce-supervisor', now);
    const b = fresh(read, 'boost-status.json', 'native-boost-trial', now);
    let gText = '状态不可用', health = '启动健康：未确认';
    if (g) {
        if (g.paused === true) gText = '已暂停';
        else if (g.retryLatched === true) gText = '供数重试已停止';
        else if (Number.isInteger(g.sourcePid) && g.sourcePid > 0) gText = '供数进程运行中';
        else if (g.sourcePid === null) gText = '供数进程未运行';
        if (g.healthAcknowledged === true && Number.isFinite(g.statusAgeMs) && g.statusAgeMs >= 0 && g.statusAgeMs <= 3000)
            health = '启动健康：已确认';
    }
    let boost = '状态不可用';
    if (b && b.active === true) boost = '试验中（最长 180 秒）';
    else if (b && b.active === false) {
        const marker = optional(read, ATTEMPT), moduleHash = optional(read, MODULE);
        if (typeof moduleHash === 'string' && /^[a-f0-9]{64}$/.test(moduleHash) && marker === moduleHash)
            boost = '本模块的试验已用完';
        else if (b.reason === 'already-tested') boost = '本模块的试验已用完';
        else if (marker === null && b.reason === 'idle') boost = '未开启';
        else boost = '未运行';
    }
    return ['G 圆点：' + gText, health, '增压压力：' + boost];
}
module.exports = {status, snapshot: () => status(fs.readFileSync, Date.now())};
