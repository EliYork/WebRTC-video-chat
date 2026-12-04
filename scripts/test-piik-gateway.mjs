/* eslint-disable no-await-in-loop -- Await the real server's asynchronous events. */
import assert from 'node:assert/strict';
import { createPiikMediaGateway } from '../src/utils/PiikMediaGateway.js';
import * as protocol from '../integrations/piik/.build/protocol.mjs';
import { startPiikLocal } from './piik-local-service.mjs';
const piik = await startPiikLocal();
const sockets = new Map();
const socket = (id, roomId) => {
    const events = [];
    const result = {
        id,
        owner: roomId
            ? { roomId, peerId: id, voiceSessionGeneration: 1 }
            : null,
        emit: (name, value) => events.push({ name, value }),
        events,
    };
    sockets.set(id, result);
    return result;
};
let holdCreate = false,
    releaseCreate;
let replaceInvite = false;
let roomWithInvalidInvite;
let lastCreatedRoom;
const gateway = createPiikMediaGateway({
    io: { sockets: { sockets } },
    getVoiceOwner: (s) => s.owner,
    protocol,
    baseURL: piik.baseURL,
    onSharing() {},
    fetchImpl: async (...args) => {
        const response = await fetch(...args);
        if (replaceInvite) {
            replaceInvite = false;
            const room = await response.json();
            roomWithInvalidInvite = room.roomId;
            return Response.json({ ...room, inviteUrl: 'invalid-invite' });
        }
        if (holdCreate) {
            holdCreate = false;
            await new Promise((done) => {
                releaseCreate = done;
            });
        }
        if (response.ok) lastCreatedRoom = (await response.clone().json()).roomId;
        return response;
    },
});
const wait = async (predicate) => {
    for (let i = 0; i < 100; i++) {
        const value = predicate();
        if (value) return value;
        await new Promise((done) => setTimeout(done, 50));
    }
    throw new Error('gateway event timeout');
};
try {
    const a = socket('alice', 'lobby'),
        b = socket('bob', 'lobby'),
        c = socket('charlie', 'game'),
        outsider = socket('outsider');
    await assert.rejects(gateway.request(a, { action: 'publish', routeMode: 'server', quality: protocol.DEFAULT_QUALITY_SETTINGS }), /invalid-route-mode/);
    if (process.env.PIIK_GATEWAY_TEST_SFU === 'true') {
        const forwarding = socket('forwarding-probe', 'forwarding-probe');
        const share = await gateway.request(forwarding, {
            action: 'publish', routeMode: 'auto', quality: protocol.DEFAULT_QUALITY_SETTINGS,
        });
        assert.ok(share.shareId);
        await gateway.request(forwarding, { action: 'stop' });
    } else {
        await assert.rejects(gateway.request(a, { action: 'publish', routeMode: 'auto', quality: protocol.DEFAULT_QUALITY_SETTINGS }), /服务器转发暂不可用/);
    }
    const published = await gateway.request(a, {
        action: 'publish',
        quality: protocol.DEFAULT_QUALITY_SETTINGS,
        roomId: 'game',
        hostToken: 'forged',
    });
    await wait(() =>
        a.events.find(
            (e) =>
                e.name === 'piik:message' &&
                e.value.message.type === 'authenticated'
        )
    );
    assert.deepEqual(gateway.snapshot(b), [
        { id: published.shareId, peerId: 'alice' },
    ]);
    assert.deepEqual(gateway.snapshot(c), []);
    await assert.rejects(
        gateway.request(outsider, {
            action: 'watch',
            shareId: published.shareId,
        }),
        /voice-owner-missing/
    );
    await assert.rejects(
        gateway.request(c, { action: 'watch', shareId: published.shareId }),
        /share-access-denied/
    );
    const viewed = await gateway.request(b, {
        action: 'watch',
        shareId: published.shareId,
    });
    await wait(() =>
        b.events.find(
            (e) =>
                e.name === 'piik:message' &&
                e.value.message.type === 'authenticated'
        )
    );
    await assert.rejects(
        gateway.request(c, {
            action: 'send',
            sessionId: viewed.sessionId,
            message: { type: 'signaling-challenge', sequence: 1 },
        }),
        /media-session-denied/
    );
    await assert.rejects(
        gateway.request(b, {
            action: 'send',
            sessionId: viewed.sessionId,
            message: { type: 'abandon-room' },
        }),
        /media-command-denied/
    );
    assert.ok(
        !JSON.stringify([...a.events, ...b.events]).includes('hostToken')
    );
    assert.ok(
        !JSON.stringify([...a.events, ...b.events]).includes('viewerGrant')
    );
    const report = { action: 'assist-budget', sessionId: viewed.sessionId, limit: 3, availableKbps: 6000, copyKbps: 2400 };
    assert.equal((await gateway.request(b, report)).slots, 0, 'no other viewer needs this stream');
    const another = socket('additional-watcher', 'lobby');
    await gateway.request(another, { action: 'watch', shareId: published.shareId });
    const probe = { action: 'assist-probe', sessionId: viewed.sessionId };
    assert.equal((await gateway.request(b, probe)).permitted, true);
    assert.equal((await gateway.request(b, { ...probe, chunk: 1, data: Buffer.alloc(8192) })).permitted, false);
    for (let chunk = 0; chunk < 5; chunk++) {
        const reply = await gateway.request(b, { ...probe, chunk, data: Buffer.alloc([8192, 16384, 32768, 65536, 65536][chunk]) });
        assert.equal(reply.permitted, true);
    }
    assert.equal((await gateway.request(b, { ...probe, chunk: 5, data: Buffer.alloc(8192) })).permitted, false);
    assert.equal((await gateway.request(b, probe)).permitted, false, 'probe is rate limited');
    assert.equal((await gateway.request(b, report)).slots, 2, 'budget pays for only two copies');
    assert.equal((await gateway.request(b, { ...report, limit: 1 })).slots, 1, 'user ceiling');
    await assert.rejects(gateway.request(another, report), /media-session-denied/);
    await assert.rejects(gateway.request(b, { ...report, limit: 4 }), /invalid-assist-budget/);
    const publisher = socket('second-source', 'lobby');
    const concurrent = await gateway.request(publisher, { action: 'publish', quality: protocol.DEFAULT_QUALITY_SETTINGS });
    const secondWatch = await gateway.request(b, { action: 'watch', shareId: concurrent.shareId });
    await gateway.request(another, { action: 'watch', shareId: concurrent.shareId });
    await wait(() => b.events.some(e => e.value.sessionId === secondWatch.sessionId && e.value.message?.type === 'authenticated'));
    await gateway.request(b, { ...report, limit: 0 });
    const grants = await Promise.all([report, { ...report, sessionId: secondWatch.sessionId }].map(input => gateway.request(b, input)));
    assert.deepEqual(grants.map(grant => grant.slots).sort(), [0, 2], 'parallel streams cannot spend the same upload twice');
    await gateway.request(b, { ...report, limit: 0 });
    assert.equal((await gateway.request(b, { ...report, sessionId: secondWatch.sessionId })).slots, 2);
    gateway.cleanupSocket(publisher);
    const second = await gateway.request(b, {
        action: 'publish',
        quality: protocol.DEFAULT_QUALITY_SETTINGS,
    });
    await wait(() =>
        b.events.find(
            (e) =>
                e.name === 'piik:message' &&
                e.value.sessionId === second.sessionId &&
                e.value.message.type === 'authenticated'
        )
    );
    assert.equal(
        gateway.snapshot(a).length,
        2,
        'independent shares in same channel'
    );
    assert.equal((await gateway.request(b, report)).slots, 0, 'own publication takes priority');
    gateway.cleanupSocket(another);
    gateway.cleanupSocket(a);
    a.owner = null;
    assert.deepEqual(gateway.snapshot(b), [
        { id: second.shareId, peerId: 'bob' },
    ]);
    assert.ok(
        b.events.some(
            (e) =>
                e.name === 'piik:closed' &&
                e.value.sessionId === viewed.sessionId
        )
    );
    b.owner.voiceSessionGeneration++;
    await assert.rejects(
        gateway.request(b, {
            action: 'send',
            sessionId: second.sessionId,
            message: { type: 'signaling-challenge', sequence: 1 },
        }),
        /media-session-denied/
    );
    gateway.cleanupSocket(b);
    assert.deepEqual(gateway.snapshot(b), []);
    const d = socket('dana', 'lobby');
    holdCreate = true;
    const creating = gateway.request(d, {
        action: 'publish',
        quality: protocol.DEFAULT_QUALITY_SETTINGS,
    });
    await wait(() => releaseCreate);
    gateway.cleanupSocket(d);
    releaseCreate();
    await assert.rejects(creating, /publish-cancelled/);
    assert.deepEqual(
        gateway.snapshot(d),
        [],
        'late room allocation cannot restore cancelled publication'
    );
    const publish = () => gateway.request(d, { action: 'publish', quality: protocol.DEFAULT_QUALITY_SETTINGS });
    replaceInvite = true;
    await assert.rejects(publish(), { name: 'ZodError' });
    assert.deepEqual(gateway.snapshot(d), []);
    const reallocated = await fetch(new URL('/api/rooms', piik.baseURL), {
        method: 'POST',
        headers: { Origin: piik.baseURL, 'Content-Type': 'application/json' },
        body: JSON.stringify({ codeEntryPolicy: 'private', preferredRoomId: roomWithInvalidInvite }),
        signal: AbortSignal.timeout(5000),
    });
    assert.equal(reallocated.status, 201);
    assert.equal((await reallocated.json()).roomId, roomWithInvalidInvite,
        'the room is immediately reusable when a creation response fails validation');
    releaseCreate = undefined;
    holdCreate = true;
    const cancelled = assert.rejects(publish(), /publish-cancelled/);
    const releaseCancelled = await wait(() => releaseCreate);
    await gateway.request(d, { action: 'stop' });
    releaseCreate = undefined;
    holdCreate = true;
    const restarting = publish();
    const releaseRestart = await Promise.race([wait(() => releaseCreate), restarting]);
    releaseCancelled();
    await cancelled;
    await assert.rejects(publish(), /already-publishing/, 'cancelled creation cannot release a newer reservation');
    releaseRestart();
    const recovered = await restarting;
    assert.deepEqual(gateway.snapshot(d), [{ id: recovered.shareId, peerId: 'dana' }]);
    const stoppedBeforeAuthentication = lastCreatedRoom;
    assert.ok(!d.events.some(e => e.value.sessionId === recovered.sessionId && e.value.message?.type === 'authenticated'));
    await gateway.request(d, { action: 'stop' });
    await gateway.close();
    const reused = await fetch(new URL('/api/rooms', piik.baseURL), {
        method: 'POST',
        headers: { Origin: piik.baseURL, 'Content-Type': 'application/json' },
        body: JSON.stringify({ codeEntryPolicy: 'private', preferredRoomId: stoppedBeforeAuthentication }),
        signal: AbortSignal.timeout(5000),
    });
    assert.equal(reused.status, 201);
    assert.equal((await reused.json()).roomId, stoppedBeforeAuthentication,
        'stopping before host authentication releases the upstream room');
    process.stdout.write(
        'PASS: real Piik auth, channel isolation, session ownership, multi-publisher, departure, early and invalid invite cleanup, and restart after cancellation\n'
    );
} finally {
    await gateway.close();
    piik.close();
}
