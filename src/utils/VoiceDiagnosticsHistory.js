import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
    recentDiagnosticShares, retainDiagnosticEvents, retainDiagnosticSamples,
    summarizeDiagnosticEvent, summarizeDiagnosticProfile, summarizeDiagnosticSample,
} from '../views/js/shared/voice-diagnostic-history.js';

const retentionMs = 24 * 60 * 60 * 1000;
const browserLimit = 48;
const callLimit = 2;
const peerLimit = 4;
const callBytes = 64 * 1024;
const fileBytes = browserLimit * callLimit * callBytes + 16 * 1024;
const hash = (value) => createHash('sha256').update(value).digest('hex');
const validKey = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const iso = (time) => new Date(time).toISOString();

export function createVoiceDiagnosticsHistory({ filePath, now = Date.now, logger } = {}) {
    const history = new Map();
    const active = new WeakMap();
    const lastRead = new WeakMap();
    let timer, writing, closed = false, revision = 0, saved = 0, writeFailed = false;

    const schedule = (delay = 3000) => {
        if (!filePath || timer || writing || closed) return;
        timer = setTimeout(() => { timer = undefined; void flush(); }, delay);
        timer.unref();
    };
    const changed = () => { revision++; schedule(); };
    const flush = async () => {
        if (!filePath) return true;
        if (writing) await writing;
        if (saved === revision) return true;
        const version = revision;
        const data = JSON.stringify(Object.fromEntries(history));
        const temporary = `${filePath}.${process.pid}.tmp`;
        writing = (async () => {
            try {
                await mkdir(dirname(filePath), { recursive: true });
                await writeFile(temporary, data, { mode: 0o600 });
                await rename(temporary, filePath);
                saved = version;
                writeFailed = false;
                return true;
            } catch (error) {
                if (!writeFailed) logger?.warn?.(`[voice-diagnostics] archive write failed (${error.code || error.name})`);
                writeFailed = true;
                await unlink(temporary).catch(() => {});
                return false;
            }
        })();
        try { return await writing; }
        finally {
            writing = undefined;
            if (saved !== revision) schedule(writeFailed ? 15000 : 3000);
        }
    };
    const prune = (time) => {
        for (const [key, calls] of history) {
            const fresh = calls.filter(call => time - call.updated < retentionMs);
            if (fresh.length === calls.length) continue;
            if (fresh.length) history.set(key, fresh);
            else history.delete(key);
            changed();
        }
    };
    if (filePath) {
        try {
            if (statSync(filePath).size > fileBytes) throw new Error('archive-too-large');
            const stored = JSON.parse(readFileSync(filePath, 'utf8'));
            for (const [key, calls] of Object.entries(stored).slice(-browserLimit)) {
                if (!validKey(key) || !Array.isArray(calls)) continue;
                history.set(key, calls.slice(0, callLimit).filter(call =>
                    Number.isFinite(call?.updated) && Number.isFinite(call.created) && Array.isArray(call.sources)));
            }
            // The process cannot still own a socket after restarting.
            for (const calls of history.values()) for (const call of calls) {
                if (call.ended) continue;
                call.ended = call.updated;
                call.status = '记录中断';
                changed();
            }
        } catch (error) {
            if (error.code !== 'ENOENT') logger?.warn?.(`[voice-diagnostics] archive read failed (${error.code || error.name})`);
        }
    }
    prune(now());
    const expiry = setInterval(() => prune(now()), 5 * 60 * 1000);
    expiry.unref();

    const finish = (socket, status) => {
        const binding = active.get(socket);
        if (!binding) return;
        active.delete(socket);
        const { call } = binding;
        if (call.ended) return;
        call.ended = call.updated = now();
        call.status = status;
        changed();
    };
    const bind = (socket, owner, room, key, started, time) => {
        const previous = active.get(socket);
        if (previous?.generation === owner.voiceSessionGeneration && history.get(previous.browser)?.includes(previous.call)) return previous;
        if (previous) finish(socket, '已离开');
        if (!validKey(key) || typeof started !== 'string' || !Number.isFinite(Date.parse(started))) return null;
        const browser = hash(key);
        const calls = history.get(browser) || [];
        let call = calls.find(row => row.started === started && row.room === room);
        if (!call) call = { started, room, created: time, updated: time, sources: [] };
        call.ended = null;
        call.status = '进行中';
        const recent = [...calls.filter(row => row !== call), call].sort((a, b) => b.created - a.created).slice(0, callLimit);
        history.delete(browser);
        history.set(browser, recent);
        while (history.size > browserLimit) history.delete(history.keys().next().value);
        const binding = { generation: owner.voiceSessionGeneration, browser, call, since: time };
        active.set(socket, binding);
        return binding;
    };
    const exportSource = ({ profile, events, samples }) => ({
        ...profile,
        共享记录: recentDiagnosticShares(events),
        采样: samples,
        事件: events,
    });
    const endTime = (call) => {
        const end = call.ended - (call.clockOffset ?? 0);
        const corrected = Number.isFinite(new Date(end).getTime()) ? end : call.ended;
        return iso(Math.max(Date.parse(call.started) || 0, corrected));
    };
    const exportCall = (call) => ({
        开始时间: call.started,
        ...(call.ended ? { 结束时间: endTime(call) } : {}),
        状态: call.status,
        ...(call.truncated ? { 记录截断: true } : {}),
        本机: exportSource(call.sources.find(source => source.id === 'self') || { events: [], samples: [] }),
        对端: call.sources.filter(source => source.id !== 'self').map((source, index) => ({
            序号: index + 1, ...exportSource(source),
        })),
    });

    return {
        record(socket, owner, payload, report, members) {
            if (closed || !report || typeof report !== 'object') return;
            const time = now();
            prune(time);
            const session = report.当前会话;
            const sample = summarizeDiagnosticSample(report.当前状态);
            const events = (Array.isArray(session?.事件) ? session.事件 : []).map(summarizeDiagnosticEvent).filter(Boolean);
            if (!sample && !events.length) return;
            const room = hash(owner.roomId);
            const self = bind(socket, owner, room, payload.historyKey, session?.开始时间, time);
            const sourceId = hash(JSON.stringify([socket.id, owner.voiceSessionGeneration]));
            const profile = summarizeDiagnosticProfile(report);
            const clockOffset = Number.isFinite(payload.sentAt) ? time - payload.sentAt : undefined;
            // Keep archive retention on server time and express exported call times on the owner clock.
            if (self && clockOffset !== undefined && Number.isFinite(new Date(payload.sentAt).getTime())) self.call.clockOffset ??= clockOffset;
            const written = new Set();
            for (const { member, owner: participant } of [{ member: socket, owner }, ...members]) {
                const binding = member === socket ? self : active.get(member);
                if (!binding || binding.generation !== participant.voiceSessionGeneration ||
                    written.has(binding.call) || !history.get(binding.browser)?.includes(binding.call)) continue;
                const { call } = binding;
                if (call.ended || call.room !== room) continue;
                // An overlapping participant can see measurements from the time
                // they registered, even if this checkpoint repeats older events.
                const isSelf = member === socket;
                const withinOverlap = timestamp => Date.parse(timestamp) + clockOffset >= binding.since;
                const visibleEvents = isSelf ? events : events
                    .filter(event => withinOverlap(event.时间))
                    .map(({ 健康采样, ...event }) => {
                        const samples = 健康采样?.filter(row => row.采样时间_ms + clockOffset >= binding.since);
                        return samples?.length ? { ...event, 健康采样: samples } : event;
                    });
                const visibleSample = isSelf || clockOffset === undefined || withinOverlap(sample?.采样时间) ? sample : null;
                if (!visibleSample && !visibleEvents.length) continue;
                written.add(call);
                const id = isSelf ? 'self' : sourceId;
                let source = call.sources.find(source => source.id === id);
                if (!source) {
                    if (!isSelf && call.sources.filter(row => row.id !== 'self').length >= peerLimit) {
                        call.sources.splice(call.sources.findIndex(row => row.id !== 'self'), 1);
                        call.truncated = true;
                    }
                    source = { id, events: [], samples: [] };
                    call.sources.push(source);
                }
                source.profile = { ...source.profile, ...profile };
                source.events = retainDiagnosticEvents([...source.events, ...visibleEvents]);
                source.samples = retainDiagnosticSamples([...source.samples, visibleSample], recentDiagnosticShares(source.events));
                call.updated = time;
                while (Buffer.byteLength(JSON.stringify(call)) > callBytes) {
                    const largest = call.sources.reduce((a, b) => a.samples.length >= b.samples.length ? a : b);
                    if (largest.samples.length) largest.samples.shift();
                    else {
                        const withEvents = call.sources.find(row => row.events.length);
                        if (!withEvents) break;
                        withEvents.events.shift();
                    }
                    call.truncated = true;
                }
            }
            if (written.size) changed();
        },
        leave: finish,
        collect(socket, key) {
            if (!validKey(key)) return { ok: false, reason: 'invalid-history-key' };
            const time = now();
            const last = lastRead.get(socket);
            if (last !== undefined && time - last < 500) return { ok: false, reason: 'rate-limited' };
            lastRead.set(socket, time);
            prune(time);
            return {
                ok: true,
                records: (history.get(hash(key)) || []).map(exportCall),
                persistence: writeFailed ? '写入失败' : saved === revision ? '已保存' : '待写入',
            };
        },
        async close() {
            closed = true;
            clearInterval(expiry);
            clearTimeout(timer);
            return flush();
        },
    };
}
