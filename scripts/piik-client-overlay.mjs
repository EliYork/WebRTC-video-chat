// Optional, capability-gated additions to the pinned control client. The same
// virtual source is used by TypeScript and esbuild; upstream stays untouched.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export function editOnce(text, before, after) {
    if (text.split(before).length !== 2) throw Error(`Piik share overlay context changed: ${before.slice(0, 90)}`);
    return text.replace(before, after);
}
export function patchPiikClient(file, text) {
    text = text.replaceAll('\r\n', '\n');
    if (file.endsWith('/native/wire.ts')) {
        text = editOnce(text, 'hardwareH264: z.array(nativeEncoderSchema).max(64),', 'hardwareH264: z.array(nativeEncoderSchema).max(64),\n    hardwareAv1: z.array(nativeEncoderSchema).max(64).default([]),');
        text = editOnce(text, 'const nativeVideoCodecSchema = z.enum(["h264", "vp8"]);', 'const nativeVideoCodecSchema = z.enum(["h264", "vp8", "av1"]);');
        text = editOnce(text, 'processAudio: z.boolean().default(false),', 'shareAudioGain: z.boolean().default(false),\n      encodedRelayOnly: z.boolean().default(false),\n      independentAudio: z.boolean().default(false),\n      processAudio: z.boolean().default(false),');
        text = editOnce(text, 'code: z.literal("operation-failed"),', 'code: z.literal("operation-failed"),\n    reason: z.enum(["hardware-unavailable", "encoder-failed", "media-capture-failed", "audio-target-invalid", "audio-capture-failed", "system-exclusion-unavailable", "capture-unconfirmed"]).optional(),');
        text = editOnce(text, 'type: z.literal("share-ended"),\n      failed: z.boolean(),', 'type: z.literal("share-ended"),\n      reason: z.enum(["hardware-unavailable", "encoder-failed", "media-capture-failed", "capture-unconfirmed"]).optional(),\n      failed: z.boolean(),');
        text += `
export const platformAudioTargetSchema = z.object({
  pid: z.number().int().positive().max(0xffffffff), creationTime: decimalIdentifierSchema,
}).strict();
export const platformAudioListSchema = z.object({ ...responseBase, type: z.literal("platform-audio-sources"),
  sources: z.array(platformAudioTargetSchema.extend({ name: z.string().min(1).max(512),
    hasSession: z.boolean(), active: z.boolean(), icon: z.string().max(24000).regex(/^(?:|data:image\\/bmp;base64,[A-Za-z0-9+/=]+)$/),
  }).strict()).max(1024), systemSafe: z.boolean(),
}).strict();
export const platformShareStatusSchema = z.object({ ...responseBase, type: z.literal("platform-share-status"),
  shareId: opaqueIdentifierSchema, codec: z.enum(["", "h264", "vp8", "av1"]), hardware: z.boolean(),
  state: z.enum(["unknown", "starting", "active"]), encoder: z.string().max(512), adapter: z.string().max(512),
  audio: z.enum(["none", "active", "failed"]),
}).strict();
`;
    } else if (file.endsWith('/media/quality.ts')) {
        text = editOnce(text, 'maxVideoBitrate: 240_000_000,', 'maxVideoBitrate: 50_000_000,');
    } else if (file.endsWith('/media/sender-video-track.ts')) {
        // Chromium pins the tab capture format while a clone of the capture track is live.
        // Give each sender its own frame pipe, and leave the tab track with the publisher.
        text = editOnce(text, 'const inputs =', 'const tabOutputs = new WeakSet<MediaStreamTrack>();\nconst inputs =');
        const cloneSetup = `  const input = source.clone();
  input.contentHint = source.contentHint || "motion";
  input.enabled = source.enabled;`;
        text = editOnce(text, cloneSetup, `  const cloneInput = () => {
    const clone = source.clone();
    clone.contentHint = source.contentHint || "motion";
    clone.enabled = source.enabled;
    return clone;
  };`);
        text = editOnce(text, 'if (!Processor || !Generator || !source.getSettings().displaySurface || input.readyState !== "live") return input;',
            `const surface = source.getSettings().displaySurface;
  if (!Processor || !Generator || !surface || source.readyState !== "live") return cloneInput();
  const sharedTab = surface === "browser";
  const input = sharedTab ? source : cloneInput();`);
        text = editOnce(text, '    return input;', '    return sharedTab ? cloneInput() : input;');
        text = editOnce(text, '  input.enabled = true;', '  if (sharedTab) tabOutputs.add(track);\n  else input.enabled = true;');
        text = editOnce(text, '  track.contentHint = input.contentHint;', '  track.contentHint = input.contentHint || "motion";');
        text = editOnce(text, '      input.stop();', '      if (!sharedTab) input.stop();');
        text = editOnce(text, '  input?.track.stop();', '  if (!tabOutputs.has(track)) input?.track.stop();');
        text = editOnce(text, '  const input = inputs.get(track)?.track;', `  if (tabOutputs.has(track)) return Promise.resolve();
  const input = inputs.get(track)?.track;`);
        text = editOnce(text, '  if (!input) return track.applyConstraints(constraints);', `  if (!input && track.getSettings().displaySurface !== "browser") return track.applyConstraints(constraints);`);
        text = editOnce(text, '  return input.applyConstraints({ ...constraints,', '  return (input ?? track).applyConstraints({ ...constraints,');
    } else if (file.endsWith('/media/candidate-quality-probe.ts')) {
        text = editOnce(text, '    bitrateKbps,\n    intervalFramesDecoded,',
            '    bitrateKbps,\n    intervalFramesDecoded,\n    intervalFreezeDurationMs,');
        text = editOnce(text, '    framesPerSecond === null ||\n    intervalFramesDecoded === null ||',
            '    intervalFramesDecoded === null ||\n    !Number.isFinite(intervalFramesDecoded) ||');
        text = editOnce(text, '    !Number.isFinite(framesPerSecond) ||',
            '    (framesPerSecond !== null && (!Number.isFinite(framesPerSecond) || framesPerSecond <= 0)) ||');
        text = editOnce(text, '    framesPerSecond <= 0 ||\n', '');
        text = editOnce(text, `  return {
    timestampMs: sampleTimestampMs,
    windowMs: sampleWindowMs,
    pixels: frameWidth * frameHeight,
    framesPerSecond: Math.round(framesPerSecond),`, `  const windowFps = intervalFramesDecoded * 1_000 / sampleWindowMs;
  const decodedFps = framesPerSecond === null ? windowFps : Math.min(windowFps, framesPerSecond);
  // A counter increase can include a freeze that started before this window.
  // Discount catch-up bursts without treating a delivering route as dead.
  const freezeMs = intervalFreezeDurationMs ?? 0;
  const frozenFraction = Number.isFinite(freezeMs) ? Math.min(0.5, Math.max(0, freezeMs / sampleWindowMs)) : 0;
  return {
    timestampMs: sampleTimestampMs,
    windowMs: sampleWindowMs,
    pixels: frameWidth * frameHeight,
    framesPerSecond: Math.round(decodedFps * (1 - frozenFraction)),`);
    } else if (file.endsWith('/webrtc/video-codec.ts')) {
        text = editOnce(text, '  primary: BrowserVideoCodec;', '  primary: BrowserVideoCodec | "av1";');
        text = editOnce(text, '  const vp8 = vp8Codecs(codecs);', `  const vp8 = vp8Codecs(codecs);
  if (preference.primary === "av1") {
    const av1 = codecs.filter(({ mimeType, sdpFmtpLine }) =>
      mimeType.toLowerCase() === "video/av1" &&
      Number(/(?:^|;)\\s*profile=(\\d+)/i.exec(sdpFmtpLine ?? "")?.[1] ?? 0) === 0,
    );
    const compatible = [...av1, ...h264ModeOneCodecs(codecs), ...vp8];
    return compatible.length > 0 && applyCodecs(transceiver, [...compatible, ...repairCodecs(codecs)]);
  }`);
    } else if (file.endsWith('/webrtc/viewer-peer.ts')) {
        // Piik 81b4f27: the last live video track can end while signaling stays connected.
        text = editOnce(text, '  onFirstDecodedFrame?: (connectionId: string) => boolean;',
            '  onFirstDecodedFrame?: (connectionId: string) => boolean;\n  onVideoTrackEnded?: (connectionId: string) => boolean;');
        text = editOnce(text, '    this.connectionLifetime = new AbortController();',
            '    const lifetime = this.connectionLifetime = new AbortController();');
        text = editOnce(text, '        this.remoteStream.addTrack(event.track);',
            `        this.remoteStream.addTrack(event.track);
        if (event.track.kind === "video") event.track.addEventListener("ended", () => {
          if (!this.isCurrentConnection(connection, connectionId) ||
              this.remoteStream.getVideoTracks().some(track => track.readyState === "live")) return;
          this.stopDecodedFrameProof();
          if (!this.events.onVideoTrackEnded?.(connectionId)) this.reportRecoveryExhausted();
        }, { once: true, signal: lifetime.signal });`);
    } else if (file.endsWith('/native/client.ts')) {
        text = editOnce(text, 'import {\n  captureOptionsResponseSchema,', 'import {\n  platformAudioListSchema, platformShareStatusSchema,\n  captureOptionsResponseSchema,');
        text = editOnce(text, '  audio: boolean;\n  excludeAudio?', '  audio: boolean;\n  audioMode?: "none" | "system" | "application";\n  audioTarget?: { pid: number; creationTime: string };\n  microphoneMixing?: boolean;\n  excludeAudio?');
        text = editOnce(text, '  async captureOptions():', `  async audioSources() {
    if (!this.health.nativeMedia.independentAudio) throw new Error("请升级客户端后选择独立音源");
    return this.request("platform-audio-sources", {}, platformAudioListSchema);
  }
  async setShareGain(shareId: string, percent: number) {
    return this.request("platform-share-gain", { shareId, percent }, platformShareStatusSchema);
  }
  async shareStatus(shareId: string) {
    if (!this.health.nativeMedia.independentAudio) return null;
    const result = await this.request("platform-share-status", { shareId }, platformShareStatusSchema);
    if (result.shareId !== shareId) throw new Error("Native share identity changed");
    return result;
  }
  async captureOptions():`);
        text = editOnce(text, 'const { showCaptureBorder = false, excludeAudio, ...shareInput } = input;', `const { showCaptureBorder = false, excludeAudio, audioMode, audioTarget, microphoneMixing, ...shareInput } = input;
    if (audioMode && !this.health.nativeMedia.independentAudio) throw new Error("请升级客户端后选择独立音源");`);
        text = editOnce(text, '...(this.health.nativeMedia.microphone ? { microphoneMixing: true } : {}),', '...(audioMode ? { audioMode, ...(audioTarget ? { audioTarget } : {}) } : {}),\n        ...(this.health.nativeMedia.microphone ? { microphoneMixing: microphoneMixing ?? true } : {}),');
        text = editOnce(text, '"start-share",\n      {', 'audioMode ? "platform-start-share" : "start-share",\n      {');
        text = editOnce(text, '{ cause: { code: failure.data.code } }', '{ cause: { code: failure.data.code, reason: failure.data.reason } }');
    }
    return text;
}
export const piikClientOverlay = { name: 'piik-share-control', setup(build) {
    build.onLoad({ filter: /[\\/]src[\\/]client[\\/](media[\\/](quality|candidate-quality-probe|sender-video-track)|native[\\/](client|wire)|webrtc[\\/](viewer-peer|video-codec))\.ts$/ }, args => ({
        contents: patchPiikClient(args.path.replaceAll('\\', '/'), readFileSync(args.path, 'utf8')), loader: 'ts',
    }));
} };
export async function checkPiikTypes(source, home) {
    const { default: ts } = await import(pathToFileURL(join(source, 'node_modules/typescript/lib/typescript.js')));
    const config = ts.readConfigFile(join(home, 'tsconfig.json'), ts.sys.readFile);
    const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, home);
    const host = ts.createCompilerHost(parsed.options);
    const read = host.readFile;
    host.readFile = file => {
        const original = read(file);
        return original === undefined ? undefined : patchPiikClient(file.replaceAll('\\', '/'), original);
    };
    const program = ts.createProgram(parsed.fileNames, parsed.options, host);
    const errors = [...parsed.errors, ...ts.getPreEmitDiagnostics(program)];
    if (errors.length) throw Error(ts.formatDiagnosticsWithColorAndContext(errors, {
        getCurrentDirectory: () => home, getCanonicalFileName: f => f, getNewLine: () => '\n',
    }));
}
