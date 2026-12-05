import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

// Exercise our adapter's asynchronous ownership boundaries without capture,
// browsers, native devices, network services or the optional upstream checkout.
const bundle = await build({
    entryPoints: [fileURLToPath(new URL('../integrations/piik/client.ts', import.meta.url))],
    bundle: true, write: false, format: 'iife', platform: 'browser',
    tsconfigRaw: { compilerOptions: { target: 'ES2022' } },
    plugins: [{ name: 'isolated-piik-peers', setup(builder) {
        builder.onResolve({ filter: /\.deps\/upstream|^\.\/native$/ }, (args) => ({ path: args.path, namespace: 'fixture' }));
        builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: `
            export class HostProvisionalChild {
                prepare({ candidate, profile, stream }) {
                    this.peer?.dispose();
                    this.peer = {
                        peerId: candidate.childPeerId, connectionId: candidate.connectionId, profile, stream,
                        dispose() { this.disposed = true; },
                        async updateCaptureProfile(next) {
                            await this.beforeQuality?.(next);
                            if (this.disposed) return false;
                            this.profile = next;
                            return true;
                        },
                    };
                    window.peers.set(this.peer.peerId, this.peer);
                    return true;
                }
                updateProfile(profile) { return this.peer.updateCaptureProfile(profile); }
                activate() { return { kind: 'promote', peerId: this.peer.peerId, peer: this.peer }; }
                discard() { this.peer?.dispose(); }
            }
            export const createOpaqueId = () => 'native-session';
            export class NativeClient {}
            export class NativeCapableViewerPeer {
                constructor(_ice, events) { window.viewerPeers.push(events); window.nativeViews = (window.nativeViews || 0) + 1; this.nativeSource = window.nativeSource; }
                dispose() {}
            }
            export class ViewerRelay {
                constructor(_ice, _quality, events, _cap, _nat, factory) { this.events = events; this.factory = factory; window.relay = this; }
                prepareChild(rev, candidate) { this.child = this.factory.create(candidate.childPeerId, candidate.connectionId, {}, candidate); return !!this.child; }
                activateChildren(rev, children) { this.children = children; }
                acceptSignal(peerId, payload) { this.lastSignal = [peerId, payload.connectionId]; }
                updateCapacity(limit) { this.limit = limit; }
                dispose() { this.disposed = true; }
            }
            export class NativeSenderPeer {}
            export class NativeSfuPublisher {}
            export class HostSfuRoute {}
            export class ViewerSfuRoute {
                constructor(_peerId, events) { this.events = events; window.viewerSfu = events; }
                accept(update) {
                    if (update.phase === 'prepare') this.events.preparePeer(update.assignment, update.revision, update.candidate);
                    return 'accepted';
                }
                disconnect() {}
            }
            export class ViewerQualityEvidenceReporter { offer() {} offerMetrics() {} }
            export class P2pQualityProbe {
                observe(current, candidate) {
                    if (candidate.incumbentTimestamp && current.sampleTimestampMs !== candidate.incumbentTimestamp)
                        return 'pending';
                    return candidate.probeResult;
                }
                reset() {}
            }
            export const senderQualityEvidenceFromSnapshot = () => null;
            export const sfuPublisherQualityEvidenceFromMetrics = () => null;
            export class ViewerPeer {
                constructor(_ice, events) { window.viewerPeers.push(events); }
                dispose() {}
            }
            export const decodeServerMessage = JSON.parse;
            export const applyVideoCaptureProfile = async () => {};
            export const captureFramerateCeiling = size => size.width * size.height <= 9_437_184 ? 60 : 0;
            export const VIDEO_CAPTURE_LIMITS = { maxVideoBitrate: 50_000_000 };
            export const createNativeCapture = () => ({stop(){},isActive(){return false},get(){return null},audioDiagnostics(){return null},captureDiagnostics(){return null}});
        ` }));
    } }],
});
const flush = () => new Promise((resolve) => setImmediate(resolve));
function fixture(options = {}, desktop = false, { consent = true, trained = true } = {}) {
    const peers = new Map();
    const timers = new Map();
    let nextTimer = 0;
    const window = {
        peers,
        viewerPeers: [],
        setTimeout(callback, delay) { timers.set(++nextTimer, { callback, delay }); return nextTimer; },
        clearTimeout(id) { timers.delete(id); },
    };
    const settings = new Map();
    const saved = new Map();
    if (desktop) {
        window.nativeSource = { client: { health: { nativeMedia: { encodedRelayOnly: true } } }, connectionId: 'upstream', generation: 1, codec: 'h264' };
        saved.set('voice-media-assist', String(consent));
        if (trained) saved.set('voice-relay-network-history', JSON.stringify(Array(3).fill({ net: 'wifi', time: Date.now(), kbps: 16000 })));
        for (const key of ['[data-media-assist]', '[data-media-copies]']) settings.set(key, {
            closest: () => ({}), addEventListener(type, fn) { this[type] = fn; },
        });
    }
    const context = vm.createContext({ window, crypto: globalThis.crypto, performance, AbortController,
        localStorage: { getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value) },
        EliYorkDesktop: desktop ? { waitForNativeShare() {}, getMediaNetwork: async () => ({ key: 'wifi', loadKbps: 1000, cpuBusy: 0.25 }) } : null,
        document: { querySelector: key => settings.get(key), visibilityState: 'visible' } });
    vm.runInContext(bundle.outputFiles[0].text, context);
    const events = new Map(), requests = [], delayed = new Map(), warnings = [];
    const socket = { connected: true,
        on(name, handler) { events.set(name, handler); },
        timeout() { return this; },
        emit(_event, input, reply) {
            assert.ok(this.connected, 'Disconnected requests must not enter the reconnect buffer');
            requests.push(input);
            if (input.action === 'list') reply(null, { ok: true, shares: [] });
            else if (input.action === 'assist-probe') reply(null, { ok: true, permitted: true });
            else if (input.action === 'assist-budget') reply(null, { ok: true, slots: Math.min(2, input.limit) });
            else if (input.action === 'publish' || input.action === 'watch') delayed.set(input.action, reply);
            else reply(null, { ok: false, reason: 'voice-owner-missing' });
        },
    };
    const runtime = context.window.PiikScreenMedia.createRuntime({ onWarning: (...args) => warnings.push(args), ...options });
    runtime.attachSocket(socket);
    const runTimer = () => {
        const [id, timer] = timers.entries().next().value;
        timers.delete(id);
        timer.callback();
        return timer.delay;
    };
    return {runtime, socket, events, requests, delayed, peers, timers, runTimer, settings, window,
        viewerPeers: window.viewerPeers, get viewerSfu() { return window.viewerSfu; }};
}
const stream = {getVideoTracks: () => [{getSettings: () => ({width: 1280, height: 720}), readyState: 'live'}]};

test('fixed browser ceilings survive small capture windows and automatic sizes fit the encoder', async () => {
    await Promise.all([
        ['720p', 641, 479, 1280, 720], ['1440p', 641, 479, 2560, 1440],
        ['auto', 1501, 901, 1500, 900], ['auto', 7680, 4320, 3840, 2160],
        ['auto', 4320, 7680, 2160, 3840],
    ].map(async ([preset, width, height, expectedWidth, expectedHeight]) => {
        const { runtime, requests, delayed } = fixture();
        const video = { readyState: 'live', getSettings: () => ({ width, height }) };
        const start = runtime.publish({ getVideoTracks: () => [video] }, { resolutionPreset: preset, frameRate: 60 });
        const { resolution } = requests.find(input => input.action === 'publish').quality;
        assert.deepEqual([resolution.width, resolution.height], [expectedWidth, expectedHeight]);
        delayed.get('publish')(null, { ok: true, sessionId: 'host', shareId: 'share' });
        await start;
        runtime.leave();
    }));
});

test('cancelled publication safely handles a late acknowledgement and denied cleanup', async () => {
    const {runtime, requests, delayed} = fixture();
    const publishing = runtime.publish(stream, {frameRate: 30});
    const profile = requests.find(input => input.action === 'publish').quality;
    assert.equal(profile.maxAudioBitrate, 256_000);
    assert.equal(profile.maxBitrate, 50_000_000, 'automatic mode advertises an encoder ceiling of 50 Mbps');
    const cancelled = assert.rejects(publishing, /取消/);
    runtime.leave();
    delayed.get('publish')(null, {ok: true, sessionId: 'retired', shareId: 'old-share'});
    await cancelled;
    await flush();
    assert.ok(requests.some(input => input.action === 'close' && input.sessionId === 'retired'));
    assert.equal(runtime.snapshot().sharing, false);
    assert.equal(runtime.snapshot().原生共享音频, null);
});

test('departed viewer safely closes a late watch acknowledgement after authorization ends', async () => {
    const {runtime, events, requests, delayed} = fixture();
    runtime.setSession({roomId: 'lobby', peerId: 'me', voiceSessionGeneration: 1});
    await flush();
    events.get('piik:shares')([{id: 'share', peerId: 'another'}]);
    assert.ok(delayed.has('watch'));
    runtime.leave();
    delayed.get('watch')(null, {ok: true, sessionId: 'late-viewer'});
    await flush();
    assert.ok(requests.some(input => input.action === 'close' && input.sessionId === 'late-viewer'));
    assert.equal(runtime.snapshot().viewing, 0);
});

test('disconnected publication is rejected before it can queue in Socket.IO', async () => {
    const {runtime, socket, requests} = fixture();
    socket.connected = false;
    await assert.rejects(runtime.publish(stream, {frameRate: 30}), /连接已断开/);
    assert.equal(requests.length, 0);
    runtime.leave();
});

test('a late acknowledgement from an earlier reconnect cannot stop the recovered publication', async () => {
    let failures = 0;
    const { runtime, events, requests, delayed } = fixture({
        onPublicationFailure() { failures++; runtime.stopPublishing(); },
    });
    const reconnect = (voiceSessionGeneration) => {
        events.get('disconnect')();
        runtime.setSession({ roomId: 'lobby', peerId: 'me', voiceSessionGeneration });
    };
    reconnect(1);
    const first = runtime.publish(stream, { frameRate: 30 });
    delayed.get('publish')(null, { ok: true, sessionId: 'first', shareId: 'first-share' });
    await first;
    reconnect(2);
    const stale = delayed.get('publish');
    reconnect(3);
    delayed.get('publish')(null, { ok: true, sessionId: 'latest', shareId: 'latest-share' });
    await flush();
    stale(null, { ok: true, sessionId: 'stale', shareId: 'stale-share' });
    await flush();
    assert.equal(failures, 0);
    assert.equal(runtime.snapshot().sharing, true);
    assert.ok(requests.some(input => input.action === 'close' && input.sessionId === 'stale'));
    assert.ok(!requests.some(input => input.action === 'close' && input.sessionId === 'latest'));
    runtime.leave();
});

test('a closed viewer is retried without a list broadcast, and stop cancels further retries', async () => {
    const { runtime, events, requests, delayed, timers, runTimer } = fixture();
    runtime.setSession({ roomId: 'lobby', peerId: 'me', voiceSessionGeneration: 1 });
    await flush();
    const share = { id: 'share', peerId: 'another' };
    const watchers = () => requests.filter(input => input.action === 'watch').length;
    events.get('piik:shares')([share]);
    delayed.get('watch')(null, { ok: true, sessionId: 'first' });
    await flush();
    events.get('piik:closed')({ sessionId: 'first' });
    assert.equal(timers.size, 1);
    assert.equal(runTimer(), 500);
    assert.equal(watchers(), 2);
    delayed.get('watch')(null, { ok: true, sessionId: 'replacement' });
    await flush();
    assert.equal(runtime.snapshot().viewing, 1);

    events.get('piik:closed')({ sessionId: 'replacement' });
    assert.equal(timers.size, 1);
    events.get('piik:shares')([]);
    assert.equal(timers.size, 0);
    assert.equal(watchers(), 2);
    runtime.leave();
});

test('failed watch retries back off and stop after the retry limit', async () => {
    const { runtime, events, requests, delayed, timers, runTimer } = fixture();
    runtime.setSession({ roomId: 'lobby', peerId: 'me', voiceSessionGeneration: 1 });
    await flush();
    const share = { id: 'share', peerId: 'another' };
    events.get('piik:shares')([share]);
    delayed.get('watch')(null, { ok: false, reason: 'temporary' });
    await flush();
    for (const delay of [500, 1500, 3000]) {
        assert.equal(runTimer(), delay);
        delayed.get('watch')(null, { ok: false, reason: 'temporary' });
        // eslint-disable-next-line no-await-in-loop -- Each retry is scheduled by the previous failure.
        await flush();
    }
    assert.equal(timers.size, 0);
    events.get('piik:shares')([share]);
    assert.equal(requests.filter(input => input.action === 'watch').length, 4);
    assert.equal(runtime.retryWatch('absent'), false);
    assert.equal(runtime.retryWatch('another'), true);
    assert.equal(requests.filter(input => input.action === 'watch').length, 5);
    delayed.get('watch')(null, { ok: true, sessionId: 'manual-retry' });
    await flush();
    assert.equal(runtime.snapshot().viewing, 1);
    runtime.leave();
});

test('a viewer leaving during a quality change does not roll back the other viewers', async () => {
    const { runtime, events, delayed, peers } = fixture();
    const original = { getVideoTracks: () => [{ readyState: 'live', getSettings: () => ({ width: 1920, height: 1080 }) }] };
    const publishing = runtime.publish(original, { frameRate: 60 });
    delayed.get('publish')(null, { ok: true, sessionId: 'host', shareId: 'share' });
    await publishing;

    const route = (revision, phase, childPeerIds, childPeerId) => events.get('piik:message')({
        sessionId: 'host',
        message: { type: 'route-update', revision, phase, assignment: { childPeerIds },
            candidate: { childPeerId, connectionId: childPeerId } },
    });
    route(1, 'prepare', ['leaving'], 'leaving');
    route(1, 'active', ['leaving']);
    route(2, 'prepare', ['leaving', 'remaining'], 'remaining');
    route(2, 'active', ['leaving', 'remaining']);
    route(3, 'prepare', ['leaving', 'remaining', 'superseded'], 'superseded');
    let resume;
    const wait = new Promise((resolve) => { resume = resolve; });
    peers.get('leaving').beforeQuality = () => wait;
    peers.get('superseded').beforeQuality = () => wait;
    const update = runtime.updateWeb(original, { resolutionPreset: '720p', frameRate: 30, maxBitrate: 6_000_000 });
    await flush();
    assert.equal(peers.get('remaining').profile.resolution.height, 720);
    route(4, 'prepare', ['remaining', 'joining'], 'joining');
    route(4, 'active', ['remaining', 'joining']);
    resume();
    await update;

    assert.equal(peers.get('leaving').disposed, true);
    assert.equal(peers.get('superseded').disposed, true);
    assert.equal(peers.get('remaining').profile.resolution.height, 720);
    assert.equal(peers.get('joining').profile.resolution.height, 720);
    runtime.leave();
});

test('returning to automatic size reads the released track and retains its aspect ratio on bitrate edits', async () => {
    let settings = { width: 1280, height: 720 };
    let releaseCount = 0;
    const track = { readyState: 'live', getSettings: () => settings, applyConstraints: async constraints => {
        assert.equal(constraints.width.max, undefined);
        releaseCount++;
        settings = { width: 2561, height: 1081 };
    } };
    const capture = { getVideoTracks: () => [track] };
    const { runtime, events, delayed, peers } = fixture();
    const publishing = runtime.publish(capture, { resolutionPreset: '720p', frameRate: 30 });
    delayed.get('publish')(null, { ok: true, sessionId: 'host', shareId: 'share' });
    await publishing;
    for (const phase of ['prepare', 'active']) events.get('piik:message')({ sessionId: 'host',
        message: { type: 'route-update', revision: 1, phase, assignment: { childPeerIds: ['viewer'] },
            candidate: { childPeerId: 'viewer', connectionId: 'edge' } } });
    await runtime.updateWeb(capture, { resolutionPreset: 'auto', frameRate: 30 });
    // Chromium's constrained settings can be smaller than the ceiling on a wide tab.
    settings = { width: 2500, height: 1056 };
    await runtime.updateWeb(capture, { resolutionPreset: 'auto', frameRate: 15, maxBitrate: 6_000_000 });
    assert.equal(releaseCount, 1);
    const { resolution, maxFramerate } = peers.get('viewer').profile;
    assert.deepEqual([resolution.width, resolution.height, maxFramerate], [2560, 1080, 15]);
    runtime.leave();
});

test('automatic routing requires comparable quality before committing a prepared direct route', async () => {
    const { runtime, events, delayed, requests, viewerPeers } = fixture();
    runtime.setSession({ roomId: 'lobby', peerId: 'viewer', voiceSessionGeneration: 1 });
    await flush();
    events.get('piik:shares')([{ id: 'share', peerId: 'publisher' }]);
    delayed.get('watch')(null, { ok: true, sessionId: 'view' });
    await flush();
    const signal = message => events.get('piik:message')({ sessionId: 'view', message });
    const assignment = { upstream: { kind: 'peer', peerId: 'host' }, childPeerIds: [] };
    signal({ type: 'authenticated', peerId: 'viewer', routePolicy: { peerOnly: false }, routeRevision: 1,
        routeAssignment: assignment, connectionId: 'current' });
    const stats = probeResult => ({ connectionState: 'connected', metrics: { sampleTimestampMs: 1, probeResult } });
    viewerPeers[0].onUpdate(stats('pending'));
    for (const [revision, result] of [[2, 'rejected'], [3, 'approved']]) {
        const connectionId = `candidate-${revision}`;
        signal({ type: 'route-update', phase: 'prepare', revision, assignment,
            candidate: { connectionId, qualityProbe: true } });
        const candidate = viewerPeers.at(-1);
        const reports = () => requests.map(request => request.message).filter(message => message?.revision === revision);
        assert.equal(candidate.onFirstDecodedFrame(connectionId), false);
        candidate.onUpdate(stats('pending'));
        assert.ok(!reports().some(message => message.type === 'route-ready'));
        candidate.onUpdate(stats(result));
        if (result === 'approved') assert.equal(reports().find(message => message.type === 'route-ready')?.qualityApproved, true);
        else assert.equal(reports().find(message => message.type === 'route-failed')?.connectionId, connectionId);
    }
    runtime.leave();
});

test('automatic return to direct uses fresh SFU samples and skips comparison only if the relay stops', async () => {
    const scenario = fixture();
    const { runtime, events, delayed, requests, viewerPeers } = scenario;
    runtime.setSession({ roomId: 'lobby', peerId: 'viewer', voiceSessionGeneration: 1 });
    await flush();
    events.get('piik:shares')([{ id: 'share', peerId: 'publisher' }]);
    delayed.get('watch')(null, { ok: true, sessionId: 'view' });
    await flush();
    const signal = message => events.get('piik:message')({ sessionId: 'view', message });
    const relay = { upstream: { kind: 'sfu' }, sfuPublicationGeneration: 1, childPeerIds: [] };
    const direct = { upstream: { kind: 'peer', peerId: 'host' }, childPeerIds: [] };
    signal({ type: 'authenticated', peerId: 'viewer', routePolicy: { peerOnly: false }, routeRevision: 1,
        routeAssignment: relay });
    const sfu = scenario.viewerSfu;
    sfu.onSfuStream({ ...stream, getAudioTracks: () => [] }, relay, true, 1);
    sfu.onSfuUpdate({ sampleTimestampMs: 1000 }, 1);
    const prepare = revision => {
        const id = `direct-${revision}`;
        signal({ type: 'route-update', phase: 'prepare', revision, assignment: direct,
            candidate: { connectionId: id, qualityProbe: false } });
        const peer = viewerPeers.at(-1);
        assert.equal(peer.onFirstDecodedFrame(id), false);
        const reports = type => requests.map(request => request.message)
            .find(message => message?.revision === revision && message.type === type);
        assert.equal(reports('route-ready'), undefined);
        return { peer, reports };
    };
    const sample = (probeResult, incumbentTimestamp) => ({ connectionState: 'connected',
        metrics: { sampleTimestampMs: incumbentTimestamp + 50, incumbentTimestamp, probeResult } });

    const poor = prepare(2);
    sfu.onSfuUpdate({ sampleTimestampMs: 2000 }, 1);
    poor.peer.onUpdate(sample('rejected', 2000));
    assert.equal(poor.reports('route-failed')?.connectionId, 'direct-2');
    assert.equal(poor.reports('route-ready'), undefined);

    const good = prepare(3);
    sfu.onSfuUpdate({ sampleTimestampMs: 3000 }, 1);
    good.peer.onUpdate(sample('approved', 3000));
    assert.equal(good.reports('route-ready')?.qualityApproved, true);

    const rescue = prepare(4);
    sfu.onSfuUpdate(null, 0);
    assert.equal(rescue.reports('route-ready'), undefined);
    sfu.onSfuUpdate(null, 1);
    assert.ok(rescue.reports('route-ready'));
    assert.equal(rescue.reports('route-ready').qualityApproved, undefined);
    runtime.leave();
});

for (const withdrawal of ['consent cleared', 'own share started']) test('native viewer withdraws its encoded child: ' + withdrawal, async () => {
    const routeEvents = [];
    const f = fixture({ getVoiceQuality: () => ({ status: 'good' }), onRouteEvent: e => routeEvents.push(e) }, true);
    f.runtime.setSession({ roomId: 'lobby', peerId: 'viewer', voiceSessionGeneration: 1 });
    await flush();
    f.events.get('piik:shares')([{ id: 'share', peerId: 'publisher' }]);
    f.delayed.get('watch')(null, { ok: true, sessionId: 'view' });
    await flush();
    const signal = message => f.events.get('piik:message')({ sessionId: 'view', message });
    const direct = { upstream: { kind: 'peer', peerId: 'host' }, childPeerIds: [] };
    signal({ type: 'authenticated', peerId: 'viewer', routePolicy: { peerOnly: true },
        qualitySettings: {}, connectionId: 'upstream', routeRevision: 1, routeAssignment: direct });
    const peer = f.viewerPeers.at(-1);
    peer.onFirstDecodedFrame('upstream');
    peer.onUpdate({ connectionState: 'connected', metrics: { bitrateKbps: 2000, sampleTimestampMs: Date.now() } });
    await flush();
    assert.equal(f.window.relay.limit, 2);
    const assignment = { ...direct, childPeerIds: ['child'] };
    signal({ type: 'route-update', phase: 'prepare', revision: 2, assignment,
        candidate: { transport: 'direct', connectionId: 'downstream', childPeerId: 'child' } });
    assert.ok(f.window.relay.child);
    signal({ type: 'signal', fromPeerId: 'child', payload: { connectionId: 'downstream' } });
    assert.deepEqual(Array.from(f.window.relay.lastSignal), ['child', 'downstream']);
    signal({ type: 'route-update', phase: 'active', revision: 2, assignment });
    assert.equal(f.runtime.snapshot().relay, true);
    if (withdrawal === 'own share started') {
        const publishing = f.runtime.publish(stream, { resolutionPreset: '720p' });
        assert.equal(routeEvents.at(-1).reason, 'own-share-start');
        assert.equal(routeEvents.at(-1).下游数量, 1);
        assert.equal(f.requests.at(-2).limit, 0);
        f.delayed.get('publish')(null, { ok: false, reason: 'cancelled' });
        await assert.rejects(publishing);
    } else {
        const toggle = f.settings.get('[data-media-assist]');
        toggle.checked = false;
        toggle.change();
        assert.equal(f.requests.at(-1).limit, 0);
    }
    assert.equal(f.window.relay.disposed, true);
    assert.equal(f.runtime.snapshot().relay, false);
    f.runtime.leave();
});

async function startViewer(f) {
    f.runtime.setSession({ roomId: 'lobby', peerId: 'viewer', voiceSessionGeneration: 1 });
    await flush();
    f.events.get('piik:shares')([{ id: 'share', peerId: 'publisher' }]);
    f.delayed.get('watch')(null, { ok: true, sessionId: 'view' });
    await flush();
    f.events.get('piik:message')({ sessionId: 'view', message: {
        type: 'authenticated', peerId: 'viewer', routePolicy: { peerOnly: true }, qualitySettings: {},
        connectionId: 'upstream', routeRevision: 1, routeAssignment: { upstream: { kind: 'peer', peerId: 'host' }, childPeerIds: [] },
    } });
    const peer = f.viewerPeers.at(-1);
    peer.onFirstDecodedFrame('upstream');
    peer.onUpdate({ connectionState: 'connected', metrics: { bitrateKbps: 3000, sampleTimestampMs: Date.now() } });
    await flush();
}
test('Windows viewing without assist consent uses browser playback and sends no probe', async () => {
    const f = fixture({ getVoiceQuality: () => ({ status: 'good' }) }, true, { consent: false });
    await startViewer(f);
    assert.equal(f.window.nativeViews || 0, 0);
    assert.equal(f.requests.some(r => r.action === 'assist-probe'), false);
    f.runtime.leave();
});
test('a pure viewer can qualify for one first copy from acknowledged probe data', async () => {
    const f = fixture({ getVoiceQuality: () => ({ status: 'good' }) }, true, { trained: false });
    await startViewer(f);
    for (let i = 0; i < 4; i++) {
        const delay = [...f.timers.entries()].find(([, timer]) => timer.delay === 50);
        if (!delay) break;
        f.timers.delete(delay[0]); delay[1].callback();
        await flush();
    }
    const budget = f.requests.find(r => r.action === 'assist-budget');
    assert.equal(budget?.limit, 1);
    assert.ok(budget.availableKbps >= budget.copyKbps);
    assert.ok(f.requests.reduce((n, r) => n + (r.data?.byteLength || 0), 0) <= 184 * 1024);
    f.runtime.leave();
});
