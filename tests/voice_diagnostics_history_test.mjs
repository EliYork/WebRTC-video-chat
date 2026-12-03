import assert from 'node:assert/strict';
import { mkdtemp, readFile, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createVoiceDiagnosticsHistory } from '../src/utils/VoiceDiagnosticsHistory.js';
import { createVoiceDiagnosticsRelay } from '../src/utils/VoiceDiagnosticsRelay.js';

const keyA = 'a'.repeat(64);
const keyB = 'b'.repeat(64);
const keyC = 'c'.repeat(64);
const stamp = value => new Date(value).toISOString();

function fixture(filePath) {
    let time = Date.parse('2026-11-30T13:49:00Z');
    let members = [];
    const now = () => time;
    const history = createVoiceDiagnosticsHistory({ filePath, now });
    const relay = createVoiceDiagnosticsRelay({
        io: {}, getMembers: () => members, getVoiceOwner: socket => socket.owner, now, history,
    });
    const member = (id, generation, roomId = 'private-room') => {
        const socket = { id, owner: { roomId, peerId: `private-peer-${id}`, voiceSessionGeneration: generation } };
        members.push(socket);
        return socket;
    };
    const leave = (socket, status = '已离开') => {
        history.leave(socket, status);
        members = members.filter(other => other !== socket);
        delete socket.owner;
    };
    const save = (socket, historyKey, started, options = {}) => relay.checkpoint(socket, {
        historyKey, voiceSessionGeneration: socket.owner.voiceSessionGeneration, sentAt: options.sentAt ?? now(), final: options.final,
        report: {
            网页版本: '1.0.7',
            网页构建: 'abcdef1',
            客户端类型: '浏览器',
            当前状态: {
                采样时间: stamp(options.sampleTime ?? now()),
                本机音频: { 静音: false, 处理链: 'unused processing chain', deviceId: 'private-device' },
                连接: [{ 路径: 'P2P', 连接用途: '发送语音和P2P媒体', quality: { lossPercent: options.loss ?? 0, rttMs: 48 },
                    音频流: [{ 方向: '发送', 累计丢包: 632, '区间丢包率_%': null, 音量: 0.02 }] }],
                共享: options.share ? [{ 视频序号: options.share, 角色: '观看者',
                    连接: [{ 路径: 'Piik P2P', 视频流: [{ 区间解码帧率: 2, 区间卡顿时长_ms: options.freeze ?? 0, 码率_Mbps: .3 }] }] }] : [],
            },
            当前会话: { 开始时间: stamp(started), 事件: options.events || [] },
        },
    });
    return { history, member, leave, save, now, advance: amount => { time += amount; } };
}

test('call end uses the owner clock when the server is behind', async () => {
    const f = fixture();
    try {
        const socket = f.member('a', 1);
        const started = f.now() + 1223;
        f.save(socket, keyA, started, { sentAt: started });
        f.advance(1000);
        f.leave(socket);
        assert.equal(f.history.collect({}, keyA).records[0].结束时间, stamp(started + 1000));
    } finally {
        await f.history.close();
    }
});

const event = (time, type, content = {}) => ({ 时间: stamp(time), 类型: type, 内容: content });

test('server keeps two calls, important measurements and two share segments across leave and restart', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'voice-diagnostics-history-'));
    const file = join(dir, 'history.json');
    const f = fixture(file);
    let reopened;
    try {
        const oldest = f.now();
        const first = f.member('a', 1);
        assert.equal(f.save(first, keyA, oldest), true);
        f.leave(first);

        f.advance(5000);
        const previous = f.now();
        const second = f.member('a', 2);
        const viewer = f.member('b', 1);
        assert.equal(f.save(second, keyA, previous), true);
        assert.equal(f.save(viewer, keyB, previous, { loss: 8.24 }), true);
        f.advance(5000);
        const early = f.now();
        const effects = [
            event(early, '共享开始', { 视频序号: 1, 角色: '观看者' }),
            event(early, 'device-refresh-success', { reason: 'manual' }),
            event(early, '共享路径事件', { event: 'signal' }),
            event(early, 'SFU接收异常诊断', { reason: 'receiver-video-stalled',
                健康采样: [{ 采样时间_ms: early, 解码帧增长: 0, 接收字节增长: 512 }] }),
        ];
        assert.equal(f.save(viewer, keyB, previous, { loss: 10, freeze: 804, share: 1, events: effects }), true);
        f.advance(5000);
        effects.push(event(f.now(), '共享停止', { 视频序号: 1, 角色: '观看者' }));
        effects.push(event(f.now(), '共享开始', { 视频序号: 2, 角色: '观看者' }));
        for (let index = 0; index < 12; index++) {
            assert.equal(f.save(viewer, keyB, previous, { share: 2, events: effects }), true);
            f.advance(5000);
        }
        effects.push(event(f.now(), '共享停止', { 视频序号: 2, 角色: '观看者' }));
        f.save(viewer, keyB, previous, { final: true, events: effects });
        f.leave(viewer);
        f.leave(second);
        const latest = f.now();
        const third = f.member('a', 3);
        f.save(third, keyA, latest);
        f.leave(third);
        assert.equal(await f.history.close(), true);

        reopened = createVoiceDiagnosticsHistory({ filePath: file, now: f.now });
        const result = reopened.collect({}, keyA);
        assert.equal(result.ok, true);
        assert.deepEqual(result.records.map(record => record.开始时间), [stamp(latest), stamp(previous)]);
        assert.ok(result.records.every(record => record.状态 === '已离开'));
        const peer = result.records[1].对端[0];
        assert.deepEqual(peer.共享记录.map(row => row.视频序号), [2, 1]);
        assert.ok(peer.共享记录.every(row => row.结束时间));
        assert.ok(peer.采样.length < 12);
        assert.ok(peer.采样.some(sample => sample.连接[0].链路.lossPercent === 10));
        assert.ok(peer.采样.some(sample => sample.共享?.[0].连接[0].视频流[0].区间卡顿时长_ms === 804));
        assert.equal(peer.事件.find(row => row.类型 === 'SFU接收异常诊断').健康采样[0].解码帧增长, 0);
        assert.equal(result.records[1].本机.采样[0].本机音频.静音, false);
        assert.doesNotMatch(JSON.stringify(result), /device-refresh|unused|private|signal|:null/);
        assert.doesNotMatch(await readFile(file, 'utf8'), new RegExp(`${keyA}|${keyB}|private`));
        f.advance(24 * 60 * 60 * 1000);
        assert.deepEqual(reopened.collect({}, keyA).records, []);
    } finally {
        await f.history.close();
        await reopened?.close();
        await unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
        await rmdir(dir);
    }
});

test('retained peer data is scoped to overlapping participants and only the browser key can read it', async () => {
    const f = fixture();
    try {
        const started = f.now();
        const sender = f.member('sender', 1);
        assert.equal(f.save(sender, keyA, started), true);
        f.advance(5000);
        const viewer = f.member('viewer', 1);
        const otherRoom = f.member('unrelated', 1, 'private-other-room');
        assert.equal(f.save(viewer, keyB, f.now()), true);
        assert.equal(f.save(otherRoom, keyC, f.now()), true);
        assert.equal(f.save(sender, keyA, started, { sampleTime: started,
            events: [event(started, '共享开始', { 视频序号: 1 })] }), true);
        assert.deepEqual(f.history.collect({}, keyB).records[0].对端, []);
        f.advance(5000);
        const joinedEvent = event(f.now(), '共享开始', { 视频序号: 2 });
        assert.equal(f.save(sender, keyA, started, { events: [joinedEvent] }), true);
        const authorized = f.history.collect({}, keyB);
        assert.deepEqual(authorized.records[0].对端[0].共享记录.map(row => row.视频序号), [2]);
        assert.deepEqual(f.history.collect({}, keyC).records[0].对端, []);
        assert.deepEqual(f.history.collect({}, 'd'.repeat(64)).records, []);
        assert.equal(f.history.collect({}, {}).reason, 'invalid-history-key');
        f.leave(viewer);
        f.advance(5000);
        assert.equal(f.save(sender, keyA, started, { loss: 99 }), true);
        assert.deepEqual(f.history.collect({}, keyB).records[0].对端, authorized.records[0].对端);
    } finally {
        await f.history.close();
    }
});
