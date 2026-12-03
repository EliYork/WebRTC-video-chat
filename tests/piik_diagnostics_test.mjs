import test from 'node:test';
import assert from 'node:assert/strict';
import { diagnosticConnection } from '../integrations/piik/diagnostics.ts';
import { sanitizeVoiceDiagnostic } from '../src/views/js/shared/voice-diagnostic-schema.js';
import { retainDiagnosticSamples, summarizeDiagnosticSample } from '../src/views/js/shared/voice-diagnostic-history.js';

const snapshot = { connectionState: 'connected', iceConnectionState: 'connected',
    peerId: 'secret-peer', connectionId: 'secret-connection',
    metrics: { sampleTimestampMs: 10000, sampleWindowMs: 2000, codec: 'video/H264',
        framesPerSecond: 60, intervalFramesDecoded: 120, intervalFramesEncoded: 120,
        intervalFramesSent: 110, bitrateKbps: 8000, frameWidth: 1920, frameHeight: 1080,
        localCandidateType: 'host', remoteCandidateType: 'srflx',
        remoteCandidateAddress: 'secret-address', encoderImplementation: 'not-exported',
        powerEfficientEncoder: true, packetLossPercent: 0,
        mediaSourceFramesPerSecond: 29.5, captureFramesPerSecond: 60,
        availableOutgoingKbps: 1850, qualityLimitationReason: 'bandwidth' } };

test('Piik viewer diagnostics preserve derived codec, interval decode, bitrate and actual path without IDs', () => {
    const row = diagnosticConnection(snapshot, false, false, 50);
    assert.equal(row.状态, '已采样');
    assert.equal(row.实际传输路径, 'P2P');
    const video = row.视频流[0];
    assert.equal(video.区间解码帧率, 60);
    assert.equal(video.码率_Mbps, 8);
    assert.equal(video['区间丢包率_%'], 0);
    assert.equal(video.编码, 'video/H264');
    assert.doesNotMatch(JSON.stringify(row), /secret|not-exported/);
    assert.equal(sanitizeVoiceDiagnostic(row).统计来源, 'Piik WebRTC stats');
});

test('only fresh web sender diagnostics expose actual source FPS, encoder limits and estimated uplink', () => {
    const sample = (sending, native, age) =>
        sanitizeVoiceDiagnostic(diagnosticConnection(snapshot, sending, native, age)).视频流[0];
    const web = sample(true, false, 50);
    assert.equal(web.采集实际帧率, 29.5);
    assert.equal(web.编码受限原因, 'bandwidth');
    assert.equal(web.本端连接估计可用上行_Mbps, 1.85);
    for (const [sending, native, age] of [[true, true, 50], [false, false, 50], [true, false, 11000]]) {
        const video = sample(sending, native, age);
        assert.equal(video.采集实际帧率, null);
        assert.equal(video.编码受限原因, null);
        assert.equal(video.本端连接估计可用上行_Mbps, null);
    }
});

test('native output is not mislabeled as measured capture, hardware or encode timing; stale rates become null', () => {
    const row = diagnosticConnection(snapshot, true, true, 100);
    assert.match(row.视频流[0].帧率口径, /原生输出/);
    assert.equal(row.视频流[0].实际帧率, 60);
    assert.equal(row.视频流[0].区间编码帧率, null);
    assert.equal(row.视频流[0].编码能效报告, null);
    assert.equal(row.视频流[0].每帧编解码_ms, null);
    const stale = diagnosticConnection(snapshot, true, true, 11000);
    assert.equal(stale.状态, '数据过期');
    assert.equal(stale.视频流[0].实际帧率, null);
    assert.equal(stale.视频流[0].码率_Mbps, null);
    assert.equal(diagnosticConnection({ ...snapshot, metrics: { sampleTimestampMs: null } }, true, true, 0).状态, '等待视频统计');
});

test('retains observed native edge bandwidth limits and Piik receiver loss denominators separately', () => {
    const metrics = { ...snapshot.metrics, nativeEdgeQualityState: 'degraded', availableOutgoingKbps: 315,
        intervalPacketsReceived: 90, intervalPacketsLost: 10, packetLossPercent: 10 };
    const state = { 采样时间: '2026-11-30T12:00:01.000Z', 共享: [{ 连接: [
        diagnosticConnection({ ...snapshot, metrics }, true, true, 125),
        diagnosticConnection({ ...snapshot, metrics }, false, false, 125),
    ] }] };
    const compact = summarizeDiagnosticSample(sanitizeVoiceDiagnostic(state));
    const [sender, receiver] = compact.共享[0].连接.map(row => row.视频流[0]);
    assert.equal(sender.原生边缘状态, 'degraded');
    assert.equal(sender.原生边缘限速原因, 'bandwidth');
    assert.equal(sender.原生边缘估计发送预算_kbps, 315);
    assert.equal(sender.区间编码帧率, undefined);
    assert.equal(sender.本端连接估计可用上行_Mbps, undefined);
    assert.equal(receiver.区间收包, 90);
    assert.equal(receiver.区间丢包, 10);
    assert.equal(receiver['区间丢包率_%'], 10);
    assert.equal(receiver.原生边缘状态, undefined);
    for (const sample of [
        diagnosticConnection({ ...snapshot, metrics }, true, true, 11000),
        diagnosticConnection({ ...snapshot, metrics: { ...metrics, nativeEdgeQualityState: 'unknown' } }, true, true, 75),
    ]) assert.equal(sample.视频流[0].原生边缘估计发送预算_kbps, null);
    const ordinary = [0, 2, 3, 4, 5, 6].map(second => ({
        采样时间: new Date(Date.UTC(2026, 10, 30, 12, 0, second)).toISOString(),
        共享: [{ 连接: [{ 视频流: [{ 方向: '接收', 宽: 1920, 高: 1080, 实际帧率: 1, '区间丢包率_%': 12 }] }] }],
    }));
    assert.ok(retainDiagnosticSamples([...ordinary, compact]).includes(compact));
});

test('compact diagnostics preserve the selected forwarding rule only for recognized values', () => {
    const report = summarizeDiagnosticSample(sanitizeVoiceDiagnostic({
        采样时间: '2026-12-02T14:18:58.814Z',
        共享: ['auto', 'p2p', 'unrecognized'].map(routeMode => ({ 共享目标: { routeMode } })),
    }));
    assert.deepEqual(report.共享.map(share => share.目标?.routeMode), ['auto', 'p2p', undefined]);
});
