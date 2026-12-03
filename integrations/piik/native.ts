// Reuse Piik's authenticated App control and native Pion senders. The local
// capture ID is not a Piik room credential; Node alone authorizes publication.
import { NativeClient } from './.deps/upstream/src/client/native/client';
import { NativeMediaBridge } from './.deps/upstream/src/client/native/media-bridge';
import { videoCaptureLimits } from './.deps/upstream/src/client/media/quality';
import {
    defaultNativeCapturePath,
    nativeCaptureTargetKey,
} from './.deps/upstream/src/client/native/capture-selection';
import { createNativeSourcePicker } from './source-picker';
import type { NativeCaptureTarget } from './.deps/upstream/src/client/native/wire';
import {createAudioSourcePicker, nativeAudioSelection, nativeFailureText, SCREEN_AUDIO_BITRATE} from './share-audio';

export function createNativeCapture(
    authorize: () => Promise<unknown>,
    onFailure: (message?: string) => void
) {
    let client: NativeClient | null = null;
    let connecting: Promise<NativeClient> | null = null;
    let generation = 0;
    let sources: NativeCaptureTarget[] = [];
    let paths: Partial<Record<'h264' | 'av1', { adapterIndex: number; encoderIndex: number }>> = {};
    let active: any = null;
    let capturing: symbol | null = null;
    let cleanup = Promise.resolve();
    const provider = document.querySelector<HTMLSelectElement>(
        '[data-screen-share-provider]'
    );
    const audioPicker = createAudioSourcePicker();
    const connectDesktop = async (signal?: AbortSignal) => {
        const { EliYorkDesktop } = globalThis as typeof globalThis & {
            EliYorkDesktop?: { waitForNativeShare?: () => Promise<void> };
        };
        if (EliYorkDesktop?.waitForNativeShare) {
            try {
                await EliYorkDesktop.waitForNativeShare();
            } catch {
                throw Error('共享组件未就绪。请在客户端中恢复共享组件后重试。');
            }
        }
        if (signal?.aborted) return null;
        const next = await NativeClient.connect({ signal });
        if (!next && !signal?.aborted)
            throw Error('无法连接共享组件。请刷新来源，或重启 Windows 客户端。');
        return next;
    };
    const picker = createNativeSourcePicker(authorize, connectDesktop, audioPicker);
    let pickerVisible = false;
    let editingQuality = false;
    const status = document.querySelector<HTMLElement>(
        '[data-piik-native-status]'
    );
    const resolutionSelect = document.querySelector<HTMLSelectElement>(
        '[data-screen-share-resolution]'
    );
    // Keep the validation hint available even if the server has a cached EJS view.
    if (status && !document.querySelector('[data-piik-native-config-status]')) {
        const hint = document.createElement('p');
        hint.className = 'media-device-hint';
        hint.dataset.piikNativeConfigStatus = '';
        hint.setAttribute('role', 'status');
        hint.hidden = true;
        status.after(hint);
    }
    const resolutionMessage =
        '请选择固定分辨率（720p、1080p、1440p 或 2160p）。';
    const sizes: Record<string, number[]> = {
        '720p': [1280, 720],
        '1080p': [1920, 1080],
        '1440p': [2560, 1440],
        '2160p': [3840, 2160],
    };
    const updateResolutionValidity = () => {
        const native = provider?.value === 'native';
        const invalid = native && !sizes[resolutionSelect?.value || ''];
        resolutionSelect?.setCustomValidity(invalid ? resolutionMessage : '');
        const hint = document.querySelector<HTMLElement>(
            '[data-piik-native-config-status]'
        );
        if (hint) {
            hint.hidden = !invalid;
            hint.textContent = invalid ? resolutionMessage : '';
        }
    };
    resolutionSelect?.addEventListener('change', updateResolutionValidity);
    updateResolutionValidity();
    const setStatus = (text: string) => {
        if (status) status.textContent = text;
    };
    const stop = () => {
        generation++;
        capturing = null;
        connecting = null;
        const previous = active;
        active = null;
        const previousClient = client;
        client = null;
        previous?.unsubscribe?.();
        previous?.unsubscribeClose?.();
        previous?.bridge.dispose();
        clearTimeout(previous?.statusTimer);
        sources = [];
        paths = {};
        if (previousClient) {
            cleanup = previous
                ? previousClient
                      .stopShare(previous.shareId)
                      .catch(() => {})
                      .finally(() => previousClient.close())
                : Promise.resolve(previousClient.close());
        }
    };
    const fail = () => {
        if (active) {
            const message = '原生共享中断，原因未确认；请重新开始共享或查看客户端诊断。';
            stop();
            setStatus(message);
            onFailure(message);
        }
    };
    const prepare = async (expectedGeneration: number) => {
        await authorize();
        if (generation !== expectedGeneration) throw Error('原生共享请求已取消');
        if (connecting) return connecting;
        if (client) return client;
        const token = generation;
        connecting = (async () => {
            await cleanup;
            const next = await connectDesktop();
            if (!next) throw Error('无法连接共享组件');
            if (token !== generation) {
                next.close();
                throw new Error('原生共享请求已取消');
            }
            client = next;
            try {
                const adapters = await next.captureOptions();
                const h264 = defaultNativeCapturePath(adapters, 'h264');
                const av1Adapter = adapters.find(adapter => adapter.hardwareAv1.length > 0);
                if (token !== generation || client !== next) throw Error('原生共享请求已取消');
                if (!next.health.nativeMedia.video || (!h264 && !av1Adapter))
                    throw new Error('未发现可用于屏幕共享的硬件编码器');
                const availableSources = (await next.sources()).filter(
                    (source) => source.kind !== 'picker'
                );
                if (token !== generation || client !== next) throw Error('原生共享请求已取消');
                if (!availableSources.length)
                    throw new Error('Piik App 没有可用的显示器或窗口');
                paths = {};
                if (h264) paths.h264 = h264;
                if (av1Adapter) paths.av1 = { adapterIndex: av1Adapter.index, encoderIndex: av1Adapter.hardwareAv1[0].index };
                sources = availableSources;
                return next;
            } catch (error) {
                if (client === next) stop();
                throw error;
            }
        })().finally(() => {
            if (token === generation) connecting = null;
        });
        return connecting;
    };
    document
        .querySelector('[data-piik-native-refresh]')
        ?.addEventListener('click', () => {
            if (pickerVisible && provider?.value === 'native')
                void picker.open({ reuseConnection: true });
        });
    const syncPicker = () => {
        const native = provider?.value === 'native';
        updateResolutionValidity();
        const nativeOptions = document.querySelector<HTMLElement>(
            '[data-piik-native-options]'
        );
        if (nativeOptions) nativeOptions.hidden = !native;
        const browserSource = document.querySelector<HTMLElement>('[data-share-browser-source]');
        if (browserSource) browserSource.hidden = native;
        audioPicker.sync();
        const nativeAudio = document.querySelector<HTMLElement>('[data-native-audio-section]');
        const webAudio = document.querySelector<HTMLElement>('[data-web-audio-section]');
        if (nativeAudio) nativeAudio.hidden = !native;
        if (webAudio) webAudio.hidden = native;
        if (native && pickerVisible && !editingQuality) void picker.open();
        else picker.close();
    };
    document.addEventListener('voice-share-dialog-open', (event) => {
        pickerVisible = true;
        editingQuality = (event as CustomEvent).detail?.mode === 'quality';
        picker.setSelected((event as CustomEvent).detail?.nativeSourceKey || '');
        audioPicker.setSelected((event as CustomEvent).detail?.nativeAudioTargetKey || '');
        syncPicker();
    });
    document.addEventListener('voice-share-dialog-close', () => {
        pickerVisible = false;
        picker.close();
    });
    const profileFor = (options: any, nativeMedia: NativeClient['health']['nativeMedia']) => {
        const size = sizes[options.resolutionPreset];
        if (!size) throw new Error(resolutionMessage);
        const ceiling = videoCaptureLimits(nativeMedia).maxVideoBitrate;
        return {
            resolution: { width: size[0], height: size[1] },
            maxFramerate: options.frameRate || 60,
            maxBitrate: Math.min(options.maxBitrate || ceiling, ceiling),
            maxAudioBitrate: SCREEN_AUDIO_BITRATE,
            degradationPreference: 'maintain-resolution' as const,
        };
    };
    return {
        async capture(options: any, signal: AbortSignal): Promise<MediaStream> {
            if (active || capturing) throw Error('已有原生共享请求，请先停止共享');
            if (signal.aborted) throw Error('原生共享请求已取消');
            const requestToken = generation;
            const requestOwner = Symbol();
            capturing = requestOwner;
            const cancelRequest = () => { if (capturing === requestOwner) stop(); };
            signal.addEventListener('abort', cancelRequest, {once: true});
            try {
            const size = sizes[options.resolutionPreset];
            if (!size) {
                setStatus(resolutionMessage);
                throw Object.assign(new Error(resolutionMessage), {
                    name: 'NativeShareConfigurationError',
                });
            }
            const next = await prepare(requestToken);
            await authorize();
            if (signal.aborted || client !== next)
                throw new Error('原生共享请求已取消');
            const token = generation;
            const source = sources.find(
                (s) => nativeCaptureTargetKey(s) === options.nativeSourceKey
            );
            const codec = options.codecMode === 'av1' || (options.codecMode !== 'h264' && !paths.h264) ? 'av1' : 'h264';
            const path = paths[codec];
            if (!source) throw new Error('请先选择有效的原生采集源');
            if (!path) throw new Error(codec === 'av1'
                ? '当前客户端或显卡没有可用的 AV1 硬件编码，请选择 H.264。'
                : '未发现可用的 H.264 硬件编码器。');
            const audio = nativeAudioSelection(options, next, source);
            const profile = profileFor(options, next.health.nativeMedia);
            const shareId = crypto.randomUUID();
            const bridge = new NativeMediaBridge(shareId, next, fail);
            const owner: any = {
                client: next,
                shareId,
                bridge,
                profile,
                source,
                audio: audio.audio,
                audioMode: options.nativeAudioMode || (options.shareAudio ? 'source' : 'none'),
                captureAudioMode: 'audioMode' in audio ? audio.audioMode : (audio.audio ? 'source' : 'none'),
                audioTargetKey: options.nativeAudioTargetKey || '',
                path,
                codec,
                stream: null,
            };
            active = owner;
            owner.unsubscribeClose = next.onClose(fail);
            owner.unsubscribe = next.onEvent((event) => {
                if (event.shareId === shareId && event.type === 'share-ended') {
                    const message = event.failed ? nativeFailureText({cause: {reason: event.reason || 'capture-unconfirmed'}}) : '原生共享已结束';
                    if (active === owner) { stop(); setStatus(message); onFailure(message); }
                }
            });
            const updateStatus = async () => {
                if (active !== owner) return;
                try {
                    const state = await next.shareStatus(shareId);
                    if (active !== owner) return;
                    owner.encoderStatus = state;
                    if (state?.audio === 'failed' && owner.audio) {
                        const message = '共享音源已退出或采集失败，共享已停止；请刷新重选音源，未切换为系统声音。';
                        stop(); setStatus(message); onFailure(message); return;
                    }
                } catch {
                    if (active === owner) owner.encoderStatus = null;
                }
                if (active === owner) owner.statusTimer = setTimeout(updateStatus, 1500);
            };
            const abort = () => {
                if (active === owner) stop();
            };
            signal.addEventListener('abort', abort, { once: true });
            try {
                const result = await next.startShare({
                    shareId,
                    source,
                    ...path,
                    ...audio,
                    showCaptureBorder: true,
                    edgeCapacity: 3,
                    profile,
                    codec,
                });
                if (result.codec !== codec)
                    throw new Error(
                        `原生编码器返回 ${result.codec}，未启用静默软件回退`
                    );
                if (token !== generation) throw new Error('原生共享请求已取消');
                owner.stream = await bridge.start(result.audio);
                owner.actualAudio = result.audio;
                if (owner.audio && (!result.audio || result.sourceAudio === false)) throw Error('共享音频未能启动；未切换为系统声音');
                if (token !== generation) throw new Error('原生共享请求已取消');
                void updateStatus();
                return owner.stream;
            } catch (error) {
                if (active === owner) stop();
                const message = nativeFailureText(error); setStatus(message);
                throw new Error(message);
            } finally {
                signal.removeEventListener('abort', abort);
            }
            } catch (error) {
                if (requestToken === generation && !active) stop();
                throw error;
            } finally {
                signal.removeEventListener('abort', cancelRequest);
                if (capturing === requestOwner) capturing = null;
            }
        },
        async update(stream: MediaStream, options: any, changeSource: boolean) {
            const owner = active;
            if (!owner || owner.stream !== stream)
                throw new Error('共享已结束，请重新开始');
            await authorize();
            if (active !== owner) throw new Error('共享已结束');
            const nextProfile = profileFor(options, owner.client.health.nativeMedia);
            const available = changeSource ? await owner.client.sources() : [];
            const source = changeSource
                ? available.find(
                      (s: NativeCaptureTarget) =>
                          nativeCaptureTargetKey(s) === options.nativeSourceKey
                  )
                : owner.source;
            if (!source) throw new Error('所选窗口或屏幕已不可用，请刷新来源');
            if (options.shareAudio !== owner.audio)
                throw new Error('更改声音来源需要重新开始共享');
            if ((options.nativeAudioMode || (options.shareAudio ? 'source' : 'none')) !== owner.audioMode ||
                (options.nativeAudioTargetKey || '') !== owner.audioTargetKey || (changeSource && owner.audioMode !== 'none'))
                throw Error('更改独立音源或画面需要重新开始共享');
            const previousProfile = owner.profile;
            await owner.client.updateShare(owner.shareId, nextProfile);
            try {
                if (changeSource)
                    await owner.client.replaceShareSource(
                        owner.shareId,
                        source,
                        owner.audio,
                        owner.path,
                        true
                    );
            } catch (error) {
                try {
                    await owner.client.updateShare(
                        owner.shareId,
                        previousProfile
                    );
                } catch {
                    if (active === owner) fail();
                }
                throw error;
            }
            if (active !== owner) throw new Error('共享已结束');
            owner.profile = nextProfile;
            owner.source = source;
            return nextProfile;
        },
        get: (stream: MediaStream) =>
            active?.stream === stream ? active : null,
        captureDiagnostics: () => {
            if (!active) return null;
            const state = active.encoderStatus;
            const confirmed = state?.state === 'active' && Boolean(state.codec);
            return {
                状态: state?.state || '未确认',
                编码: confirmed ? state.codec : null,
                硬件编码: confirmed ? state.hardware : null,
                编码器: confirmed ? state.encoder || null : null,
                显卡: confirmed ? state.adapter || null : null,
            };
        },
        audioDiagnostics: () => {
            if (!active) return null;
            const state = active.encoderStatus;
            return {
                共享音频状态: state?.audio || '未确认',
                捕获来源: !active.audio ? '不共享声音' : active.captureAudioMode === 'system' ? '系统声音（请求排除本客户端进程树）' :
                    active.captureAudioMode === 'application' ? '指定应用进程树' : '旧版随画面声音',
                请求排除通话声音: active.captureAudioMode === 'system',
                // The existing protocol confirms capture startup, not the audio
                // content. Do not present that as a paired listening result.
                实际排除通话声音: null,
            };
        },
        isActive: () => !!active,
        stop: () => {
            picker.close();
            stop();
        },
    };
}
