import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import { sanitizeVoiceDiagnostic } from '../src/views/js/shared/voice-diagnostic-schema.js';
import { retainDiagnosticSamples, summarizeDiagnosticSample } from '../src/views/js/shared/voice-diagnostic-history.js';
import { createVoiceDiagnosticsRelay } from '../src/utils/VoiceDiagnosticsRelay.js';
/* eslint-disable no-await-in-loop -- Exercise sequential samples and call lifecycles. */

const source = readFileSync(new URL('../src/views/js/voice/voice-call-diagnostics.js', import.meta.url), 'utf8');
function fixture({ storage, connections = [], shares = [], getReceiverHealth, onConnectionQuality, getAudioRole } = {}) {
    const timers = new Map();
    let id = 0;
    const state = { 会话: { state: 'joined', generation: 1 }, 本机音频: { 请求模式: 'rnnoise', 静音: true, deviceId: 'secret-device' } };
    const saved = new Map();
    const window = {
        navigator: { userAgent: 'Mozilla Windows Chrome/141.0 Edg/141.0' },
        document: { hidden: false },
        setTimeout(fn) { timers.set(++id, fn); return id; },
        clearTimeout(key) { timers.delete(key); },
        localStorage: storage || { getItem: (key) => saved.get(key), setItem: (key, value) => saved.set(key, value) },
        VoiceShareDiagnostics: { sync: async (share, options) => { assert.equal(options.force, true); return share; } },
    };
    vm.runInNewContext(source, { window });
    vm.runInNewContext(readFileSync(new URL('../src/views/js/voice/voice-connection-quality.js', import.meta.url), 'utf8'), { window });
    const runtime = window.VoiceCallDiagnostics.createRuntime({ sanitize: sanitizeVoiceDiagnostic, getState: () => state, getConnections: () => connections, getSources: () => shares, getReceiverHealth, onConnectionQuality, getAudioRole });
    return { runtime, state, saved, window, timers };
}
const flush = () => new Promise((resolve) => setImmediate(resolve));

test('connection signal reuses deduplicated diagnostic stats, omits SFU and ignores cancelled samples', async () => {
    let calls = 0, lost = 0, received = 0;
    const updates = [];
    const pc = { connectionState: 'connected', getStats: async () => {
        calls++;
        return new Map([['rtp', { id: 'rtp', type: 'inbound-rtp', kind: 'audio', timestamp: calls * 1000,
            packetsReceived: received, packetsLost: lost, jitter: .01 }], ['pair', { id: 'pair', type: 'candidate-pair', state: 'succeeded', selected: true, currentRoundTripTime: .042, localCandidateId: 'secret-candidate' }]]);
    } };
    const sfu = { screenRoute: 'SFU', connectionState: 'connected', getStats: async () => new Map() };
    const f = fixture({ connections: [pc, pc, sfu], onConnectionQuality: rows => updates.push(rows) });
    f.runtime.start(); await flush();
    assert.equal(calls, 1); assert.equal(updates.length, 1); assert.equal(updates[0].length, 1);
    received = 99; lost = 1;
    const sample = await f.runtime.sample();
    assert.equal(calls, 2); assert.equal(updates.at(-1)[0].lossPercent, 1);
    assert.equal(updates.at(-1)[0].jitterMs, 10);
    assert.deepEqual(sanitizeVoiceDiagnostic(sample).连接[0].quality, { state: 'connected', rttMs: 42, lossPercent: 1, jitterMs: 10 });
    assert.doesNotMatch(JSON.stringify(sample), /localCandidateId|secret-candidate/);
    let finish; pc.getStats = () => new Promise(resolve => { finish = resolve; });
    const pending = f.runtime.sample(); await flush();
    const count = updates.length;
    f.runtime.end('leave'); finish(new Map()); await pending;
    assert.equal(updates.length, count, 'late sample cannot update a new call signal');
    f.runtime.destroy();
});

test('live microphone bitrate uses the exact send interval and excludes shared sound', async () => {
    let timestamp = 1000, micBytes = 2000, shareBytes = 5000;
    let quality;
    const pc = { connectionState: 'connected', getStats: async () => new Map([
        ['mic', { id: 'mic', type: 'outbound-rtp', kind: 'audio', timestamp, bytesSent: micBytes }],
        ['share', { id: 'share', type: 'outbound-rtp', kind: 'audio', timestamp, bytesSent: shareBytes }],
    ]) };
    const f = fixture({
        connections: [pc],
        getAudioRole: (_, row) => row.id === 'mic' ? '麦克风' : '共享音频',
        onConnectionQuality: rows => { [quality] = rows; },
    });
    try {
        await f.runtime.sample();
        assert.equal(quality.micKbps, undefined);
        timestamp += 2000;
        micBytes += 8625;
        shareBytes += 32000;
        await f.runtime.sample();
        assert.equal(quality.micKbps, 34.5);
        timestamp += 2000;
        micBytes = 0;
        await f.runtime.sample();
        assert.equal(quality.micKbps, undefined);
    } finally {
        f.runtime.destroy();
    }
});

test('archives local send errors separately from RTCP loss and receiver packet counts across ICE changes', async () => {
    let tick = 1, pairId = 'pair-1', feedbackTime = 1000, thrownAway = 0;
    const pc = { connectionState: 'connected', getStats: async () => {
        const timestamp = tick * 1000;
        const rows = [
            { id: 'transport', type: 'transport', selectedCandidatePairId: pairId },
            { id: pairId, type: 'candidate-pair', state: 'succeeded', timestamp, localCandidateId: 'local-private',
                remoteCandidateId: 'remote-private', currentRoundTripTime: .05, packetsDiscardedOnSend: thrownAway },
            { id: 'other', type: 'candidate-pair', state: 'succeeded', selected: true, timestamp,
                packetsDiscardedOnSend: 1000 * tick },
            { id: 'local-private', type: 'local-candidate', candidateType: 'host', address: 'private-address' },
            { id: 'remote-private', type: 'remote-candidate', candidateType: 'srflx', protocol: 'udp' },
            { id: 'pipe', type: 'outbound-rtp', kind: 'audio', timestamp, remoteId: 'feedback',
                packetsSent: 100 * tick, totalPacketSendDelay: tick * .1 },
            { id: 'feedback', type: 'remote-inbound-rtp', kind: 'audio', timestamp: feedbackTime, fractionLost: .08 },
            { id: 'input', type: 'inbound-rtp', kind: 'audio', timestamp, packetsReceived: tick * 92, packetsLost: tick * 8 },
        ];
        return new Map(rows.map(row => [row.id, row]));
    } };
    const { runtime } = fixture({ connections: [pc] });
    try {
        const baseline = (await runtime.sample()).连接[0];
        assert.equal(baseline.ICE测量[0].区间本机发包错误丢弃, null);
        tick++; feedbackTime += 1000; thrownAway = 6;
        const snapshot = await runtime.sample();
        const connection = summarizeDiagnosticSample(snapshot).连接[0];
        const [send, receive] = connection.音频流;
        assert.equal(connection.ICE测量.length, 1);
        assert.deepEqual(connection.ICE测量[0], { 本机ICE类型: 'host', 对端ICE类型: 'srflx',
            传输协议: 'udp', 采样间隔_ms: 1000, 往返延迟_ms: 50, 区间本机发包错误丢弃: 6 });
        assert.equal(send.区间发包, 100);
        assert.equal(send.每包发送等待_ms, 1);
        assert.equal(send['对端报告丢包率_%'], 8);
        assert.equal(send['区间丢包率_%'], undefined);
        assert.equal(receive.区间收包, 92);
        assert.equal(receive.区间丢包, 8);
        assert.equal(receive['区间丢包率_%'], 8);
        assert.doesNotMatch(JSON.stringify(snapshot), /private|packet[s]?DiscardedOnSend|pair-1/);
        const keySample = { ...summarizeDiagnosticSample(snapshot), 采样时间: '2026-11-30T12:00:01.000Z' };
        const normal = [0, 2, 3, 4, 5, 6].map(second => ({
            采样时间: new Date(Date.UTC(2026, 10, 30, 12, 0, second)).toISOString(),
            连接: [{ ICE测量: [{ 区间本机发包错误丢弃: 0 }], 音频流: [{ '区间丢包率_%': 9 }] }],
        }));
        assert.ok(retainDiagnosticSamples([...normal, keySample]).includes(keySample));
        tick++; pairId = 'pair-2'; thrownAway = 100;
        const switched = (await runtime.sample()).连接[0];
        assert.equal(switched.ICE测量[0].区间本机发包错误丢弃, null);
        assert.equal(switched.音频流[0]['对端报告丢包率_%'], null);
    } finally {
        runtime.destroy();
    }
});

test('connection quality includes later P2P links while diagnostics remain capped', async () => {
    const stats = new Map([['pair', { id: 'pair', type: 'candidate-pair', state: 'succeeded', selected: true, currentRoundTripTime: .025 }]]);
    const connections = Array.from({ length: 17 }, (_, index) => ({
        connectionState: index === 16 ? 'failed' : 'connected',
        getStats: async () => stats,
    }));
    let sfuSamples = 0;
    connections.push({ screenRoute: 'SFU', getStats: async () => { sfuSamples++; return stats; } });
    const f = fixture({ connections, onConnectionQuality: rows => quality.accept(rows) });
    const quality = f.window.VoiceConnectionQuality.createRuntime();
    const sample = await f.runtime.sample();
    assert.equal(sample.连接.length, 16);
    assert.equal(quality.snapshot({ state: 'joined' }).status, 'disconnected');
    assert.equal(sfuSamples, 0);
    f.runtime.destroy();
});

test('diagnostics distinguish website, desktop and schema versions without exporting raw user agents', async () => {
    const f = fixture();
    f.window.voiceBuildInfo = { webVersion: '1.0.5', webRevision: 'd4ca9c9' };
    f.window.navigator.userAgent = 'Mozilla Windows eliyork-voice-desktop/0.1.1 Chrome/152.0 Electron/44.9.0 Safari';
    const report = await f.runtime.report();
    assert.equal(report.网页版本, '1.0.5');
    assert.equal(report.网页构建, 'd4ca9c9');
    assert.equal(report.客户端版本, '0.1.1');
    assert.equal(report.Electron版本, '44.9.0');
    assert.equal(report.诊断格式, 5);
    assert.equal(report.版本, undefined);
    const safe = sanitizeVoiceDiagnostic(report);
    assert.equal(safe.客户端版本, '0.1.1');
    assert.doesNotMatch(JSON.stringify(report), /Mozilla|userAgent/);
    f.window.navigator.userAgent = 'Mozilla Windows Chrome/155.0';
    assert.equal((await f.runtime.report()).客户端版本, null);
    assert.equal((await f.runtime.report()).客户端类型, '浏览器');
    f.runtime.destroy();
});

test('browser family detection prioritizes Chromium/Edge/Firefox over Android Version/4.0 and keeps Safari on Apple only', async () => {
    const cases = [
        ['Mozilla/5.0 (Linux; Android 15; Phone) AppleWebKit/537.36 Version/4.0 Chrome/130.0 Mobile Safari/537.36', 'Chrome', 130, 'Android'],
        ['Mozilla/5.0 (Linux; Android 15; Phone; wv) AppleWebKit/537.36 Version/4.0 Chrome/130.0 Mobile Safari/537.36', 'Android WebView', 130, 'Android'],
        ['Mozilla/5.0 (Linux; Android 15) Chrome/130.0 Mobile Safari/537.36 EdgA/130.0', 'Edge', 130, 'Android'],
        ['Mozilla/5.0 (Linux; Android 15) Chrome/130.0 Mobile Safari/537.36 SamsungBrowser/28.0', 'Samsung Internet', 28, 'Android'],
        ['Mozilla/5.0 (iPhone) AppleWebKit/605.1 Version/18.0 Mobile Safari/604.1', 'Safari', 18, 'iOS'],
        ['Mozilla/5.0 (iPhone) AppleWebKit/605.1 CriOS/130.0 Mobile Safari/604.1', 'Chrome', 130, 'iOS'],
        ['Mozilla/5.0 (Windows) Gecko/20100101 Firefox/130.0', 'Firefox', 130, 'Windows'],
        ['Mozilla/5.0 (Linux; Android 15) Version/4.0 Safari/537.36', '其他', null, 'Android'],
    ];
    for (const [ua, name, version, platform] of cases) {
        const f = fixture(); f.window.navigator.userAgent = ua;
        f.runtime.start(); await flush();
        const report = await f.runtime.report();
        const browser = report.当前状态.浏览器;
        assert.equal(browser.浏览器, name); assert.equal(browser.浏览器主版本, version); assert.equal(browser.平台, platform);
        assert.doesNotMatch(JSON.stringify(report), /Phone|Mozilla|userAgent/);
        f.runtime.destroy();
    }
});

test('below-target AV1 and idle-to-forwarding SFU changes reuse bounded call events without sample spam', async () => {
    const f = fixture(); f.runtime.start(); await flush();
    const tile = {}; const snapshot = { 角色: '共享者', 编码器选择: { primary: 'av1', reason: 'manual-av1-below-target' },
        共享路径变化: { hasUplink: true, serverViewers: 0, uplinkStatus: 'idle' },
        连接: [{ 序号: 1, 路径: 'SFU', 实际传输路径: 'SFU', 连接状态: 'connected', 视频流: [] }] };
    f.runtime.observeShare(tile, snapshot); f.runtime.observeShare(tile, snapshot);
    let events = (await f.runtime.report()).当前会话.事件;
    assert.equal(events.filter((event) => event.内容?.reason === 'manual-av1-below-target').length, 1);
    assert.equal(events.filter((event) => event.类型 === '观看路径切换').length, 1);
    assert.equal(events.find((event) => event.类型 === '观看路径切换').内容.uplinkStatus, 'idle');
    snapshot.共享路径变化 = { hasUplink: true, serverViewers: 1, uplinkStatus: 'forwarding' };
    f.runtime.observeShare(tile, snapshot); f.runtime.observeShare(tile, snapshot);
    events = (await f.runtime.report()).当前会话.事件;
    assert.equal(events.filter((event) => event.类型 === '观看路径切换').length, 2);
    assert.equal(events.filter((event) => event.类型 === '观看路径切换').at(-1).内容.uplinkStatus, 'forwarding');
    f.runtime.destroy();
});

test('per-call logs persist bounded history, preserve startup samples, and omit IDs', async () => {
    const { runtime, saved, state } = fixture();
    runtime.start();
    await flush();
    for (let i = 0; i < 220; i++) runtime.record('切换', { state: 'joined', peerId: 'secret-peer', error: 'secret-error' });
    for (let i = 0; i < 30; i++) { state.本机音频.麦克风增益_百分比 = i; await runtime.sample(); }
    const report = await runtime.report();
    assert.equal(report.当前会话.事件.length, 200);
    assert.equal(report.当前会话.历史采样.length, 24);
    assert.equal(report.当前会话.历史采样[1].本机音频.麦克风增益_百分比, 0);
    assert.equal(report.当前会话.历史采样.at(-1).本机音频.麦克风增益_百分比, 29);
    assert.equal(report.当前会话.截断, true);
    runtime.end('user-leave');
    const text = [...saved.values()][0];
    assert.doesNotMatch(text, /secret/);
    assert.match(text, /user-leave/);
    for (let i = 0; i < 6; i++) { runtime.start(); await flush(); runtime.end(); }
    assert.equal(JSON.parse([...saved.values()][0]).length, 5);
    runtime.clearLogs();
    assert.equal([...saved.values()][0], '[]');
    runtime.destroy();
});

test('audio interval diagnostics keep zeros, concealment and jitter separate from video', () => {
    const { window } = fixture();
    const prev = { timestamp: 1000, bytesReceived: 0, packetsLost: 0, packetsReceived: 0, totalSamplesReceived: 0, concealedSamples: 0, jitterBufferEmittedCount: 0, jitterBufferDelay: 0, totalAudioEnergy: 0, totalSamplesDuration: 0 };
    const row = { ...prev, type: 'inbound-rtp', timestamp: 2000, bytesReceived: 8000, packetsReceived: 49, packetsLost: 1, totalSamplesReceived: 48000, concealedSamples: 480, jitterBufferEmittedCount: 48000, jitterBufferDelay: 2400, audioLevel: 0, source: null, totalAudioEnergy: 0.04, totalSamplesDuration: 1 };
    prev.source = { ...prev };
    const result = window.VoiceCallDiagnostics.audioSummary([], row, prev);
    assert.equal(result['区间丢包率_%'], 2);
    assert.equal(result['隐藏样本比例_%'], 1);
    assert.equal(result.音量, 0);
    assert.equal(result.能量均方根, 0.2);
    assert.equal(result.每样本缓冲平均等待_ms, 50);
    assert.equal(window.VoiceCallDiagnostics.audioSummary([], row).码率_Mbps, null);
});

test('capture exclusion and actual playout topology survive sanitizing; quiet residual energy remains measurable', () => {
    const report = sanitizeVoiceDiagnostic({
        共享音频采集: { 捕获来源: 'monitor', 实际排除通话声音: null, 排除通话声音支持: true, 音频轨道数: 1, deviceId: 'secret' },
        输出播放: [{ 语音播放: { 原生静音: true, WebAudio放大: true, 重复播放风险: false, trackId: 'secret' } }],
    });
    assert.equal(report.共享音频采集.实际排除通话声音, null);
    assert.equal(report.输出播放[0].语音播放.重复播放风险, false);
    assert.doesNotMatch(JSON.stringify(report), /secret/);
    const { window } = fixture();
    const result = window.VoiceCallDiagnostics.audioSummary([], {
        type: 'inbound-rtp', timestamp: 2000, totalSamplesDuration: 2, totalAudioEnergy: 0.000002,
    }, { timestamp: 1000, source: { totalSamplesDuration: 1, totalAudioEnergy: 0.000001 } });
    assert.equal(result.能量均方根, 0.001);
});

test('collection ignores stale replies and reports unavailable storage without failing call', async () => {
    let finish;
    const pc = { getStats: () => new Promise((resolve) => { finish = resolve; }) };
    const { runtime, state } = fixture({ storage: { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } }, connections: [pc] });
    runtime.start();
    await flush();
    const socket = { connected: true, on(event, handler) { this.handler = handler; }, off() {}, timeout() { return this; }, emit(event, ack) { this.ack = ack; } };
    runtime.attachSocket(socket);
    let ack;
    const request = socket.handler({ voiceSessionGeneration: 1 }, (value) => { ack = value; });
    runtime.end();
    state.会话.generation = 2;
    finish(new Map());
    await request;
    pc.getStats = async () => new Map();
    assert.equal(ack.ok, false);
    assert.match((await runtime.report()).存储状态, /失败/);
    runtime.destroy();
});

test('both-side collection marks peer failure and does not export past sessions', async () => {
    const { runtime } = fixture();
    runtime.start();
    await flush();
    const socket = { connected: true, on() {}, off() {}, timeout() { return this; }, emit(_, ack) { ack(null, { ok: true, results: [{ 序号: 1, 状态: '未响应' }], omitted: 0 }); } };
    runtime.attachSocket(socket);
    const data = await runtime.collectCombined();
    assert.equal(data.对端[0].状态, '未响应');
    assert.equal(data.本机.诊断格式, 5);
    assert.ok(data.本机.当前会话);
    assert.equal(data.本机.通话, undefined);
    runtime.destroy();
});

test('critical receiver evidence is checkpointed before leaving and never includes raw identifiers', async () => {
    const health = { 最近异常: [{ reason: 'receiver-video-stalled', 健康采样: [{ 接收字节增长: 100, 解码帧增长: 0 }] }] };
    const { runtime } = fixture({ getReceiverHealth: () => health });
    const sent = [];
    runtime.attachSocket({ connected: true, on() {}, off() {}, emit: (event, payload) => sent.push({ event, payload }) });
    runtime.start();
    await flush();
    assert.equal(sent[0].event, 'voice:diagnostics:checkpoint');
    runtime.record('SFU接收异常诊断', { reason: 'receiver-video-stalled' });
    runtime.end();
    const last = sent.at(-1).payload;
    assert.equal(last.critical, true);
    assert.equal(last.voiceSessionGeneration, 1);
    assert.equal(last.report.SFU接收健康.最近异常[0].健康采样[0].解码帧增长, 0);
    assert.equal(last.report.当前会话.当前状态, undefined);
    assert.equal(last.report.当前会话.历史采样.length, 0);
    assert.equal(last.report.当前会话.事件.at(-1).类型, '通话结束');
    assert.doesNotMatch(JSON.stringify(sent), /secret/);
    runtime.destroy();
});

function relayFixture() {
    let time = 10000;
    const self = { id: 'self', owner: { roomId: 'one', peerId: 'self-peer', voiceSessionGeneration: 1 } };
    const member = { id: 'member', owner: { roomId: 'one', peerId: 'member-peer', voiceSessionGeneration: 1 }, timeout() { return this; }, emit(event, payload, ack) { this.respond?.(event, payload, ack); } };
    const foreign = { id: 'foreign', owner: { roomId: 'two', voiceSessionGeneration: 1 } };
    const api = createVoiceDiagnosticsRelay({ io: { in: () => ({ fetchSockets: async () => [self, member, foreign] }) }, getVoiceOwner: (socket) => socket.owner ? { ...socket.owner } : null, now: () => time });
    return { api, self, member, advance: () => { time += 11000; } };
}

test('relay restricts to voice owners, checks generations, rate limits and scrubs remote data', async () => {
    const { api, self, member, advance } = relayFixture();
    assert.equal((await api.collect({})).reason, 'not-in-voice');
    member.respond = (_, payload, ack) => ack(null, { ok: true, voiceSessionGeneration: payload.voiceSessionGeneration, report: { 当前状态: { 本机音频: { AEC: 'all', deviceId: 'secret' } }, ip: 'secret' } });
    const data = await api.collect(self);
    assert.equal(data.results.length, 1);
    assert.equal(data.results[0].数据.当前状态.本机音频.AEC, 'all');
    assert.doesNotMatch(JSON.stringify(data), /secret/);
    assert.equal((await api.collect(self)).reason, 'rate-limited');
    advance();
    member.respond = (_, __, ack) => ack(new Error('timeout'));
    assert.match((await api.collect(self)).results[0].状态, /未响应/);
    advance();
    member.respond = (_, payload, ack) => { member.owner.voiceSessionGeneration++; ack(null, { ok: true, voiceSessionGeneration: payload.voiceSessionGeneration, report: {} }); };
    assert.equal((await api.collect(self)).results[0].状态, '会话已变化');
});

test('schema bounds payload depth, arrays and strings and drops sensitive fields recursively', () => {
    const value = sanitizeVoiceDiagnostic({ 事件: Array.from({ length: 300 }, () => ({ 内容: { state: 'x'.repeat(300), deviceId: 'secret', rawStats: 'secret' } })) });
    assert.equal(value.事件.length, 250);
    assert.equal(value.事件[0].内容.state.length, 160);
    assert.doesNotMatch(JSON.stringify(value), /secret/);
});

test('SFU health is exported once outside periodic snapshots and its failure window persists after switching to P2P', async () => {
    const failure = { 序号: 1, reason: 'receiver-video-stalled', 健康采样: [{ 采样时间_ms: 1000,
        连续低帧次数: 3, 接收字节增长: 10, 解码帧增长: 0, 停滞线索: '本端收到数据但未解码出帧', ip: 'secret' }] };
    const { runtime, saved } = fixture({ getReceiverHealth: () => ({ 活跃接收: [], 最近回退: [failure] }) });
    runtime.start();
    await flush();
    runtime.record('SFU接收回退诊断', failure);
    const report = await runtime.report();
    assert.equal(report.SFU接收健康.最近回退[0].健康采样[0].解码帧增长, 0);
    assert.equal(report.当前状态.SFU接收健康, undefined);
    assert.ok(report.当前会话.历史采样.every((sample) => sample.SFU接收健康 === undefined));
    const { api, self, member } = relayFixture();
    member.respond = (_, payload, ack) => ack(null, { ok: true, voiceSessionGeneration: payload.voiceSessionGeneration, report });
    const relayed = await api.collect(self);
    assert.equal(relayed.results[0].数据.SFU接收健康.最近回退[0].健康采样[0].接收字节增长, 10);
    runtime.end();
    const stored = JSON.parse([...saved.values()][0]);
    assert.equal(stored[0].事件.find((event) => event.类型 === 'SFU接收回退诊断').内容.健康采样[0].连续低帧次数, 3);
    assert.doesNotMatch(JSON.stringify([report, relayed, stored]), /secret/);
    runtime.destroy();
});

test('a receiver fallback during export sampling is included in that same report', async () => {
    let finish;
    let health = { 接收健康格式: 1, 活跃接收: [], 最近回退: [] };
    const pc = { getStats: () => new Promise((resolve) => { finish = resolve; }) };
    const { runtime } = fixture({ connections: [pc], getReceiverHealth: () => health });
    runtime.start();
    await flush();
    const pending = runtime.report();
    health = { ...health, 最近回退: [{ 序号: 1, reason: 'receiver-video-stalled', 健康采样: [{ 解码帧增长: 0 }] }] };
    runtime.record('SFU接收回退诊断', health.最近回退[0]);
    finish(new Map());
    assert.equal((await pending).SFU接收健康.最近回退.length, 1);
    runtime.destroy();
});

test('full receiver windows survive the shared node budget before oversized histories are truncated', () => {
    const sample = { 采样时间_ms: 1000, 解码帧数: 100, 完整接收帧数: 100, 接收统计间隔_ms: 2000,
        区间解码帧率: 0, 判定解码帧率: 0, 连续低帧次数: 3, 接收字节增长: 10,
        解码帧增长: 0, 服务器入站字节增长: 20, 服务器出站字节增长: 20 };
    const health = { 接收健康格式: 1,
        活跃接收: Array.from({ length: 8 }, (_, i) => ({ 序号: i + 1, 健康采样: Array(8).fill(sample) })),
        最近回退: Array.from({ length: 3 }, (_, i) => ({ 序号: i + 9, reason: 'receiver-video-stalled', 健康采样: Array(8).fill(sample) })) };
    const report = { SFU接收健康: health, 当前会话: { 历史采样: Array(24).fill({
        共享: Array(8).fill({ 连接: Array(16).fill({ 视频流: Array(16).fill(sample) }) }),
    }) } };
    const safe = sanitizeVoiceDiagnostic(report);
    assert.equal(safe.截断, true, 'the existing 16000-node budget still caps unrelated large histories');
    assert.deepEqual(safe.SFU接收健康, health);
    assert.deepEqual(sanitizeVoiceDiagnostic(safe).SFU接收健康, health);
    assert.ok(Buffer.byteLength(JSON.stringify(safe.SFU接收健康)) < 128 * 1024);
});

test('share observations add bounded transition events to the existing log without per-sample spam', async () => {
    const { runtime } = fixture();
    runtime.start(); await flush();
    const tile = {};
    const make = (fps = 30) => ({ 角色: '观看者', 播放画面: { 页面后台: false, 暂停: false }, 连接: [{ 序号: 1, 路径: 'SFU', 连接状态: 'connected', 视频流: [{ 方向: '接收', 编码: 'video/VP8', 宽: 3840, 高: 2160, 区间解码帧率: fps }] }] });
    runtime.observeShare(tile, make());
    let events = runtime.getLogs().sessions.at(-1).事件;
    const count = events.length;
    for (let i = 0; i < 20; i++) runtime.observeShare(tile, make());
    assert.equal(runtime.getLogs().sessions.at(-1).事件.length, count);
    for (let i = 0; i < 5; i++) runtime.observeShare(tile, make(0));
    runtime.observeShare(tile, make(40));
    const changed = make(40); changed.连接[0].视频流[0].编码 = 'video/H264';
    runtime.observeShare(tile, changed);
    runtime.endShare(tile); runtime.endShare(tile);
    events = runtime.getLogs().sessions.at(-1).事件;
    for (const type of ['共享开始', '共享停止']) assert.equal(events.filter((event) => event.类型 === type).length, 1);
    assert.equal(events.filter((event) => event.类型 === '共享编码变化').length, 2);
    assert.equal(events.some((event) => event.类型 === '共享播放异常'), false, 'FPS samples must not create a second health detector');
    assert.equal(events.find((event) => event.类型 === '共享开始').内容.视频序号, 1);
    runtime.record('共享路径事件', { event: 'subscribe-failed', reason: 'subscription-timeout' });
    assert.equal(runtime.getLogs().sessions.at(-1).事件.at(-1).内容.视频序号, undefined, 'unattributed path events stay call-wide');
    runtime.destroy();
});

test('background, paused, unavailable and stale share metrics do not manufacture stall/recovery events', async () => {
    const { runtime } = fixture(); runtime.start(); await flush(); const tile = {};
    for (const flag of ['background', 'paused', 'stale', 'missing']) {
        for (let i = 0; i < 4; i++) runtime.observeShare(tile, { 角色: '观看者', 播放画面: { 页面后台: flag === 'background', 暂停: flag === 'paused' }, 连接: [{ 序号: 1, 路径: 'SFU', 视频流: [{ 方向: '接收', 统计状态: flag === 'stale' ? '数据过期' : '已采样', 区间解码帧率: flag === 'missing' ? null : 0 }] }] });
    }
    assert.equal(runtime.getLogs().sessions.at(-1).事件.some((event) => event.类型 === '共享播放异常'), false);
    runtime.destroy();
});


test('SFU recovery events reuse the original health decision without attributing an unknown video', async () => {
    const health = { 活跃接收: [] };
    const { runtime } = fixture({ getReceiverHealth: () => health }); runtime.start(); await flush();
    runtime.record('SFU接收异常诊断', { 序号: 9, reason: 'receiver-video-stalled' });
    health.活跃接收 = [{ 序号: 9, 健康采样: [{ 判定有效: false, 判定解码帧率: 30 }] }];
    await runtime.sample();
    assert.equal(runtime.getLogs().sessions.at(-1).事件.some((event) => event.类型 === 'SFU接收恢复诊断'), false);
    health.活跃接收[0].健康采样[0] = { 判定有效: true, 判定解码帧率: 30, 采样时间_ms: Date.now() };
    await runtime.sample(); await runtime.sample();
    const recovered = runtime.getLogs().sessions.at(-1).事件.filter((event) => event.类型 === 'SFU接收恢复诊断');
    assert.equal(recovered.length, 1); assert.equal(recovered[0].内容.视频序号, undefined);
    assert.equal(recovered[0].内容.序号, 9); runtime.destroy();
});

test('destroy cancels a pending share sample before it enumerates audio connections', async () => {
    const connections = [], f = fixture({ connections, shares: [{}] }); let finish, reads = 0, settled = false;
    f.window.VoiceShareDiagnostics.sync = () => new Promise(resolve => { finish = resolve; });
    connections.push({ getStats: async () => { reads++; return new Map(); } });
    const pending = f.runtime.sample(); pending.then(() => { settled = true; }); await flush();
    try {
        f.runtime.destroy(); await flush();
        assert.equal(settled, true, 'module-owned waiting ends without waiting for the shared collector');
        assert.equal(await pending, null); assert.equal(f.timers.size, 0);
        finish({}); await flush(); assert.equal(reads, 0);
    } finally { finish({}); f.runtime.destroy(); }
});

for (const outcome of ['resolve', 'reject']) {
    test(`destroy clears an audio stats timeout and ignores its late ${outcome}`, async () => {
        let finish, settled = false;
        const f = fixture({ connections: [{ getStats: () => new Promise((resolve, reject) => {
            finish = outcome === 'resolve' ? resolve : reject;
        }) }] });
        const pending = f.runtime.sample(); pending.then(() => { settled = true; }); await flush();
        try {
            assert.equal(f.timers.size, 1); f.runtime.destroy(); await flush();
            assert.equal(f.timers.size, 0); assert.equal(settled, true);
            assert.equal(await pending, null);
            finish(outcome === 'resolve' ? new Map() : new Error('obsolete stats')); await flush();
            assert.equal(f.timers.size, 0); assert.equal(f.saved.size, 0);
        } finally { finish(outcome === 'resolve' ? new Map() : new Error('obsolete stats')); f.runtime.destroy(); }
    });
}

test('starting a call cancels a pending idle report instead of combining it with the new call', async () => {
    const f = fixture({ shares: [{}] }); let finish, requests = 0;
    f.window.VoiceShareDiagnostics.sync = () => ++requests === 1 ? new Promise(resolve => { finish = resolve; }) : Promise.resolve({});
    const old = f.runtime.report(); old.catch(() => {}); await flush();
    try {
        f.state.会话.generation = 2; f.state.本机音频.麦克风增益_百分比 = 77;
        f.runtime.start(); await flush();
        finish({});
        await assert.rejects(old, /session-changed/);
        const report = await f.runtime.report();
        assert.ok(report.当前会话); assert.equal(report.当前状态.本机音频.麦克风增益_百分比, 77);
    } finally { finish({}); f.runtime.destroy(); }
});

test('a failed old sampling tick cannot append a failure event to the next call', async () => {
    const f = fixture({ shares: [{}] }); let fail, requests = 0;
    f.window.VoiceShareDiagnostics.sync = () => ++requests === 1 ? new Promise((_resolve, reject) => { fail = reject; }) : Promise.resolve({});
    f.runtime.start(); await flush(); f.runtime.start(); await flush();
    fail(new Error('old share sampling failed')); await flush();
    const logs = f.runtime.getLogs();
    assert.equal(logs.sessions.at(-1).事件.some(event => event.类型 === '采样失败'), false);
    f.runtime.destroy();
});

test('destroyed diagnostics cannot restart sampling or create another call', async () => {
    let reads = 0;
    const f = fixture({ connections: [{ getStats: async () => { reads++; return new Map(); } }] });
    f.runtime.destroy(); f.runtime.start(); await f.runtime.sample(); await flush();
    try {
        assert.equal(reads, 0); assert.equal(f.runtime.getLogs().sessions.length, 0); assert.equal(f.timers.size, 0);
    } finally { f.runtime.destroy(); }
});

test('a current audio stats timeout still reports failure and permits the next sample', async () => {
    const pc = { getStats: () => new Promise(() => {}) }, f = fixture({ connections: [pc] });
    const pending = f.runtime.sample(); await flush();
    [...f.timers.values()][0]();
    const failed = await pending; assert.match(failed.连接[0].状态, /统计读取失败或超时/);
    pc.getStats = async () => new Map();
    const recovered = await f.runtime.sample(); assert.equal(recovered.连接[0].状态, undefined);
    assert.equal(recovered.连接[0].路径, 'P2P'); f.runtime.destroy();
});
test('local uplink observations retain only fresh sending edges and clear with call logs', async () => {
    const key = 'voice-share-uplink-observations-v1';
    const video = { 方向: '发送', 统计状态: '已采样', 码率_Mbps: 0.36, 原生边缘估计发送预算_kbps: 106.47 };
    const edge = { 路径: 'Piik P2P', 连接状态: 'connected', 视频流: [video, { ...video, 统计状态: '数据过期' }] };
    const f = fixture({ shares: [{ 角色: '共享者', 连接: [edge] }, { 角色: '观看者', 连接: [edge] }] });
    f.runtime.start(); await flush();
    await f.runtime.sample();
    const saved = JSON.parse(f.saved.get(key));
    assert.equal(saved.length, 1);
    assert.deepEqual(saved[0].edges, [{ 路径: 'Piik P2P', 码率_Mbps: 0.36, 原生边缘估计发送预算_kbps: 106.47 }]);
    f.runtime.clearLogs();
    assert.deepEqual(JSON.parse(f.saved.get(key)), []);
    f.runtime.destroy();
});
