// Platform adapter, not a routing controller. Piik's Go controller decides all
// assignments; its upstream peer classes own WebRTC. No Piik page/chat is mounted.
import { HostProvisionalChild } from './.deps/upstream/src/client/media/host-provisional-child';
import { P2pQualityProbe } from './.deps/upstream/src/client/media/candidate-quality-probe';
import { HostSfuRoute } from './.deps/upstream/src/client/media/host-sfu-route';
import { ViewerSfuRoute } from './.deps/upstream/src/client/media/viewer-sfu-route';
import { ViewerQualityEvidenceReporter } from './.deps/upstream/src/client/media/viewer-quality-evidence';
import { senderQualityEvidenceFromSnapshot, sfuPublisherQualityEvidenceFromMetrics } from './.deps/upstream/src/client/media/sender-quality-evidence';
import { ViewerPeer } from './.deps/upstream/src/client/webrtc/viewer-peer';
import { decodeServerMessage } from './.deps/upstream/src/shared/protocol';
import { NativeSenderPeer } from './.deps/upstream/src/client/native/native-sender-peer';
import { NativeSfuPublisher } from './.deps/upstream/src/client/native/native-sfu-publisher';
import { createNativeCapture } from './native';
import { SCREEN_AUDIO_BITRATE } from './share-audio';
import { diagnosticConnection } from './diagnostics';
import { applyVideoCaptureProfile, captureFramerateCeiling, VIDEO_CAPTURE_LIMITS } from './.deps/upstream/src/client/media/quality';
import type { HostMediaPeer } from './.deps/upstream/src/client/webrtc/host-peer';
import type { BrowserVideoCodecPreference } from './.deps/upstream/src/client/webrtc/video-codec';
import type {
    IceConfig,
    ParticipantRouteAssignment,
    PreparedRouteCandidate,
    ServerMessage,
} from './.deps/upstream/src/shared/protocol';
import type { ConnectionMetrics } from './.deps/upstream/src/client/types';

type PreparedTarget = {
    revision: number;
    connectionId: string;
    promoted?: HostMediaPeer;
};

const WATCH_RETRY_DELAYS = [500, 1500, 3000];
const screenSizes: Record<string, { width: number; height: number }> = {
    '720p': { width: 1280, height: 720 }, '1080p': { width: 1920, height: 1080 },
    '1440p': { width: 2560, height: 1440 }, '2160p': { width: 3840, height: 2160 },
};
function webScreenSize(preset: string, settings: MediaTrackSettings, frameRate: number) {
    if (Object.hasOwn(screenSizes, preset)) return screenSizes[preset];
    const even = (value: number) => Math.max(4, 2 * Math.floor(value / 2));
    const width = even(settings.width || 1920), height = even(settings.height || 1080);
    if (captureFramerateCeiling({ width, height }) >= frameRate) return { width, height };
    // Keep the source aspect ratio when an oversized surface exceeds codec limits.
    const scale = Math.min(3840 / Math.max(width, height), 2160 / Math.min(width, height), 1);
    return { width: even(width * scale), height: even(height * scale) };
}
const screenVideoBitrate = (requested?: number) => Math.min(
    requested || VIDEO_CAPTURE_LIMITS.maxVideoBitrate, VIDEO_CAPTURE_LIMITS.maxVideoBitrate
);

function createRuntime({
    onRemoteStream,
    onWarning,
    onRouteEvent,
    onDiagnosticFailure,
    onPublicationFailure,
}: any) {
    let socket: any;
    let session: any;
    let epoch = 0;
    let local: any;
    let desired: { stream: MediaStream; options: any; codecPrimary?: BrowserVideoCodecPreference['primary'];
        webSize?: Pick<MediaTrackSettings, 'width' | 'height'> } | null = null;
    let captureRoom: string | undefined;
    let sharesVersion = 0;
    let listTimer: number | undefined;
    let networkTimer: number | undefined;
    let publicationVersion = 0;
    let remoteShares: any[] = [];
    const edges = new Map<string, any>();
    const watchers = new Map<string, any>();
    const watchRetries = new Map<string, { attempt: number; timer?: number; exhausted?: boolean }>();
    const clearWatchRetry = (shareId: string) => {
        window.clearTimeout(watchRetries.get(shareId)?.timer);
        watchRetries.delete(shareId);
    };
    const diagnosticClocks = new WeakMap<object, { timestamp: number | null; observedAt: number }>();
    const observeDiagnostic = (owner: object, snapshot: any) => {
        const now = performance.now();
        let clock = diagnosticClocks.get(owner);
        if (!clock || clock.timestamp !== snapshot.metrics.sampleTimestampMs) {
            clock = { timestamp: snapshot.metrics.sampleTimestampMs, observedAt: now };
            diagnosticClocks.set(owner, clock);
        }
        return now - clock.observedAt;
    };
    const diagnostic = (owner: object, snapshot: any, sending: boolean, native: boolean, sfu = false) =>
        diagnosticConnection(snapshot, sending, native, observeDiagnostic(owner, snapshot), sfu);
    const sfuSnapshot = (metrics: ConnectionMetrics) => ({ metrics, connectionState: 'connected', iceConnectionState: 'connected' });
    const reportFailure = (stage: string, reason: string) =>
        onDiagnosticFailure?.({ 来源: 'Piik', 阶段: stage, reason });
    const request = (input: any): Promise<any> =>
        new Promise((resolve, reject) => {
            // Never let cleanup/publication commands from an old owner sit in
            // Socket.IO's reconnect buffer and execute in a later voice session.
            if (!socket?.connected) {
                reject(new Error('Piik 连接已断开，请重新加入语音后重试'));
                return;
            }
            socket
                .timeout(8000)
                .emit('piik:request', input, (error: any, result: any) => {
                    if (error || !result?.ok)
                        reject(new Error(result?.reason || 'Piik 请求超时'));
                    else resolve(result);
                });
        });
    const nativeCapture = createNativeCapture(
        () => request({ action: 'list' }),
        (message?: string) => {
            desired = null;
            reportFailure('capture', 'piik-native-capture-lost');
            if (message) onWarning?.(message);
            onPublicationFailure?.(message);
        }
    );
    const send = (edge: any, message: any) => {
        if (edge.closed) return false;
        void request({ action: 'send', sessionId: edge.id, message }).catch((error) => {
            if (edge.closed) return;
            reportFailure('signaling', 'piik-signaling-failed');
            onWarning?.('Piik 信令失败', error);
        });
        return true;
    };
    const reportFailed = (
        edge: any,
        revision: number,
        phase: string,
        connectionId: string | null
    ) => send(edge, { type: 'route-failed', revision, phase, connectionId });
    const dispose = (edge: any) => {
        if (!edge || edge.closed) return;
        edge.closed = true;
        window.clearTimeout(edge.frameDeadline);
        if (watchers.get(edge.shareId) === edge) watchers.delete(edge.shareId);
        if (!edge.id) return;
        void edge.sfu?.disconnect();
        edge.prepared?.discard();
        for (const peer of edge.peers?.values() || []) peer.dispose();
        edge.pending?.peer.dispose();
        edge.active?.peer.dispose();
        edges.delete(edge.id);
        if (edge.peerId)
            onRemoteStream?.({
                peerId: edge.peerId,
                publicationId: edge.shareId,
                stream: null,
                trackRoles: [],
            });
        void request({ action: 'close', sessionId: edge.id }).catch(() => {});
    };
    const activeChildren = (
        edge: any,
        assignment: ParticipantRouteAssignment
    ) => {
        for (const [id, peer] of edge.peers as Map<string, HostMediaPeer>) {
            if (!assignment.childPeerIds.includes(id)) {
                peer.dispose();
                edge.peers.delete(id);
            }
        }
    };
    const reset = () => {
        epoch++;
        window.clearTimeout(listTimer);
        window.clearTimeout(networkTimer);
        for (const edge of [...edges.values()]) dispose(edge);
        for (const shareId of watchRetries.keys()) clearWatchRetry(shareId);
        watchers.clear();
        local = null;
        session = null;
        remoteShares = [];
    };
    function hostEdge(
        id: string,
        shareId: string,
        stream: MediaStream,
        quality: any,
        codec: any,
        allowForwarding: boolean
    ) {
        const edge: any = {
            id,
            shareId,
            role: 'host',
            stream,
            quality,
            peers: new Map(),
            revision: 0,
            activeRevision: 0,
        };
        const signal = (targetPeerId: string, payload: any) =>
            send(edge, { type: 'signal', targetPeerId, payload });
        const native = nativeCapture.get(stream);
        const sfu = allowForwarding ? new HostSfuRoute({
            getStream: () => edge.stream,
            getProfile: () => edge.quality,
            getVideoCodec: () => codec.primary,
            reconcileChildren: () => {}, // The direct peer lifecycle below owns these connections.
            send: message => send(edge, message),
            createPublisher: native ? (onDisconnected, onStats) => new NativeSfuPublisher(
                native.client, native.shareId, edge.ice, { send: message => send(edge, message), onDisconnected, onStats }
            ) : undefined,
            onSenderUpdate: (metrics, revision, generation) => {
                edge.sfuMetrics = sfuSnapshot(metrics);
                const evidence = sfuPublisherQualityEvidenceFromMetrics(metrics, revision, generation);
                if (evidence) send(edge, evidence);
            },
        }) : undefined;
        edge.sfu = sfu;
        const prepare = () =>
            new HostProvisionalChild({
                createPeer: nativeCapture.get(stream)
                    ? (candidate, input, events) => {
                          const native = nativeCapture.get(stream);
                          if (!native) throw new Error('Native share ended');
                          return new NativeSenderPeer(
                              candidate.childPeerId,
                              candidate.connectionId,
                              native.shareId,
                              input.iceConfig,
                              false,
                              native.client,
                              events,
                              native.codec,
                              undefined,
                              (candidate.connectionAttempt?.current ?? 1) > 1
                          );
                      }
                    : undefined,
                sendSignal: signal,
                activeConnectionId: (peerId) =>
                    edge.peers.get(peerId)?.connectionId ?? null,
                onPreparedChildFailed: (revision, connectionId) =>
                    reportFailed(edge, revision, 'prepare', connectionId),
                onPreparedChildConnected: (revision, connectionId) =>
                    send(edge, {
                        type: 'route-transport-connected',
                        revision,
                        connectionId,
                    }),
                onPreparedUpdate: (_peer, snapshot, revision) => {
                    if (!sfu || edge.preparedTarget?.revision !== revision) return;
                    const evidence = senderQualityEvidenceFromSnapshot(snapshot, revision);
                    if (evidence) send(edge, evidence);
                },
                onPromotedUpdate: (peer, snapshot) => {
                    observeDiagnostic(peer, snapshot);
                    if (sfu && edge.peers.get(peer.peerId) === peer) {
                        const evidence = senderQualityEvidenceFromSnapshot(snapshot, edge.activeRevision);
                        if (evidence) send(edge, evidence);
                    }
                    if (
                        snapshot.connectionState === 'failed' &&
                        edge.peers.get(peer.peerId) === peer
                    )
                        reportFailed(
                            edge,
                            edge.activeRevision,
                            'active',
                            peer.connectionId
                        );
                },
            });
        edge.receive = (message: ServerMessage) => {
            if (message.type === 'authenticated') {
                edge.ice = message.iceConfig;
                edge.capacity = message.endpointMediaCopyCapacity;
                edge.prepared?.discard();
                edge.prepared = null;
                edge.preparedTarget = null;
                edge.activeRevision = edge.revision = message.routeRevision;
                activeChildren(edge, message.routeAssignment);
                sfu?.accept({ revision: message.routeRevision, phase: 'active', assignment: message.routeAssignment });
            } else if (message.type === 'route-update') {
                if (message.revision < edge.revision) return;
                const update = sfu?.accept(message);
                if (update === 'stale' || update === 'duplicate') return;
                edge.revision = message.revision;
                const input = {
                    revision: message.revision,
                    assignment: message.assignment,
                    activeChildPeerIds: [...edge.peers.keys()],
                    maxMediaEdges: edge.capacity,
                };
                if (message.phase === 'prepare') {
                    if (message.candidate.transport === 'sfu') {
                        edge.prepared?.discard();
                        edge.prepared = edge.preparedTarget = null;
                        return;
                    }
                    edge.prepared ??= prepare();
                    const connectionId = message.candidate.connectionId;
                    if (edge.preparedTarget?.revision !== message.revision || edge.preparedTarget.connectionId !== connectionId)
                        edge.preparedTarget = { revision: message.revision, connectionId } satisfies PreparedTarget;
                    if (
                        !edge.prepared.prepare({
                            ...input,
                            candidate: message.candidate,
                            iceConfig: edge.ice,
                            stream: edge.stream,
                            profile: edge.quality,
                            videoCodec: codec,
                            natPredictionEnabled: false,
                        })
                    )
                        reportFailed(
                            edge,
                            message.revision,
                            'prepare',
                            message.candidate.connectionId
                        );
                } else {
                    const promoted = edge.prepared?.activate(input);
                    if (promoted?.kind === 'promote') {
                        if (edge.preparedTarget) edge.preparedTarget.promoted = promoted.peer;
                        edge.peers.get(promoted.peerId)?.dispose();
                        edge.peers.set(promoted.peerId, promoted.peer);
                    }
                    edge.prepared = null;
                    edge.preparedTarget = null;
                    edge.activeRevision = message.revision;
                    if (!message.assignment.sfuPublicationGeneration) edge.sfuMetrics = null;
                    activeChildren(edge, message.assignment);
                }
            } else if (message.type === 'sfu-config') {
                void sfu?.acceptConfig(message).catch(error => onWarning?.('Piik 转发发布准备失败', error));
            } else if (message.type === 'sfu-signal') {
                void sfu?.acceptSignal(message).catch(error => onWarning?.('Piik 转发发布信令失败', error));
            } else if (message.type === 'signal') {
                if (
                    !edge.prepared?.acceptSignal(
                        message.fromPeerId,
                        message.payload
                    )
                )
                    void edge.peers
                        .get(message.fromPeerId)
                        ?.acceptSignal(message.payload);
            } else if (message.type === 'restart-request') {
                const peer = edge.peers.get(message.fromPeerId);
                if (peer?.connectionId === message.connectionId) {
                    // Rebuild is routed back through the same authoritative graph.
                    if (message.rebuild)
                        reportFailed(
                            edge,
                            edge.activeRevision,
                            'active',
                            peer.connectionId
                        );
                    else void peer.restartIce();
                }
            }
        };
        edges.set(id, edge);
        return edge;
    }
    function viewerEdge(id: string, share: any) {
        const edge: any = {
            id,
            shareId: share.id,
            peerId: share.peerId,
            role: 'viewer',
            revision: 0,
        };
        const emitStream = (binding: any) =>
            onRemoteStream?.({
                peerId: share.peerId,
                publicationId: share.id,
                stream: binding?.stream || null,
                route: binding?.sfu ? 'Piik SFU' : 'Piik P2P',
                trackRoles:
                    binding?.stream
                        ?.getAudioTracks()
                        .map((track: MediaStreamTrack) => ({
                            trackId: track.id,
                            role: 'screen-share-audio',
                        })) || [],
            });
        const completePrepared = (binding: any) => {
            if (edge.pending !== binding || binding.ready) return true;
            const requiresQuality = binding.serverQualityProbe ||
                (binding.sfuIncumbent === edge.activeSfu && binding.sfuIncumbent?.available);
            if (!binding.decoded || binding.qualityResult === 'rejected' ||
                (requiresQuality && binding.qualityResult !== 'approved')) return false;
            binding.ready = send(edge, {
                type: 'route-ready', revision: binding.revision, phase: 'prepare',
                ...(binding.qualityResult === 'approved' ? { qualityApproved: true } : {}),
            });
            return binding.ready;
        };
        function receiving(
            revision: number,
            connectionId: string,
            parentPeerId: string,
            preparing: boolean,
            candidate?: PreparedRouteCandidate
        ) {
            const sfuIncumbent = preparing ? edge.activeSfu : null;
            const binding: any = {
                revision,
                connectionId,
                parentPeerId,
                stream: null,
                ready: false,
                preparing,
                sfuIncumbent,
                serverQualityProbe: candidate?.qualityProbe === true,
                qualityProbe: candidate?.qualityProbe || sfuIncumbent ? new P2pQualityProbe() : null,
                qualityResult: 'pending',
            };
            const peer = new ViewerPeer(
                edge.ice as IceConfig,
                {
                    sendSignal: (targetPeerId, payload) =>
                        send(edge, { type: 'signal', targetPeerId, payload }),
                    sendRestartRequest: (targetPeerId, connectionId, rebuild) =>
                        edge.active === binding &&
                        send(edge, {
                            type: 'restart-request',
                            targetPeerId,
                            connectionId,
                            rebuild,
                        }),
                    onStream: (stream) => {
                        binding.stream = stream;
                        if (edge.active === binding) {
                            emitStream(binding);
                            if (!binding.decoded && !edge.awaitingFrames) expectFrames(edge);
                        }
                    },
                    onVideoTrackEnded: (connectionId) => {
                        if (edge.active !== binding || binding.connectionId !== connectionId ||
                            watchers.get(edge.shareId) !== edge) return false;
                        if (edge.sfu?.reportPeerFailure(binding.parentPeerId, connectionId)) return true;
                        dispose(edge);
                        retryWatch(edge.shareId);
                        return true;
                    },
                    onFirstDecodedFrame: (connectionId) => {
                        if (watchers.get(edge.shareId) === edge && connectionId === binding.connectionId &&
                            (edge.pending === binding || edge.active === binding)) clearWatchRetry(edge.shareId);
                        if (connectionId === binding.connectionId) {
                            binding.decoded = true;
                            if (edge.active === binding) {
                                window.clearTimeout(edge.frameDeadline);
                                edge.awaitingFrames = false;
                            }
                        }
                        return connectionId !== binding.connectionId || completePrepared(binding);
                    },
                    onUpdate: (snapshot) => {
                        observeDiagnostic(binding, snapshot);
                        binding.metrics = snapshot;
                        if (edge.active === binding) {
                            if (['failed', 'disconnected'].includes(snapshot.connectionState) && !edge.awaitingFrames)
                                expectFrames(edge);
                            if (!edge.awaitingFrames && Number(snapshot.metrics.intervalPacketsReceived) > 0 &&
                                snapshot.metrics.intervalFramesDecoded === 0 && binding.decoded) expectFrames(edge);
                            verifyFrames(edge, snapshot.metrics);
                            edge.metrics = snapshot;
                            edge.evidence?.offer(snapshot, binding.revision, binding.decoded &&
                                snapshot.connectionState === 'connected' && document.visibilityState === 'visible');
                        }
                        if (
                            edge.pending === binding &&
                            snapshot.connectionState === 'connected' &&
                            !binding.connected
                        ) {
                            binding.connected = true;
                            send(edge, {
                                type: 'route-transport-connected',
                                revision: binding.revision,
                                connectionId: binding.connectionId,
                            });
                        }
                        if (edge.pending !== binding || !binding.qualityProbe || binding.ready || binding.qualityResult === 'rejected') return;
                        const current = edge.activeSfu ?? edge.active;
                        if (document.visibilityState !== 'visible' || !current?.metrics) {
                            binding.qualityProbe.reset();
                            binding.qualityResult = 'pending';
                            return;
                        }
                        binding.qualityResult = binding.qualityProbe.observe(current.metrics.metrics, snapshot.metrics);
                        if (binding.qualityResult === 'rejected')
                            reportFailed(edge, binding.revision, 'prepare', binding.connectionId);
                        else completePrepared(binding);
                    },
                    onRecoveryExhausted: (_parentId, cid) =>
                        reportFailed(
                            edge,
                            binding.revision,
                            edge.pending === binding ? 'prepare' : 'active',
                            cid
                        ),
                },
                { recoveryOwner: preparing ? 'route' : 'viewer' }
            );
            binding.peer = peer;
            return binding;
        }
        function assignment(
            revision: number,
            next: ParticipantRouteAssignment,
            connectionId?: string | null
        ) {
            edge.revision = revision;
            if (next.upstream.kind === 'peer') {
                const upstream = next.upstream;
                edge.parentPeerId = upstream.peerId;
                if (
                    edge.pending &&
                    edge.pending.parentPeerId === upstream.peerId &&
                    edge.pending.revision === revision
                ) {
                    edge.active?.peer.dispose();
                    edge.active = edge.pending;
                    edge.pending = null;
                    edge.active.revision = revision;
                    edge.active.peer.activatePreparedRoute();
                    edge.activeSfu = null;
                    emitStream(edge.active);
                    return true;
                } else if (
                    edge.active?.parentPeerId !== upstream.peerId ||
                    (connectionId && edge.active?.connectionId !== connectionId)
                ) {
                    edge.active?.peer.dispose();
                    edge.pending?.peer.dispose();
                    edge.pending = null;
                    edge.active = connectionId
                        ? receiving(
                              revision,
                              connectionId,
                              upstream.peerId,
                              false
                          )
                        : null;
                    if (edge.activeSfu) {
                        edge.activeSfu = null;
                        emitStream(edge.active);
                    }
                } else edge.active.revision = revision;
            } else {
                edge.active?.peer.dispose();
                edge.active = null;
                edge.pending?.peer.dispose();
                edge.pending = null;
                edge.activeSfu = null;
                emitStream(null);
            }
            return false;
        }
        function enableForwarding() {
            edge.evidence = new ViewerQualityEvidenceReporter(message => send(edge, message));
            edge.sfu = new ViewerSfuRoute(edge.selfPeerId, {
                send: message => send(edge, message),
                preparePeer: (next, revision, candidate) => {
                    edge.pending?.peer.dispose();
                    edge.pending = next?.upstream.kind === 'peer' && candidate && revision !== undefined
                        ? receiving(revision, candidate.connectionId, next.upstream.peerId, true, candidate) : null;
                },
                activatePeer: (next, revision) => {
                    if (revision !== undefined && !edge.pending?.ready) return false;
                    return assignment(revision ?? edge.revision, next);
                },
                currentPeerMetrics: () => edge.active?.metrics?.metrics ?? null,
                qualityProbeEligible: () => Boolean(edge.active?.decoded && document.visibilityState === 'visible'),
                onSfuStream: (stream, next, _replacement, revision) => {
                    if (edge.closed) return;
                    edge.active?.peer.dispose();
                    edge.active = null;
                    const binding = edge.activeSfu ?? { sfu: true };
                    const config = edge.sfuConfig;
                    const generation = next.sfuPublicationGeneration;
                    const connectionId = config?.publicationGeneration === generation && config.revision <= revision
                        ? config.connectionId : binding.generation === generation ? binding.connectionId : null;
                    if (binding.revision !== revision || binding.connectionId !== connectionId) binding.metrics = null;
                    Object.assign(binding, { stream, generation, connectionId, revision, available: true });
                    edge.activeSfu = binding;
                    clearWatchRetry(edge.shareId);
                    emitStream(binding);
                },
                onSfuVideoAvailability: (available, revision) => {
                    const binding = edge.activeSfu;
                    if (!binding || edge.closed || binding.revision !== revision) return;
                    binding.available = available;
                    if (!available && edge.pending) completePrepared(edge.pending);
                },
                onSfuUpdate: (metrics, revision) => {
                    const binding = edge.activeSfu;
                    if (!binding || edge.closed || binding.revision !== revision) return;
                    if (metrics) verifyFrames(edge, metrics);
                    edge.metrics = binding.metrics = metrics ? sfuSnapshot(metrics) : null;
                    if (!metrics) {
                        binding.available = false;
                        if (edge.pending) completePrepared(edge.pending);
                        return;
                    }
                    if (binding.connectionId) edge.evidence.offerMetrics(binding.connectionId, metrics, revision,
                        document.visibilityState === 'visible' && binding.stream?.getVideoTracks()[0]?.readyState === 'live');
                },
            });
        }
        edge.receive = (message: ServerMessage) => {
            if (message.type === 'authenticated') {
                edge.ice = message.iceConfig;
                if (!edge.sfu && message.routePolicy && !message.routePolicy.peerOnly) enableForwarding();
                if (message.routeAssignment.upstream.kind !== 'sfu')
                    assignment(message.routeRevision, message.routeAssignment, message.connectionId);
                edge.sfu?.accept({ revision: message.routeRevision, phase: 'active', assignment: message.routeAssignment });
            } else if (message.type === 'route-update') {
                if (message.revision < edge.revision) return;
                if (edge.sfu) {
                    if (edge.sfu.accept(message) === 'stale') return;
                    edge.revision = message.revision;
                    return;
                }
                if (message.phase === 'active')
                    assignment(message.revision, message.assignment);
                else if (
                    message.assignment.upstream.kind === 'peer' &&
                    message.candidate.childPeerId === edge.selfPeerId
                ) {
                    if (
                        edge.pending?.connectionId ===
                        message.candidate.connectionId
                    )
                        return;
                    edge.pending?.peer.dispose();
                    edge.pending = receiving(
                        message.revision,
                        message.candidate.connectionId,
                        message.assignment.upstream.peerId,
                        true
                    );
                    edge.revision = message.revision;
                }
            } else if (message.type === 'sfu-config') {
                if (message.revision >= edge.revision) edge.sfuConfig = message;
                void edge.sfu?.acceptConfig(message).catch(error => onWarning?.('Piik 转发观看准备失败', error));
            } else if (message.type === 'sfu-signal') {
                void edge.sfu?.acceptSignal(message).catch(error => onWarning?.('Piik 转发观看信令失败', error));
            } else if (message.type === 'signal') {
                if (
                    !edge.pending &&
                    !edge.active &&
                    edge.parentPeerId === message.fromPeerId
                )
                    edge.active = receiving(
                        edge.revision,
                        message.payload.connectionId,
                        message.fromPeerId,
                        false
                    );
                const binding = [edge.pending, edge.active].find(
                    (b) =>
                        b?.connectionId === message.payload.connectionId &&
                        b.parentPeerId === message.fromPeerId
                );
                void binding?.peer.acceptSignal(
                    message.fromPeerId,
                    message.payload
                );
            } else if (
                message.type === 'route-status' &&
                message.state === 'failed'
            ) {
                reportFailure('watch', edge.sfu ? 'piik-no-media-path' : 'piik-no-direct-path');
                dispose(edge);
                retryWatch(edge.shareId);
            }
        };
        edges.set(id, edge);
        return edge;
    }
    // A connected transport can still be delivering the last frame of the old path.
    // Give a healthy handoff a fresh stats interval before requesting a restart.
    function expectFrames(edge: any, attempt = 0) {
        window.clearTimeout(edge.frameDeadline);
        edge.awaitingFrames = true;
        edge.proofAfter = performance.now();
        edge.frameDeadline = window.setTimeout(() => {
            if (edge.closed || watchers.get(edge.shareId) !== edge) return;
            if (attempt < 2 && edge.active?.peer && !edge.activeSfu) {
                edge.active.peer.requestRecovery(attempt > 0);
                expectFrames(edge, attempt + 1);
            } else {
                dispose(edge);
                retryWatch(edge.shareId);
            }
        }, attempt ? 6000 : 3500);
    }
    function verifyFrames(edge: any, metrics: ConnectionMetrics) {
        if (!edge.awaitingFrames || !(Number(metrics.intervalFramesDecoded) > 0) ||
            performance.now() - edge.proofAfter < Number(metrics.sampleWindowMs || 0)) return;
        window.clearTimeout(edge.frameDeadline);
        edge.awaitingFrames = false;
        clearWatchRetry(edge.shareId);
    }
    function retryWatch(shareId: string) {
        if (!session || !socket?.connected || !remoteShares.some((share) => share.id === shareId && share.peerId !== session.peerId)) return;
        const retry = watchRetries.get(shareId) ?? { attempt: 0 };
        if (retry.timer !== undefined || retry.exhausted) return;
        if (retry.attempt >= WATCH_RETRY_DELAYS.length) {
            retry.exhausted = true;
            return;
        }
        watchRetries.set(shareId, retry);
        retry.timer = window.setTimeout(() => {
            retry.timer = undefined;
            void reconcile();
        }, WATCH_RETRY_DELAYS[retry.attempt++]);
    }

    async function reconcile() {
        if (!session || !socket?.connected) return;
        const token = epoch;
        const wanted = remoteShares.filter(
            (share) => share.peerId !== session.peerId
        );
        for (const shareId of watchRetries.keys())
            if (!wanted.some((share) => share.id === shareId)) clearWatchRetry(shareId);
        for (const [shareId, edge] of watchers)
            if (!wanted.some((s) => s.id === shareId)) dispose(edge);
        for (const share of wanted) {
            if (token !== epoch) return;
            const retry = watchRetries.get(share.id);
            if (watchers.has(share.id) || retry?.timer !== undefined || retry?.exhausted ||
                !remoteShares.some((current) => current.id === share.id)) continue;
            const marker = { closed: false, shareId: share.id };
            watchers.set(share.id, marker);
            try {
                const result = await request({
                    action: 'watch',
                    shareId: share.id,
                });
                if (token !== epoch || watchers.get(share.id) !== marker) {
                    void request({
                        action: 'close',
                        sessionId: result.sessionId,
                    }).catch(() => {});
                    continue;
                }
                watchers.set(share.id, viewerEdge(result.sessionId, share));
            } catch (error) {
                if (watchers.get(share.id) !== marker) continue;
                watchers.delete(share.id);
                retryWatch(share.id);
                reportFailure('watch', 'piik-watch-failed');
                onWarning?.('Piik 观看失败', error);
            }
        }
    }
    return {
        attachSocket(next: any) {
            if (socket === next) return;
            const networkChanged = () => {
                window.clearTimeout(networkTimer);
                networkTimer = window.setTimeout(() => {
                    if (!session || !socket?.connected) return;
                    for (const shareId of watchRetries.keys()) clearWatchRetry(shareId);
                    for (const edge of watchers.values()) {
                        if (!edge.id || edge.closed) continue;
                        expectFrames(edge);
                    }
                    void reconcile();
                }, 350);
            };
            window.addEventListener?.('online', networkChanged);
            (window.navigator as (Navigator & { connection?: EventTarget }) | undefined)?.connection?.addEventListener('change', networkChanged);
            socket = next;
            socket.on('piik:shares', (shares: any[]) => {
                sharesVersion++;
                remoteShares = shares;
                void reconcile();
            });
            socket.on('piik:message', ({ sessionId, message }: any) => {
                const edge = edges.get(sessionId);
                if (!edge) return;
                try {
                    const decoded = decodeServerMessage(
                        JSON.stringify(message)
                    );
                    if (decoded.type === 'authenticated')
                        edge.selfPeerId = decoded.peerId;
                    onRouteEvent?.({
                        来源: 'Piik',
                        event: decoded.type,
                        角色: edge.role === 'viewer' ? '观看者' : '共享者',
                        状态: decoded.type === 'route-status' ? decoded.state : undefined,
                        修订:
                            'revision' in decoded
                                ? decoded.revision
                                : undefined,
                    });
                    edge.receive(decoded);
                    if (decoded.type === 'error') {
                        reportFailure('signaling', 'piik-protocol-error');
                        onWarning?.(`Piik: ${decoded.code}`);
                    }
                } catch (error) {
                    reportFailure('signaling', 'piik-protocol-failed');
                    onWarning?.('Piik 协议失败', error);
                    dispose(edge);
                }
            });
            socket.on('piik:closed', ({ sessionId }: any) => {
                const edge = edges.get(sessionId);
                const publicationLost = edge && edge === local;
                dispose(edge);
                if (publicationLost) {
                    local = null;
                    desired = null;
                    reportFailure('publication', 'piik-publication-lost');
                    onWarning?.('Piik 共享连接已结束，请重新开始共享');
                    onPublicationFailure?.();
                } else if (edge?.role === 'viewer') retryWatch(edge.shareId);
            });
            socket.on('disconnect', () => {
                reset();
            });
        },
        setSession(next: any) {
            if (
                session?.roomId === next.roomId &&
                session?.peerId === next.peerId &&
                session?.voiceSessionGeneration === next.voiceSessionGeneration
            )
                return;
            // A reconnect may replace the signaling owner within the same channel.
            if (desired && captureRoom !== next.roomId) {
                nativeCapture.stop();
                desired = null;
                onPublicationFailure?.();
            }
            reset();
            session = next;
            const token = epoch;
            const refreshShares = (attempt = 0) => {
                const before = sharesVersion;
                void request({ action: 'list' }).then(result => {
                    if (token !== epoch || before !== sharesVersion) return;
                    remoteShares = result.shares;
                    void reconcile();
                }).catch(() => {
                    if (token !== epoch || before !== sharesVersion || !socket?.connected) return;
                    if (!attempt) reportFailure('session', 'piik-session-failed');
                    listTimer = window.setTimeout(() => refreshShares(attempt + 1),
                        WATCH_RETRY_DELAYS[Math.min(attempt, WATCH_RETRY_DELAYS.length - 1)]);
                });
            };
            refreshShares();
            if (desired?.stream.getVideoTracks()[0]?.readyState === 'live') {
                const recovering = this.publish(desired.stream, desired.options, desired.codecPrimary);
                const version = publicationVersion;
                void recovering.catch((error) => {
                    if (token !== epoch || version !== publicationVersion) return;
                    reportFailure('publication', 'piik-publication-recovery-failed');
                    onWarning?.('Piik 共享恢复失败', error);
                    onPublicationFailure?.();
                });
            }
        },
        async publish(stream: MediaStream, options: any, codecPrimary?: BrowserVideoCodecPreference['primary']) {
            const token = epoch;
            const version = ++publicationVersion;
            const track = stream.getVideoTracks()[0];
            const captureSettings = track.getSettings();
            const settings = desired?.stream === stream && desired.options.resolutionPreset === options.resolutionPreset && desired.webSize
                ? desired.webSize : captureSettings;
            captureRoom = session?.roomId;
            desired = { stream, options, codecPrimary, webSize: { width: settings.width, height: settings.height } };
            const native = nativeCapture.get(stream);
            const quality = native?.profile || {
                resolution: webScreenSize(options.resolutionPreset, settings, options.frameRate || 60),
                maxFramerate: options.frameRate || 60,
                maxBitrate: screenVideoBitrate(options.maxBitrate),
                maxAudioBitrate: SCREEN_AUDIO_BITRATE,
                degradationPreference: 'maintain-resolution',
            };
            if (!native && captureSettings.displaySurface === 'browser') {
                // The publisher owns the tab input. Configure it before a sender starts reading frames.
                await applyVideoCaptureProfile(track, quality);
                if (token !== epoch || version !== publicationVersion) throw new Error('Piik 分享已取消');
            }
            const routeMode = options.routeMode === 'auto' ? 'auto' : 'p2p';
            const result = await request({ action: 'publish', routeMode, quality });
            if (token !== epoch || version !== publicationVersion) {
                void request({ action: 'close', sessionId: result.sessionId }).catch(() => {});
                throw new Error('Piik 分享已取消');
            }
            const primary = native?.codec || codecPrimary ||
                (options.codecMode === 'vp8' || options.codecMode === 'av1' ? options.codecMode : 'h264');
            local = hostEdge(
                result.sessionId,
                result.shareId,
                stream,
                quality,
                {
                    primary,
                    vp8Fallback: !native && primary !== 'vp8',
                },
                routeMode === 'auto'
            );
        },
        stopPublishing() {
            desired = null;
            publicationVersion++;
            if (local) dispose(local);
            local = null;
            nativeCapture.stop();
            if (socket?.connected)
                void request({ action: 'stop' }).catch(() => {});
        },
        leave() {
            nativeCapture.stop();
            desired = null;
            publicationVersion++;
            reset();
        },
        captureNative: (options: any, signal: AbortSignal) =>
            nativeCapture.capture(options, signal),
        async updateNative(stream: MediaStream, options: any, changeSource: boolean) {
            const owner = local;
            const profile = await nativeCapture.update(stream, options, changeSource);
            if (!owner || local !== owner || owner.stream !== stream) throw new Error('共享已结束');
            owner.quality = profile;
            await owner.sfu?.updateProfile(profile);
            if (local !== owner) throw new Error('共享已结束');
            desired = { stream, options };
        },
        async updateWeb(stream: MediaStream, options: any, replacement?: MediaStream) {
            const owner = local;
            if (!owner || owner.stream !== stream) throw new Error('共享已结束');
            const nextStream = replacement ?? stream;
            const track = nextStream.getVideoTracks()[0];
            if (track?.readyState !== 'live') throw new Error('共享画面已结束');
            const previous = owner.quality;
            const apply = async (source: MediaStream, next: typeof previous) => {
                const video = source.getVideoTracks()[0];
                if (video?.readyState !== 'live') throw new Error('共享画面已结束');
                await applyVideoCaptureProfile(video, next);
                if (local !== owner) throw new Error('共享已结束');
                if (video.readyState !== 'live') throw new Error('共享画面已结束');
                // Route preparations that arrive while these mutations are pending use the same source and profile.
                owner.stream = source;
                owner.quality = next;
                const update = (peer: Pick<HostMediaPeer, 'replaceStream'>, updateProfile: () => Promise<boolean>, isOwned: () => boolean) => {
                    // Enqueue both on the same peer before a prepared connection can be promoted.
                    const mutations = replacement ? [peer.replaceStream(source)] : [];
                    mutations.push(updateProfile());
                    return Promise.allSettled(mutations).then((results) => ({
                        isOwned,
                        succeeded: results.every((result) => result.status === 'fulfilled' && result.value),
                    }));
                };
                const isActive = (peer: HostMediaPeer) => owner.peers.get(peer.peerId) === peer;
                const peers: Iterable<HostMediaPeer> = owner.peers.values();
                const updates = Array.from(peers, (peer) => update(peer, () => peer.updateCaptureProfile(next), () => isActive(peer)));
                if (owner.sfu) updates.push(update(owner.sfu, () => owner.sfu.updateProfile(next), () => local === owner));
                const prepared: HostProvisionalChild | undefined = owner.prepared;
                const target: PreparedTarget | undefined = owner.preparedTarget;
                if (prepared && target) updates.push(update(prepared, () => prepared.updateProfile(next), () =>
                    owner.preparedTarget === target || Boolean(target.promoted && isActive(target.promoted))
                ));
                const results = await Promise.all(updates);
                if (results.some(({ isOwned, succeeded }) => isOwned() && !succeeded) || video.readyState !== 'live')
                    throw new Error(replacement ? '新画面未能发送，请重试' : '部分观看连接未能应用画质，请重试');
            };
            // Browsers may round a constrained output down again each time its size
            // becomes a new ceiling. Retain the size measured before applying that ceiling.
            let webSize = !replacement && desired?.options.resolutionPreset === options.resolutionPreset
                ? desired?.webSize : undefined;
            try {
                const preset = options.resolutionPreset;
                if ((preset === 'auto' || preset === 'original') && !replacement && !webSize) {
                    const sizePreference = preset === 'auto' ? { width: { ideal: 1920 }, height: { ideal: 1080 } } : {};
                    await track.applyConstraints({ ...sizePreference,
                        frameRate: { ideal: options.frameRate, max: options.frameRate } });
                    if (local !== owner) throw new Error('共享已结束');
                }
                if (!webSize) {
                    const { width, height } = track.getSettings();
                    webSize = { width, height };
                }
                const resolution = webScreenSize(preset, webSize, options.frameRate);
                const profile = { ...previous, resolution, maxFramerate: options.frameRate, maxBitrate: screenVideoBitrate(options.maxBitrate) };
                await apply(nextStream, profile);
            } catch (error) {
                if (local === owner && owner.stream === nextStream) {
                    try {
                        await apply(stream, previous);
                    } catch {
                        if (local === owner) onPublicationFailure?.();
                    }
                }
                throw error;
            }
            if (local !== owner) throw new Error('共享已结束');
            desired = { stream: nextStream, options, codecPrimary: desired?.codecPrimary, webSize };
        },
        forgetPeer(peerId: string) {
            for (const edge of [...edges.values()])
                if (edge.peerId === peerId) dispose(edge);
        },
        snapshot: () => ({
            provider: 'piik',
            route: local?.sfuMetrics ? 'sfu' : 'p2p',
            sharing: !!local,
            原生共享音频: nativeCapture.audioDiagnostics(),
            原生采集: nativeCapture.captureDiagnostics(),
            viewing: watchers.size,
            sfu: !!local?.sfuMetrics,
            relay: false,
            received: [...edges.values()]
                .filter((e) => e.role === 'viewer')
                .map((e) => ({
                    codec: e.metrics?.metrics.codec ?? null,
                    fps: e.metrics?.metrics.framesPerSecond ?? null,
                    resolution: e.metrics?.metrics.resolution ?? null,
                })),
            sent: [...(local?.peers.values() || [])].map((p: HostMediaPeer) => {
                const m = p.getSnapshot().metrics;
                return {
                    codec: m.codec,
                    fps: m.framesPerSecond,
                    resolution: m.resolution,
                };
            }),
        }),
        awaitingFrames: (peerId: string) => [...watchers.values()].some(edge => edge.peerId === peerId && edge.awaitingFrames),
        getDiagnosticConnections: (peerId?: string) => {
            if (!peerId) {
                const paths = [...(local?.peers.values() || [])].map((peer: HostMediaPeer, i: number) => ({
                序号: i + 1,
                ...diagnostic(peer, peer.getSnapshot(), true, !!nativeCapture.get(local.stream)),
                }));
                if (local?.sfuMetrics) paths.push({ 序号: paths.length + 1,
                    ...diagnostic(local, local.sfuMetrics, true, !!nativeCapture.get(local.stream), true),
                });
                return paths;
            }
            const edge = [...watchers.values()].find((e) => e.peerId === peerId && !e.closed);
            const binding = edge?.activeSfu ?? edge?.active;
            return binding?.metrics ? [{ 序号: 1, ...diagnostic(binding, binding.metrics, false, false, !!binding.sfu) }] : [];
        },
        usesServer: () => false,
        getRemoteSource: () => null,
        getSendConnection: () => null,
        getSendHealth: () => null,
        getReceiverHealth: () => [],
        getReceiveRoute: () => ({ mode: 'p2p' }),
        setReceiveRoute: () => {},
        observeSender: () => {},
        observeP2p: () => {},
        receivePressure: () => {},
        getUplinkBitrate: () => 0,
    };
}
(window as any).PiikScreenMedia = { createRuntime };
