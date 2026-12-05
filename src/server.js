import fs from 'fs';
import { brotliCompressSync, constants as zlibConstants } from 'node:zlib';
import express from 'express';
import helmet from 'helmet';
import { randomUUID } from 'node:crypto';

import dotenv from 'dotenv';
dotenv.config();

import { createWebServer } from './utils/WebServer.js';
import { createMediaReadiness } from './utils/MediaReadiness.js';
import { createRoomAssets, getRoomAssetVersions } from './utils/RoomAssets.js';

import { Server as SocketServer } from 'socket.io';
import { ExpressPeerServer } from 'peer';
import { createPeerWebSocketServer } from './utils/PeerWebSocketServer.js';
import { createVoicePeerBindings } from './utils/VoicePeerIdentity.js';

import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

import Logger from './utils/Log.js';

import { iceServers as iceServersList } from './utils/iceServers.js';
import { createTurnCredentials } from './utils/TurnCredentials.js';
import { createChatRateLimiter } from './utils/ChatRateLimit.js';
import { createPresenceUpdateLimiter } from './utils/PresenceUpdateLimiter.js';
import { validateSocketPacket } from './utils/SocketPacketValidation.js';
import { createChatHistoryStore } from './utils/ChatHistoryStore.js';
import {
    emitViewCursorRemove,
    getViewChatSocketRoom,
    resolveOwnedViewChatRoom,
    switchViewChatRoom,
} from './utils/ViewChatRoomLifecycle.js';
import { createVoiceCallSignaling } from './utils/VoiceCallSignaling.js';
import { createVoiceDiagnosticsHistory } from './utils/VoiceDiagnosticsHistory.js';
import { createVoiceDiagnosticsRelay } from './utils/VoiceDiagnosticsRelay.js';
import { readScreenSfuConfig } from './utils/ScreenSfuBudget.js';
import { createScreenSfuService } from './utils/ScreenSfuService.js';
import { createPiikMediaGateway } from './utils/PiikMediaGateway.js';
import { createDesktopDownload, watchDesktopReleases } from './utils/DesktopDownload.js';
import {
    bindSocketDisconnectLifecycle,
    removeOwnedPresenceMember,
} from './utils/SocketDisconnectLifecycle.js';
// import { getMemoryUsageMessage, getCpuUsageMessage } from "./utils/LogMemoryUsage.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const webVersion = JSON.parse(fs.readFileSync(join(__dirname, '../package.json'), 'utf8')).version;
let webRevision = null;
try {
    const build = JSON.parse(fs.readFileSync(join(__dirname, '../voice-build-manifest.json'), 'utf8'));
    const revision = build.frontendRevision || build.revision;
    if (/^[a-f0-9]{7,40}$/.test(revision)) webRevision = revision;
} catch { /* Local development need not have a deployment manifest. */ }

const HOST = process.env.HOST || 'localhost';
const PORT = process.env.PORT || 443;

const app = express();
const { server: httpServer, useHttps } = createWebServer(app, { root: join(__dirname, '..') });
const turnCredentials = createTurnCredentials();

const io = new SocketServer(httpServer);

const peerBindings = createVoicePeerBindings();
const peerServer = ExpressPeerServer(httpServer, {
    path: '/',
    proxied: true,
    createWebSocketServer: options => createPeerWebSocketServer({
        ...options, bindings: peerBindings,
        canRelay: (sender, recipient) => voiceCallSignaling.canRelay(sender, recipient),
    }),
});
peerServer.on('connection', peerBindings.register);

const Log = new Logger(process.env.ENV);
// Release ZIPs exclude runtime logs; initialize the directory before SFU startup logging.
fs.mkdirSync(dirname(Log.logFilePath), { recursive: true });
// PeerJS forwards malformed client messages as error events. Keep a bad
// signaling packet from becoming an unhandled process-wide exception.
peerServer.on('error', (error) => Log.warn(`[peerjs] ${error?.message || error}`));

app.use((req, res, next) => {
    res.locals.cspNonce = randomUUID().replaceAll('-', '');
    next();
});
app.use((req, res, next) =>
    helmet({
        contentSecurityPolicy: {
            directives: {
                defaultSrc: ["'self'"],
                scriptSrc: [
                    "'self'",
                    // RNNoise compiles WASM inside its AudioWorklet; JS eval stays blocked.
                    "'wasm-unsafe-eval'",
                    `'nonce-${res.locals.cspNonce}'`,
                ],
                styleSrc: ["'self'", "'unsafe-inline'"],
                fontSrc: ["'self'", 'data:'],
                connectSrc: [
                    "'self'",
                    ...(process.env.PIIK_ENABLED === 'true'
                        ? Array.from({ length: 10 }, (_, index) => `http://127.0.0.1:${39721 + index}`)
                        : []),
                    'ws:',
                    'wss:',
                ],
                imgSrc: ["'self'", 'data:', 'blob:'],
                mediaSrc: ["'self'", 'blob:'],
                workerSrc: ["'self'", 'blob:'],
                objectSrc: ["'none'"],
                upgradeInsecureRequests: useHttps ? [] : null,
            },
        },
        crossOriginEmbedderPolicy: false,
        strictTransportSecurity: useHttps,
    })(req, res, next)
);
app.use('/peerjs', peerServer);

const CHANNELS = [
    {
        slug: 'lobby',
        name: '大厅',
        description: '日常集合和临时闲聊。',
    },
    {
        slug: 'game',
        name: '游戏开黑',
        description: '开局前集合，边玩边说。',
    },
    {
        slug: 'project',
        name: '项目讨论',
        description: '同步想法、排查问题和看屏幕。',
    },
    {
        slug: 'screen',
        name: '一起看屏幕',
        description: '专门用来共享屏幕和一起看内容。',
    },
    {
        slug: 'idle',
        name: '发呆挂机',
        description: '不一定说话，在线就行。',
    },
];

const getChannel = (slug) => CHANNELS.find((channel) => channel.slug === slug);
const voiceCallSignaling = createVoiceCallSignaling({
    io,
    authorizePeer: peerBindings.authorizes,
    logger: Log,
    onScreenShareChange: (event) => syncPresenceScreenSharing(event),
    resolveRoomId: (roomId) => getChannel(roomId)?.slug,
});
const piikEnabled = process.env.PIIK_ENABLED === 'true';
const piikBaseURL = process.env.PIIK_INTERNAL_URL || 'http://127.0.0.1:17887';
const piikMedia = piikEnabled ? createPiikMediaGateway({
    io,
    getVoiceOwner: socket => voiceCallSignaling.getVoiceOwner(socket),
    protocol: await import('../integrations/piik/.build/protocol.mjs'),
    baseURL: piikBaseURL,
    warn: (message) => Log.warn(`[piik] ${message}`),
    onSharing: (socket, sharing, owner) => voiceCallSignaling.updateScreenShare({ sharing, voiceSessionGeneration: owner.voiceSessionGeneration }, socket),
}) : undefined;
let screenSfuConfig;
let sfuConfigValid = true;
try {
    screenSfuConfig = readScreenSfuConfig(piikEnabled ? { SFU_ENABLED: 'false' } : process.env);
} catch (error) {
    sfuConfigValid = false;
    Log.error(`[sfu] invalid bandwidth/configuration; using P2P until reviewed: ${error.message}`);
    screenSfuConfig = readScreenSfuConfig({ SFU_ENABLED: 'false' });
}
const voiceDiagnosticsHistory = createVoiceDiagnosticsHistory({
    filePath: process.env.VOICE_DIAGNOSTICS_HISTORY_FILE || join(__dirname, '..', 'data', 'voice-diagnostics-history.json'),
    logger: Log,
});
const voiceDiagnostics = createVoiceDiagnosticsRelay({
    io,
    getVoiceOwner: (socket) => voiceCallSignaling.getVoiceOwner(socket),
    history: voiceDiagnosticsHistory,
});
const screenSfu = createScreenSfuService({
    config: screenSfuConfig,
    getVoiceOwner: (socket) => voiceCallSignaling.getVoiceOwner(socket),
    logger: Log,
});
if (piikEnabled) Log.info('[screen-media] provider=piik');
else {
    Log.info(`[screen-media] provider=legacy (PIIK_ENABLED is not true), SFU ${screenSfuConfig.enabled ? 'enabled' : 'disabled'}`);
    if (screenSfuConfig.enabled) void screenSfu.start().catch(() => {});
}
const getMediaReadiness = createMediaReadiness({
    piikEnabled, piikBaseURL,
    screenSfu, sfuConfigValid,
});
const health = async (_req, res) => {
    const readiness = await getMediaReadiness();
    res.set('Cache-Control', 'no-store').json({ ok: true, build: process.env.VOICE_BUILD_ID || 'development', ...readiness });
};
app.get('/healthz', health);
app.get('/readyz', async (_req, res) => {
    const readiness = await getMediaReadiness();
    res.status(readiness.mediaReady ? 200 : 503).set('Cache-Control', 'no-store')
        .json({ ok: readiness.mediaReady, build: process.env.VOICE_BUILD_ID || 'development', ...readiness });
});
const CHAT_HISTORY_LIMIT = 50;
const CHAT_MESSAGE_MAX_LENGTH = 500;
const onlineMembersByRoom = new Map();
const chatRateLimiter = createChatRateLimiter({});
const shareStartRateLimiter = createChatRateLimiter({ maxMessages: 12, windowMs: 10000 });
const chatHistoryStore = createChatHistoryStore({
    filePath:
        process.env.CHAT_HISTORY_FILE ||
        join(__dirname, '..', 'data', 'chat-history.json'),
    limit: CHAT_HISTORY_LIMIT,
    logger: Log,
    onPersistenceChange: status => io.to(getViewChatSocketRoom(status.roomId)).emit('chat:persistence', status),
});

const getChatHistory = (roomId) => chatHistoryStore.get(roomId);
const saveChatMessage = (message) => chatHistoryStore.append(message);

const createChatMessageId = () =>
    `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

const normalizeSenderName = (senderName) => {
    const normalized = String(senderName || '')
        .trim()
        .slice(0, 32);
    return normalized || 'Guest';
};

const normalizeChatContent = (content) =>
    String(content || '')
        .trim()
        .slice(0, CHAT_MESSAGE_MAX_LENGTH);

const getOnlineMembers = (roomId) =>
    Array.from((onlineMembersByRoom.get(roomId) || new Map()).values());

const getPresenceSnapshot = () => ({
    channels: CHANNELS.map((channel) => ({
        slug: channel.slug,
        count: getOnlineMembers(channel.slug).length,
        members: getOnlineMembers(channel.slug),
    })),
});

const emitPresenceToSocket = (socket) => {
    const owner = voiceCallSignaling.getVoiceOwner(socket);
    socket.emit('presence:state', {
        ...getPresenceSnapshot(),
        clientSessionEpoch: owner?.clientSessionEpoch,
        voiceSessionGeneration: owner?.voiceSessionGeneration,
    });
};

let presenceBroadcastTimer;
const broadcastPresence = () => {
    if (presenceBroadcastTimer) {
        return;
    }
    presenceBroadcastTimer = setTimeout(() => {
        presenceBroadcastTimer = undefined;
        io.emit('presence:state', getPresenceSnapshot());
    }, 25);
    presenceBroadcastTimer.unref?.();
};

const samePresenceState = (left, right) =>
    [
        'peerId',
        'roomId',
        'senderName',
        'joinedVoice',
        'hasMic',
        'micPermissionDenied',
        'muted',
        'outputMuted',
        'avatarImage',
        'cameraOn',
        'screenSharing',
    ].every((key) => left?.[key] === right?.[key]);

const syncPresenceScreenSharing = ({ peerId, roomId, sharing, socket }) => {
    const members = onlineMembersByRoom.get(roomId);
    const member = members?.get(socket.id);

    if (!member || member.peerId !== peerId || member.roomId !== roomId) {
        return false;
    }

    const nextMember = {
        ...member,
        screenSharing: sharing,
        updatedAt: new Date().toISOString(),
    };
    members.set(socket.id, nextMember);
    broadcastPresence();
    return true;
};

const removePresenceMember = (socket) =>
    removeOwnedPresenceMember(onlineMembersByRoom, socket);

const getCursorColor = (seed) => {
    let hash = 0;

    String(seed || '')
        .split('')
        .forEach((char) => {
            hash = (hash * 31 + char.charCodeAt(0)) % 360;
        });

    return `hsl(${hash}, 78%, 58%)`;
};

const normalizeCursorPosition = (value) => {
    const position = Number(value);

    if (!Number.isFinite(position)) {
        return undefined;
    }

    return Math.min(1, Math.max(0, position));
};

app.set('view engine', 'ejs');
app.set('views', __dirname + '/views');
const roomAssets = createRoomAssets(join(__dirname, 'views'));
const piikAssets = join(__dirname, '../integrations/piik/.build');
if (piikEnabled) roomAssets.piikClient = fs.readFileSync(join(piikAssets, 'client.js'));
const roomAssetVersions = getRoomAssetVersions(roomAssets);
const compressedRoomAssets = Object.fromEntries(Object.entries(roomAssets).map(([name, contents]) => [name,
    brotliCompressSync(contents, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 } }),
]));
const serveRoomAsset = (key, type) => (req, res) => {
    // Unversioned URLs and URLs from older pages still serve current bytes,
    // but must be revalidated so they cannot cache those bytes under an old hash.
    const cache = req.query.v === roomAssetVersions[key]
        ? 'public, max-age=31536000, immutable'
        : 'no-cache';
    res.set('Cache-Control', cache).type(type).vary('Accept-Encoding');
    if (req.acceptsEncodings('br', 'identity') === 'br') {
        return res.set('Content-Encoding', 'br').send(compressedRoomAssets[key]);
    }
    return res.send(roomAssets[key]);
};
app.get('/js/room/boot-runtime.js', serveRoomAsset('runtime', 'js'));
if (piikEnabled) {
    app.get('/vendor/piik-client.js', serveRoomAsset('piikClient', 'js'));
    app.get('/vendor/piik-licenses.txt', (_, res) => res.sendFile('third-party-web.txt', { root: piikAssets }));
}
['assets', 'audio-worklet', 'js', 'styles', 'vendor', 'wasm'].forEach((directory) =>
    app.use(
        `/${directory}`,
        express.static(join(__dirname, 'views', directory), {
            dotfiles: 'deny',
            fallthrough: false,
            index: false,
        })
    )
);
app.get('/script.js', serveRoomAsset('mainScript', 'js'));
app.get('/style.css', serveRoomAsset('stylesheet', 'css'));
app.get('/favicon.ico', (_, res) =>
    res.sendFile('favicon.ico', { root: join(__dirname, 'views/assets/brand') })
);

/** Routes */
app.get('/', (_, res) => res.redirect('/room/lobby'));
const desktopDownloadDirectory = join(__dirname, '../downloads/windows');
app.get('/download/windows', createDesktopDownload(desktopDownloadDirectory));
const desktopReleases = watchDesktopReleases(desktopDownloadDirectory, (version) => io.emit('desktop:release', version));

app.get('/room/:channel', async (req, res) => {
    const channel = getChannel(req.params.channel);

    if (!channel) {
        return res.redirect('/room/lobby');
    }

    const piikCapabilities = await piikMedia?.getCapabilities();
    res.render('room/index', {
        channels: CHANNELS,
        roomId: channel.slug,
        channelName: channel.name,
        roomAssetVersions,
        piikEnabled,
        piikCapabilities,
        roomBootstrap: JSON.stringify({
            buildInfo: { webVersion, webRevision },
            screenMediaProvider: piikEnabled ? 'piik' : 'legacy',
            iceServers: iceServersList,
            turnEnabled: turnCredentials.enabled,
            screenSfu: { enabled: screenSfuConfig.enabled, videoBitrate: screenSfuConfig.videoBitrate, initialViewerBitrate: screenSfuConfig.initialViewerBitrate, audioBitrate: screenSfuConfig.audioBitrate, defaultReceiveMode: 'p2p-first', p2pBudget: 24000000 },
            roomId: channel.slug,
        }).replace(
            /[<>&\u2028\u2029]/g,
            (character) =>
                `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`
        ),
    });
});

app.use((_, res) => res.status(404).send('404 Not Found'));

/**
 * handleVoiceJoin
 *
 * Handles a user's request to join a voice room.
 *
 * @param {object} payload - The owned voice room and local PeerJS id.
 * @param {Socket} socket - The socket instance representing the user's connection.
 *
 * Behavior:
 * - Validates and stores voiceRoomId / voicePeerId on socket.data.
 * - Adds the user's socket to the fixed voice room.
 * - Tells only the new member which existing peers it must call.
 *
 * NOTE: disconnect handler is registered once in io.on('connection'),
 * not here, to avoid duplicate registrations.
 */
const handleVoiceJoin = async (payload, socket) => {
    const previousOwner = voiceCallSignaling.getVoiceOwner(socket);
    const result = await voiceCallSignaling.join(payload, socket);

    if (result.ok) {
        voiceDiagnostics.forgetDeparture(socket);
        if (previousOwner && (previousOwner.peerId !== socket.data.voicePeerId || previousOwner.voiceSessionGeneration !== result.voiceSessionGeneration)) {
            voiceDiagnosticsHistory.leave(socket, '会话切换');
            screenSfu.cleanupSocket(socket);
            piikMedia?.cleanupSocket(socket);
        }
        Log.info(
            `[joinVoice] socket=${socket.id} peerId=${socket.data.voicePeerId} roomId=${socket.data.voiceRoomId}`
        );
    }

    return result;
};

/**
 * handleDisconnect
 *
 * Handles the disconnection of a user.
 * Reads voiceRoomId / voicePeerId from socket.data to avoid stale closured values.
 */
const handleDisconnectingVoice = (socket) => {
    presenceUpdateLimiter.clear(socket);
    voiceDiagnosticsHistory.leave(socket, '连接断开');
    voiceDiagnostics.forgetDeparture(socket);
    piikMedia?.cleanupSocket(socket);
    screenSfu.cleanupSocket(socket);
    return voiceCallSignaling.leave(socket, { reason: 'socket-disconnecting' });
};

const handleVoicePeerLeft = (socket) => {
    presenceUpdateLimiter.clear(socket);
    voiceDiagnosticsHistory.leave(socket, '已离开');
    voiceDiagnostics.rememberDeparture(socket);
    piikMedia?.cleanupSocket(socket);
    screenSfu.cleanupSocket(socket);
    void voiceCallSignaling.leave(socket, { reason: 'voicePeerLeft' });
};

const hasOnlyOptionalBooleans = (values) =>
    values.every((value) => value === undefined || typeof value === 'boolean');

const handlePresenceUpdate = (
    { senderName, avatarImage, hasMic, micPermissionDenied, muted, outputMuted, cameraOn } = {},
    socket
) => {
    const owner = voiceCallSignaling.getVoiceOwner(socket);
    const channel = getChannel(owner?.roomId);

    if (
        !channel ||
        !owner ||
        !hasOnlyOptionalBooleans([hasMic, micPermissionDenied, muted, outputMuted, cameraOn])
    ) {
        return;
    }

    const { peerId } = owner;

    if (socket.data.presenceRoomId && socket.data.presenceRoomId !== channel.slug) {
        removePresenceMember(socket);
    }

    const members = onlineMembersByRoom.get(channel.slug) || new Map();
    const member = members.get(socket.id) || {};

    const nextMember = {
        ...member,
        socketId: socket.id,
        roomId: channel.slug,
        joinedVoice: true,
        senderName:
            senderName !== undefined
                ? normalizeSenderName(senderName)
                : member.senderName || 'Guest',
        peerId,
        hasMic: hasMic !== undefined ? hasMic : member.hasMic === true,
        micPermissionDenied:
            micPermissionDenied !== undefined
                ? micPermissionDenied
                : member.micPermissionDenied === true,
        avatarImage: avatarImage ?? member.avatarImage ?? '',
        outputMuted: outputMuted ?? (member.outputMuted === true),
        muted: muted !== undefined ? muted : member.muted === true,
        cameraOn: cameraOn !== undefined ? cameraOn : member.cameraOn === true,
        screenSharing: socket.data.voiceScreenSharing === true,
        updatedAt: new Date().toISOString(),
    };
    if (samePresenceState(member, nextMember)) {
        return;
    }
    members.set(socket.id, nextMember);
    onlineMembersByRoom.set(channel.slug, members);
    socket.data.presenceRoomId = channel.slug;
    broadcastPresence();
};

const handlePresenceLeaveVoice = (socket) => {
    presenceUpdateLimiter.discard(socket);
    const removed = removePresenceMember(socket);
    delete socket.data.presenceRoomId;
    if (removed) {
        broadcastPresence();
    }
};

const presenceUpdateLimiter = createPresenceUpdateLimiter({
    getOwner: (socket) => voiceCallSignaling.getVoiceOwner(socket),
    apply: handlePresenceUpdate,
});

const submitPresenceUpdate = (socket, { senderName, avatarImage, hasMic, micPermissionDenied, muted, outputMuted, cameraOn }, joining = false) => {
    const fields = { senderName: joining ? normalizeSenderName(senderName) : senderName,
        avatarImage, hasMic, micPermissionDenied, muted, outputMuted, cameraOn };
    if (joining) {
        for (const key of ['hasMic', 'micPermissionDenied', 'muted', 'outputMuted', 'cameraOn']) {
            fields[key] = fields[key] === true;
        }
    }
    presenceUpdateLimiter.submit(socket, Object.fromEntries(
        Object.entries(fields).filter(([, value]) => value !== undefined)
    ));
};

const handleChatJoin = async ({ roomId, joinRequestId } = {}, socket) => {
    const transition = await switchViewChatRoom(socket, roomId, {
        isAllowedRoomId: (candidateRoomId) =>
            Boolean(getChannel(candidateRoomId)),
    });

    if (!transition.valid) {
        return;
    }

    const channel = getChannel(transition.roomId);
    socket.emit('chat:history', getChatHistory(channel.slug), {
        roomId: channel.slug,
        ...(Number.isSafeInteger(joinRequestId) && joinRequestId > 0 ? { joinRequestId } : {}),
        persistence: chatHistoryStore.getPersistence(channel.slug),
    });
    emitPresenceToSocket(socket);
};

const handleChatSend = ({ roomId, senderName, content } = {}, socket) => {
    const ownedRoom = resolveOwnedViewChatRoom(socket, roomId, 'chatRoomId');
    const channel = getChannel(ownedRoom?.roomId);

    if (!channel) {
        return { ok: false, error: '频道尚未连接，请稍后重试。' };
    }

    const normalizedContent = normalizeChatContent(content);

    if (!normalizedContent) {
        return { ok: false, error: '消息不能为空。' };
    }

    if (!chatRateLimiter.allow(socket.id)) {
        return { ok: false, error: '发送过于频繁，请稍后重试。' };
    }

    const message = {
        id: createChatMessageId(),
        roomId: channel.slug,
        senderName: normalizeSenderName(senderName),
        content: normalizedContent,
        createdAt: new Date().toISOString(),
    };

    saveChatMessage(message);
    io.to(ownedRoom.socketRoom).emit('chat:message', message);
    return { ok: true, messageId: message.id, persistence: chatHistoryStore.getPersistence(channel.slug) };
};

const handleCursorMove = ({ roomId, x, y, senderName, anchor, u, v } = {}, socket) => {
    const ownedRoom = resolveOwnedViewChatRoom(socket, roomId, 'viewRoomId');
    const channel = getChannel(ownedRoom?.roomId);
    const normalizedX = normalizeCursorPosition(x);
    const normalizedY = normalizeCursorPosition(y);

    if (!channel) {
        return;
    }

    if (normalizedX === undefined || normalizedY === undefined) {
        return;
    }

    const now = Date.now();
    if (now - Number(socket.data.lastCursorMoveAt || 0) < 33) {
        return;
    }
    socket.data.lastCursorMoveAt = now;

    socket.to(ownedRoom.socketRoom).emit('cursor:move', {
        roomId: channel.slug,
        socketId: socket.id,
        x: normalizedX,
        y: normalizedY,
        ...(typeof anchor === 'string' && /^(screen|member|card|channel|message|control):[\w.-]{1,128}$/.test(anchor) &&
            Number.isFinite(u) && u >= 0 && u <= 1 && Number.isFinite(v) && v >= 0 && v <= 1
            ? { anchor, u, v } : {}),
        senderName: normalizeSenderName(senderName),
        color: getCursorColor(socket.id),
    });
};

const handleCursorLeave = ({ roomId } = {}, socket) => {
    const ownedRoom = resolveOwnedViewChatRoom(socket, roomId, 'viewRoomId');
    const channel = getChannel(ownedRoom?.roomId);

    if (!channel) {
        return;
    }

    socket.to(ownedRoom.socketRoom).emit('cursor:leave', {
        roomId: channel.slug,
        socketId: socket.id,
    });
};

const handleCursorRemove = (socket) => emitViewCursorRemove(socket);

const handlePresenceRemove = (socket) => {
    const removed = removePresenceMember(socket);
    delete socket.data.presenceRoomId;
    if (removed) {
        broadcastPresence();
    }
};

const clearDisconnectedSocketOwners = (socket) => {
    [
        'chatRoomId',
        'presenceRoomId',
        'viewRoomId',
        'voicePeerId',
        'voiceRoomId',
        'voiceClientSessionEpoch',
        'voiceScreenSharing',
        'voiceSessionGeneration',
        'lastCursorMoveAt',
    ].forEach((key) => delete socket.data[key]);
};

/**
 * io.on('connection')
 *
 * Sets up socket event listeners for each new client connection.
 * - Logs when a user connects.
 * - Handles the owned voice signaling join event.
 */
io.on('connection', (socket) => {
    socket.use(validateSocketPacket);
    const desktopVersion = desktopReleases.version();
    if (desktopVersion) socket.emit('desktop:release', desktopVersion);
    Log.info(`User with socket.id ${socket.id} has connected.`);
    socket.on('rtc:ice', acknowledge => {
        if (typeof acknowledge !== 'function') return;
        if (!getChannel(socket.handshake.query.roomId)) {
            acknowledge({ ok: false, reason: 'invalid-room' });
            return;
        }
        acknowledge(turnCredentials.request(socket));
    });
    if (piikMedia) socket.on('piik:request', (payload, acknowledge) => {
        if (typeof acknowledge !== 'function') return;
        void piikMedia.request(socket, payload).then(result => acknowledge({ ok: true, ...result }),
            error => acknowledge({ ok: false, reason: error?.name === 'ZodError' ? 'invalid-media-message' : error.message }));
    });

    bindSocketDisconnectLifecycle(socket, {
        disconnectingSteps: [
            {
                name: 'cursor-remove',
                run: () => handleCursorRemove(socket),
            },
            {
                name: 'voice-screen-share-leave',
                run: () => handleDisconnectingVoice(socket),
            },
            {
                name: 'presence-remove',
                run: () => handlePresenceRemove(socket),
            },
        ],
        disconnectSteps: [
            {
                name: 'clear-socket-owners',
                run: () => clearDisconnectedSocketOwners(socket),
            },
            {
                name: 'chat-rate-limit-cleanup',
                run: () => chatRateLimiter.clear(socket.id),
            },
            {
                name: 'share-rate-limit-cleanup',
                run: () => shareStartRateLimiter.clear(socket.id),
            },
            {
                name: 'ice-rate-limit-cleanup',
                run: () => turnCredentials.clear(socket),
            },
            {
                name: 'disconnect-log',
                run: ({ reason }) =>
                    Log.info(
                        `[socket] disconnected socket=${socket.id} reason=${reason}`
                    ),
            },
        ],
        onError: ({ error, step }) =>
            Log.warn(
                `[socket-cleanup] socket=${socket.id} step=${step} error=${error?.message || error}`
            ),
    });

    socket.on('voice:join', async (payload, acknowledge) => {
        try {
            const result = await handleVoiceJoin(payload, socket);
            if (typeof acknowledge === 'function') acknowledge(result);
        } catch (error) {
            Log.warn(`[voice:join] socket=${socket.id} error=${error.message}`);
            if (typeof acknowledge === 'function') {
                acknowledge({ ok: false, reason: 'voice-join-failed' });
            }
        }
    });
    socket.on('sfu:request', (payload, acknowledge) => {
        if (typeof acknowledge !== 'function') return;
        void screenSfu.request(socket, payload).then(acknowledge);
    });
    socket.on('voice:snapshot', async (acknowledge) => {
        try {
            const snapshot = await voiceCallSignaling.getSnapshot(socket);
            if (typeof acknowledge === 'function') acknowledge(snapshot);
        } catch (error) {
            Log.warn(
                `[voice:snapshot] socket=${socket.id} error=${error.message}`
            );
            if (typeof acknowledge === 'function') {
                acknowledge({ ok: false, reason: 'voice-snapshot-failed' });
            }
        }
    });
    socket.on('voice:diagnostics:checkpoint', (payload) => {
        voiceDiagnostics.checkpoint(socket, payload);
    });
    socket.on('voice:diagnostics:collect', (acknowledge) => {
        if (typeof acknowledge !== 'function') return;
        void voiceDiagnostics.collect(socket).then(acknowledge);
    });
    socket.on('voice:diagnostics:recent', (generation, acknowledge) => {
        if (typeof acknowledge !== 'function' || !Number.isSafeInteger(generation) || generation < 1) return;
        acknowledge(voiceDiagnostics.collectRecent(socket, generation));
    });
    socket.on('voice:diagnostics:history', (key, acknowledge) => {
        if (typeof acknowledge === 'function') acknowledge(voiceDiagnosticsHistory.collect(socket, key));
    });
    socket.on('chat:join', (payload) => {
        void handleChatJoin(payload || {}, socket).catch((error) => {
            Log.warn(`[chat:join] socket=${socket.id} error=${error.message}`);
        });
    });
    socket.on('chat:send', (payload, acknowledge) => {
        const result = handleChatSend(payload || {}, socket);
        if (typeof acknowledge === 'function') acknowledge(result);
    });
    socket.on('presence:joinVoice', (payload) => submitPresenceUpdate(socket, payload, true));
    socket.on('presence:leaveVoice', () => handlePresenceLeaveVoice(socket));
    socket.on('presence:update', (payload) => submitPresenceUpdate(socket, payload));
    socket.on('voicePeerLeft', () => handleVoicePeerLeft(socket));
    socket.on('cursor:move', (payload) => handleCursorMove(payload, socket));
    socket.on('cursor:leave', (payload) => handleCursorLeave(payload, socket));
    socket.on('screen:share', (payload) => {
        if (piikEnabled) return; // Piik publication lifetime owns sharing state.
        if (payload.sharing === true && socket.data.voiceScreenSharing !== true &&
            !shareStartRateLimiter.allow(socket.id)) return;
        const result = voiceCallSignaling.updateScreenShare(payload, socket);
        if (result.ok && payload.sharing === false) screenSfu.stopScreen(socket);
    });
    socket.on('screen:codec-feedback', (payload) => voiceCallSignaling.relayCodecFeedback(payload, socket));
    socket.on('screen:route-pressure', (payload) => voiceCallSignaling.relayRoutePressure(payload, socket));
});

httpServer.listen(PORT, HOST, () =>
    // eslint-disable-next-line no-console
    console.log(
        `Listening at ${useHttps ? 'https' : 'http'}://${HOST}:${PORT} with PeerJS at /peerjs`
    )
);

let shuttingDown = false;
const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    const deadline = setTimeout(() => process.exit(1), 8000);
    try {
        desktopReleases.close();
        io.close();
        screenSfu.close();
        const [saved, diagnosticsSaved] = await Promise.all([chatHistoryStore.close(), voiceDiagnosticsHistory.close(), piikMedia?.close()]);
        if (!saved) Log.warn('[chat-history] final save failed during shutdown');
        if (!diagnosticsSaved) Log.warn('[voice-diagnostics] final save failed during shutdown');
        process.exitCode = saved ? 0 : 1;
    } catch (error) {
        Log.error(`[shutdown] ${error.message}`);
        process.exitCode = 1;
    } finally {
        clearTimeout(deadline);
        process.exit(process.exitCode || 0);
    }
};
process.once('SIGTERM', () => void shutdown());
process.once('SIGINT', () => void shutdown());
