import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { editOnce } from './piik-client-overlay.mjs';

export function preparePiikShareOverlay(source, out, Replace) {
    const directory = join(out, 'share-overlay');
    mkdirSync(directory, { recursive: true });
    const patch = (file, edits) => {
        let text = readFileSync(join(source, file), 'utf8').replaceAll('\r\n', '\n');
        for (const [before, after] of edits) text = editOnce(text, before, after);
        const generated = join(directory, file.replaceAll('/', '_'));
        writeFileSync(generated, text);
        Replace[join(source, file)] = generated;
    };
    for (const [pkg, name] of [['nativecapture', 'platform_audio.go'], ['nativecapture', 'platform_failure.go'],
        ['nativecapture', 'platform_host_windows.go'], ['nativecapture', 'platform_host_other.go'],
        ['nativehost', 'platform_share.go'], ['nativehost', 'adaptive_capture.go'], ['nativecontrol', 'platform_share.go']]) {
        Replace[join(source, 'internal/app', pkg, name)] = resolve(import.meta.dirname, 'piik-share', pkg, name);
    }
    for (const [pkg, name] of [['nativehost', 'platform_share_test.go'], ['nativecapture', 'platform_failure_test.go'], ['nativecontrol', 'platform_share_test.go']]) {
        Replace[join(source, 'internal/app', pkg, name)] = resolve(import.meta.dirname, 'piik-share', pkg, name);
    }
    for (const name of ['adaptive_bitrate.go', 'adaptive_bitrate_test.go', 'share_gain.go', 'share_gain_test.go']) {
        Replace[join(source, 'internal/app/mediaedge', name)] = resolve(import.meta.dirname, 'piik-share/mediaedge', name);
    }
    patch('internal/app/mediaedge/audio.go', [
        ['type AudioSource struct {', 'type AudioSource struct {\n gainOffset atomic.Int32'],
        ['packet, err := source.encoder.Encode(pcm)', 'pcm = sharePCM(pcm, int(source.gainOffset.Load()) + 100)\n packet, err := source.encoder.Encode(pcm)'],
    ]);
    patch('internal/app/nativehost/session_test.go', [['func TestMain(tests *testing.M) {', 'func TestMain(tests *testing.M) {\n\tif os.Getenv("PIIK_NATIVEHOST_PIPE_FIXTURE") == "platform-audio" { runPlatformAudioFixture(); os.Exit(0) }']]);
    patch('internal/app/loopback/server.go', [[
        'type NativeMediaCapabilities struct {', 'type NativeMediaCapabilities struct {\n\tShareAudioGain bool `json:"shareAudioGain,omitempty"`\n\tEncodedRelayOnly bool `json:"encodedRelayOnly,omitempty"`\n\tIndependentAudio bool `json:"independentAudio,omitempty"`',
    ]]);
    patch('internal/app/nativecapture/probe.go', [
        ['type Capabilities struct {', 'type Capabilities struct {\n\tIndependentAudio bool `json:"independentAudio,omitempty"`'],
        ['HardwareH264 []Encoder', 'HardwareAV1 []Encoder `json:"hardwareAv1,omitempty"`\n\tHardwareH264 []Encoder'],
        ['len(adapter.HardwareH264) > maxEncoders {', 'len(adapter.HardwareH264) > maxEncoders || len(adapter.HardwareAV1) > maxEncoders {'],
        ['encoderIndexes := make(map[uint32]struct{}, len(adapter.HardwareH264))\n\t\tfor _, encoder := range adapter.HardwareH264 {', 'for _, encoders := range [][]Encoder{adapter.HardwareH264, adapter.HardwareAV1} {\n\t\tencoderIndexes := make(map[uint32]struct{}, len(encoders))\n\t\tfor _, encoder := range encoders {'],
        ['encoderIndexes[encoder.Index] = struct{}{}\n\t\t}\n\t}', 'encoderIndexes[encoder.Index] = struct{}{}\n\t\t}\n\t\t}\n\t}'],
    ]);
    patch('internal/app/app.go', [
        ['Video:                        summary.Video,',
            'ShareAudioGain:               capabilities.Platform == "windows" && capabilities.IndependentAudio,\n\t\t\tEncodedRelayOnly:             capabilities.Platform == "windows",\n\t\t\tIndependentAudio:             capabilities.Platform == "windows" && capabilities.IndependentAudio,\n\t\t\tVideo:                        summary.Video,'],
        ['MaxVideoBitrate:              nativecapture.MaxVideoBitrate,',
            'MaxVideoBitrate:              nativecapture.ScreenShareVideoBitrateLimit,'],
    ]);
    patch('internal/app/nativecontrol/wire.go', [[
        'type startShareRequest struct {', 'type startShareRequest struct {\n\tAudioMode string `json:"audioMode,omitempty"`\n\tAudioTarget *nativecapture.ProcessAudioTarget `json:"audioTarget,omitempty"`',
    ], ['Code string `json:"code"`', 'Code string `json:"code"`\n\tReason string `json:"reason,omitempty"`'],
    ['type shareEndedEvent struct {', 'type shareEndedEvent struct {\n\tReason string `json:"reason,omitempty"`']]);
    patch('internal/app/nativecontrol/session.go', [
        ['func nativeQualityProfile(settings qualitySettings) nativehost.QualityProfile {', `func nativeQualityProfile(settings qualitySettings) nativehost.QualityProfile {
\t// A cached room page may still send the previous encoder ceiling.
\tif settings.MaxBitrate > nativecapture.MaxVideoBitrate {
\t\treturn nativehost.QualityProfile{}
\t}
\tsettings.MaxBitrate = min(settings.MaxBitrate, nativecapture.ScreenShareVideoBitrateLimit)`],
        ['Relay: &mediaedge.RelayOptions{CaptureProcess: session.captureProcess, Capabilities: session.capabilities},', '// Platform relays forward only the existing representation.'],
        ['case "capture-options":', 'case "platform-audio-sources", "platform-share-status", "platform-share-gain":\n\t\treturn session.platformRequest(ctx, envelope, payload)\n\tcase "capture-options":'],
        ['case "start-share":', 'case "start-share", "platform-start-share":'],
        ['request.Codec != "h264" && request.Codec != "vp8"', 'request.Codec != "h264" && request.Codec != "vp8" && request.Codec != "av1"'],
        ['host, err := nativehost.Start(ctx, nativehost.Options{', 'if err := session.validatePlatformAudio(ctx, &request); err != nil { return nil, err }\n\thost, err := nativehost.Start(ctx, nativehost.Options{'],
        ['MicrophoneMixing: request.MicrophoneMixing && session.capabilities.Microphone,', 'PlatformAudioMode: request.AudioMode,\n\t\tPlatformAudioTarget: request.AudioTarget,\n\t\tMicrophoneMixing: request.MicrophoneMixing && session.capabilities.Microphone,'],
        ['AudioEnabled: request.Audio && session.capabilities.Summary().AudioFor(\n\t\t\trequest.Source.Kind,\n\t\t),', 'AudioEnabled: request.Audio && (request.AudioMode != "" || session.capabilities.Summary().AudioFor(request.Source.Kind)),'],
        ['Code:             "operation-failed",', 'Code:             "operation-failed",\n\t\tReason: platformFailureReason(request.Type, causes),'],
        ['ShareID: host.ShareID(),\n\t\t\tFailed:  err != nil,', 'ShareID: host.ShareID(),\n\t\t\tFailed:  err != nil,\n\t\t\tReason: host.PlatformEndReason(err),'],
    ]);
    patch('internal/app/nativehost/session.go', [
        ['InitialBitrate:  int(options.Profile.Video.Bitrate),', 'InitialBitrate:  mediaedge.NativeVideoInitialBitrate(options.Profile.Video.Bitrate),'],
        ['stream, err := nativecapture.StartVideo(parent, options.CaptureProcess, options.Video)', 'stream, err := startAdaptiveCaptureVideo(parent, options.CaptureProcess, options.Video)'],
        ['replacement, err := nativecapture.StartVideo(', 'replacement, err := startAdaptiveCaptureVideo('],
        ['type Options struct {', 'type Options struct {\n\tPlatformAudioMode string\n\tPlatformAudioTarget *nativecapture.ProcessAudioTarget'],
        ['type Session struct {', 'type Session struct {\n\tplatformMode string\n\tplatformCapture CaptureState\n\tplatformAudioFailed bool'],
        ['case nativecapture.FrameH264, nativecapture.FrameVP8:', 'case nativecapture.FrameH264, nativecapture.FrameVP8, nativecapture.FrameAV1:'],
        ['(frame.Kind == nativecapture.FrameH264) != (session.source.Codec() == "h264")', '!frame.MatchesVideoCodec(session.source.Codec())'],
        ['state.Codec != "h264" && state.Codec != "vp8"', 'state.Codec != "h264" && state.Codec != "vp8" && state.Codec != "av1"'],
        ['state.HardwareOnly != (state.Codec == "h264")', 'state.HardwareOnly != (state.Codec != "vp8")'],
        ['(state.Codec == "h264" && state.EncoderIndex == nil)', '(state.HardwareOnly && state.EncoderIndex == nil)'],
        ['(state.Codec == "vp8" && state.ProfileLevelID != "")', '(state.Codec != "h264" && state.ProfileLevelID != "")'],
        ['options.Video.Target,\n\t\t\toptions.ExcludeAudio,', 'platformAudioTarget(options),\n\t\t\taudioExclusion,'],
        ['var audioStream *nativecapture.Stream\n\tif options.AudioEnabled', 'if err := validatePlatformHostAudio(options); err != nil { _ = stream.Close(); _ = engine.Close(); return nil, err }\n\taudioExclusion := platformAudioExclusion(options)\n\tif options.PlatformAudioMode == "system" && audioExclusion == nil { _ = stream.Close(); _ = engine.Close(); return nil, nativecapture.PlatformError("system-exclusion-unavailable") }\n\tvar audioStream *nativecapture.Stream\n\tif options.AudioEnabled'],
        ['if audioErr != nil {\n\t\t\tslog.DebugContext(parent,', 'if audioErr != nil {\n\t\t\tif options.PlatformAudioMode != "" { _ = stream.Close(); _ = engine.Close(); return nil, nativecapture.PlatformError("audio-capture-failed") }\n\t\t\tslog.DebugContext(parent,'],
        ['shareID:        options.ShareID,', 'platformMode: options.PlatformAudioMode,\n\t\tshareID:        options.ShareID,'],
        ['if options.MicrophoneMixing {\n\t\tif session.audioSource == nil', 'if options.PlatformAudioMode != "" && options.AudioEnabled && session.audioSource == nil { cancel(); _ = stream.Close(); _ = engine.Close(); return nil, nativecapture.PlatformError("audio-capture-failed") }\n\tif options.MicrophoneMixing {\n\t\tif session.audioSource == nil'],
        ['status.applyBackend(&session.videoOptions)', 'session.platformObserve(status)\n\t\t\tstatus.applyBackend(&session.videoOptions)'],
        ['state.applyBackend(&options)\n\t\tsession.stream', 'session.platformCapture = CaptureState{}\n\t\tsession.platformObserve(state)\n\t\tstate.applyBackend(&options)\n\t\tsession.stream'],
        ['state.AdapterIndex, state.EncoderIndex = starting.AdapterIndex, starting.EncoderIndex', 'state.AdapterName, state.EncoderName = starting.AdapterName, starting.EncoderName\n\t\t\t\tstate.AdapterIndex, state.EncoderIndex = starting.AdapterIndex, starting.EncoderIndex'],
        ['"eof", errors.Is(err, io.EOF), diagnostics.Error(err))\n\t\t\treturn fail(errors.New("native capture process stopped unexpectedly"))', '"eof", errors.Is(err, io.EOF), diagnostics.Error(err))\n\t\t\treturn fail(err)'],
        ['slog.DebugContext(session.ctx, "piik-client", "event", "capture-audio-stream-ended",', 'session.mu.Lock(); session.platformAudioFailed = true; session.mu.Unlock()\n\t\tslog.DebugContext(session.ctx, "piik-client", "event", "capture-audio-stream-ended",'],
        ['audioEnabled bool,\n\texcludeAudio *nativecapture.CaptureTarget,\n) error {', 'audioEnabled bool,\n\texcludeAudio *nativecapture.CaptureTarget,\n) error {\n\tif session.platformMode != "" && session.platformMode != "none" { return errors.New("independent audio requires restarting the share") }'],
    ]);
    patch('internal/app/nativecapture/stream.go', [
        ['MaxVideoBitrate     = 240_000_000 // H.264 Level 5.2 Constrained Baseline video bitrate.',
            'MaxVideoBitrate     = 240_000_000 // H.264 Level 5.2 Constrained Baseline video bitrate.\n\tScreenShareVideoBitrateLimit = 50_000_000'],
        ['options.Codec != "auto" && options.Codec != "h264" && options.Codec != "vp8"', 'options.Codec != "auto" && options.Codec != "h264" && options.Codec != "vp8" && options.Codec != "av1"'],
        ['frame.Kind != FrameH264 && frame.Kind != FrameVP8', 'frame.Kind != FrameH264 && frame.Kind != FrameVP8 && frame.Kind != FrameAV1'],
        ['type Stream struct {', 'type Stream struct {\n\tplatformExited chan struct{}\n\tplatformFailure error'],
        ['stream := &Stream{\n\t\tcancel:', 'stream := &Stream{\n\t\tplatformExited: make(chan struct{}),\n\t\tcancel:'],
        ['stream.done <- waitErr', 'stream.platformFailure = classifyPlatformCaptureFailure(stderr.Bytes())\n\t\tclose(stream.platformExited)\n\t\tstream.done <- waitErr'],
        ['return frame, err\n}', 'if err != nil { err = stream.platformReadFailure(err) }\n\treturn frame, err\n}'],
        ['ready <- errors.New("native audio capture did not become ready")', 'ready <- readErr'],
    ]);
    patch('internal/app/nativecapture/protocol.go', [
        ['FrameControl          FrameKind = 7', 'FrameControl          FrameKind = 7\n\tFrameAV1              FrameKind = 8'],
        ['kind > FrameControl', 'kind > FrameAV1'],
        ['isVideo := kind == FrameH264 || kind == FrameVP8', 'isVideo := kind == FrameH264 || kind == FrameVP8 || kind == FrameAV1'],
        ['type Frame struct {', 'func (frame Frame) MatchesVideoCodec(codec string) bool {\n\treturn frame.Kind == FrameH264 && codec == "h264" || frame.Kind == FrameVP8 && codec == "vp8" || frame.Kind == FrameAV1 && codec == "av1"\n}\n\ntype Frame struct {'],
    ]);
    patch('internal/app/mediaedge/engine.go', [
        ['var videoCodecs = map[string]webrtc.RTPCodecParameters{', 'var videoCodecs = map[string]webrtc.RTPCodecParameters{\n\t"av1": {RTPCodecCapability: webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeAV1, ClockRate: videoClockRate, SDPFmtpLine: "profile=0;level-idx=13;tier=0", RTCPFeedback: h264Capability.RTCPFeedback}, PayloadType: 104},'],
        ['[]string{"h264", "vp8"}', '[]string{"h264", "vp8", "av1"}'],
    ]);
    // AV1 forwarding is supported from a native capture source. The native
    // relay's optional decode/resize path still accepts its existing codecs.
    patch('internal/app/mediaedge/receiver.go', [
        ['if _, supported := videoCodecs[name]; !supported {', 'if _, supported := videoCodecs[name]; !supported || name == "av1" {'],
    ]);
    patch('internal/app/mediaedge/source.go', [
        ['type Source struct {', 'type Source struct {\n\tstartupRefreshSent bool'],
        ['source.outputBitrates = append([]uint32(nil), ceilings...)', `source.outputBitrates = append([]uint32(nil), ceilings...)
\tvar startupBudget uint32
\tif len(source.formats) == 2 {
\t\tstartupBudget = adaptiveOriginalStartupBudget(ceilings[1])
\t}
\tsource.media.SetAdaptiveOriginalStartupBudget(startupBudget)`],
        ['group.budget = ceilings[slot]', 'group.budget = ceilings[slot]\n\t\tgroup.media.SetAdaptiveOriginalStartupBudget(startupBudget)'],
    ]);
    patch('internal/app/mediaedge/edge.go', [[
        'InitialBitrate: engine.initialBitrate, Audio: audio,',
        'InitialBitrate: engine.initialBitrate, Audio: audio, LocalPreview: options.Local,',
    ]]);
    patch('internal/app/mediaedge/groups.go', [
        ['original bool\n}', 'original bool\n\toriginalBudget int64\n}'],
        ['budget:   uint32(max(1000, min(state.VideoBudget, int64(ceiling))))})', 'budget:   uint32(max(1000, min(directNativeBudget, int64(ceiling))))})'],
        ['demands = append(demands, outputDemand{consumer: edge.transport, active: active, lower: lower,', 'var originalBudget int64\n\t\tif active && !edge.local && observed && state.Target == 1 {\n\t\t\toriginalBudget = state.VideoBudget\n\t\t}\n\t\tdirectNativeBudget := state.VideoBudget\n\t\tif lower { directNativeBudget = forwarding.NativeDirectRecoveryBudget(directNativeBudget) }\n\t\tdemands = append(demands, outputDemand{consumer: edge.transport, active: active, lower: lower, originalBudget: originalBudget,'],
        ['\treturn plan, nil\n}', '\tapplyAdaptiveNativeBitrate(plan.Bitrates, demands, hasLowerDemand)\n\tsource.refreshStartupReference(&plan)\n\treturn plan, nil\n}'],
        ['media.SetLowestLayerRateControlled(true)', 'media.SetLowestLayerRateControlled(true)\n\tmedia.SetAdaptiveOriginalStartupBudget(adaptiveOriginalStartupBudget(source.outputBitrates[1]))'],
    ]);
    patch('internal/media/forwarding/source.go', [
        ['lowestRateControlled atomic.Bool', 'lowestRateControlled atomic.Bool\n\tadaptiveOriginalStartupBudget atomic.Uint32'],
        ['func (source *Source) RateControlled(layer int32) bool {\n\treturn layer == 0 && !source.IsClosed() && source.lowestRateControlled.Load()\n}', `func (source *Source) SetAdaptiveOriginalStartupBudget(bps uint32) {
\tsource.adaptiveOriginalStartupBudget.Store(bps)
}

func (source *Source) AdaptiveOriginalStartupBudget() uint32 {
\treturn source.adaptiveOriginalStartupBudget.Load()
}

func (source *Source) RateControlled(layer int32) bool {
\treturn !source.IsClosed() && (layer == 0 && source.lowestRateControlled.Load() || layer == 1 && source.AdaptiveOriginalStartupBudget() > 0)
}`],
        ['!strings.EqualFold(options.Codec.MimeType, webrtc.MimeTypeVP8))', '!strings.EqualFold(options.Codec.MimeType, webrtc.MimeTypeVP8) &&\n\t\t\t!strings.EqualFold(options.Codec.MimeType, webrtc.MimeTypeAV1))'],
    ]);
    patch('internal/media/forwarding/output.go', [
        ['feedbackObserved func() bool', 'localPreview bool\n\tfeedbackObserved func() bool'],
        ['usage := output.BandwidthRequested()', `usage := output.BandwidthRequested()
\t// The preview does not control the shared encoder. Once it is receiving
\t// the highest layer, only its actual media can justify probing for more.
\tif output.current >= 0 && output.current == output.MaxLayer().Spatial &&
\t\toutput.current == output.allocation.TargetLayer.Spatial {
\t\tif output.localPreview {
\t\t\treturn max(usage-output.budget, 0), usage
\t\t}
\t\t// On the adaptive original, wait for media to consume at least half
\t\t// the existing budget before spending more bandwidth on padding.
\t\tif output.current == 1 && usage < output.budget/2 && controlledLayerCeiling(output.Receiver(), 1) > 0 {
\t\t\treturn 0, usage
\t\t}
\t}`],
        ['\tmaximum := output.MaxLayer().Spatial\n\tlowest := int32(-1)', `\tmaximum := output.MaxLayer().Spatial
\tvar originalStartupBudget uint32
\tif source, ok := receiver.(interface{ AdaptiveOriginalStartupBudget() uint32 }); ok {
\t\toriginalStartupBudget = source.AdaptiveOriginalStartupBudget()
\t}
\tlowest := int32(-1)`],
        ['\t\t\tif int64(layer.Bitrate) <= output.budget {', `\t\t\trequired := layer.Bitrate
\t\t\tif layer.SpatialLayer == 1 && originalStartupBudget > 0 {
\t\t\t\t// Wake the adaptive encoder at its startup budget. Forwarding
\t\t\t\t// still waits for measured media on that layer.
\t\t\t\trequired = min(required, originalStartupBudget)
\t\t\t}
\t\t\tif int64(required) <= output.budget {`],
        ['controlledLayerCeiling(output.Receiver(), output.allocation.TargetLayer.Spatial) > output.budget)', 'output.allocation.TargetLayer.Spatial == 0 && controlledLayerCeiling(output.Receiver(), 0) > output.budget)'],
    ]);
    patch('internal/media/forwarding/output_test.go', [
        ['controlled bool', 'controlled bool\n\tadaptiveOriginal bool'],
        ['return receiver.controlled && layer == 0', 'return receiver.controlled && layer == 0 || receiver.adaptiveOriginal && layer == 1'],
        ['// A budget below every nominal output', `// At the original resolution, content demand can change without an ICE
\t// event. Verify a quiet scene stops probe padding and motion restarts it.
\treceiver.adaptiveOriginal = true
\toutput.SetMaxSpatialLayer(1)
\tfor _, usage := range []int64{60_000, 160_000} {
\t\treceiver.rates[1][0] = usage
\t\toutput.SetBudget(200_000)
\t\toutput.current = 1
\t\tdelta, actual := output.probeDemand()
\t\tif actual != usage || (delta > 0) != (usage == 160_000) {
\t\t\tt.Fatalf("adaptive original usage %d: probe demand %d, measured %d", usage, delta, actual)
\t\t}
\t}
\toutput.current = -1
\treceiver.adaptiveOriginal = false
\treceiver.rates[1][0] = 300_000
\toutput.SetMaxSpatialLayer(2)
\t// A budget below every nominal output`],
        [
            'if !output.BandwidthLimited() {\n\t\t\tt.Fatalf("same-layer',
            `output.localPreview = true
\t\toutput.current = 0
\t\twant := int64(50_000)
\t\tif maximum == 0 {
\t\t\twant = 0
\t\t}
\t\tif delta, _ := output.probeDemand(); delta != want {
\t\t\tt.Fatalf("preview at layer 0 with maximum %d: probe demand %d, want %d", maximum, delta, want)
\t\t}
\t\toutput.localPreview = false
\t\toutput.current = -1
\t\tif !output.BandwidthLimited() {
\t\t\tt.Fatalf("same-layer`,
        ],
    ]);
    patch('internal/media/forwarding/transport.go', [
        ['type TransportOptions struct {', 'type TransportOptions struct {\n\tLocalPreview bool'],
        ['transport.Output.feedbackObserved = transport.observed.Load', 'transport.Output.localPreview = options.LocalPreview\n\ttransport.Output.feedbackObserved = transport.observed.Load'],
        [
            `goal := ccutils.ProbeClusterGoal{AvailableBandwidthBps: int(transport.target.Load()),
\t\tExpectedUsageBps: int(usage), DesiredBps: int(usage + max(delta*config.ProbeOveragePct/100, config.ProbeMinBps)),`,
            `capacity := transport.target.Load()
\tdesired := usage + max(delta*config.ProbeOveragePct/100, config.ProbeMinBps)
\tif controlledLayerCeiling(transport.Output.Receiver(), 1) > 0 {
\t\t// The adaptive encoder's ceiling describes its capability. Use the
\t\t// connection's current estimate to bound each step of recovery.
\t\tdesired = min(desired, capacity + capacity/2)
\t\tif desired <= usage {
\t\t\treturn
\t\t}
\t}
\tgoal := ccutils.ProbeClusterGoal{AvailableBandwidthBps: int(capacity),
\t\tExpectedUsageBps: int(usage), DesiredBps: int(desired),`,
        ],
    ]);
    patch('internal/media/forwarding/recovery_test.go', [
        ['"github.com/livekit/livekit-server/pkg/sfu"', '"github.com/livekit/livekit-server/pkg/sfu"\n\t"github.com/livekit/livekit-server/pkg/sfu/ccutils"'],
        ['"encoded-frame-bursts", "raw-forwarding"', '"encoded-frame-bursts", "raw-forwarding", "adaptive-native-ceiling", "adaptive-native-high-rtt", "adaptive-native-deep-drop", "adaptive-native-encoder-overrun"'],
        ['raw := scenario == "raw-forwarding"', `raw := scenario == "raw-forwarding"
\thighRTT := scenario == "adaptive-native-high-rtt"
\tencoderOverrun := scenario == "adaptive-native-encoder-overrun"
\tdeepDrop := scenario == "adaptive-native-deep-drop" || encoderOverrun
\tadaptive := scenario == "adaptive-native-ceiling" || highRTT || deepDrop`],
        ['\tif bursts {\n\t\t// Average', `\tif adaptive {
\t\tduration, recoveredAt = 36*time.Second, 29*time.Second
\t\tlowBitrate, highBitrate, recoveredBitrate = 750_000, 3_000_000, 2_000_000
\t}
\tif highRTT || deepDrop {
\t\tduration, recoveredAt = 54*time.Second, 47*time.Second
\t}
\tif bursts {
\t\t// Average`],
        ['if recoverLowest {\n\t\t\t\tcapacity = 120_000', 'if recoverLowest || deepDrop {\n\t\t\t\tcapacity = 120_000'],
        ['if recoverLowest && elapsed >= 12', 'if (recoverLowest || deepDrop) && elapsed >= 12'],
        ['router, err := vnet.NewRouter(&vnet.RouterConfig{CIDR: "10.0.0.0/24", MinDelay: 20 * time.Millisecond, LoggerFactory: log})', `oneWayDelay := 20 * time.Millisecond
\tif highRTT {
\t\toneWayDelay = 140 * time.Millisecond
\t}
\trouter, err := vnet.NewRouter(&vnet.RouterConfig{CIDR: "10.0.0.0/24", MinDelay: oneWayDelay, LoggerFactory: log})`],
        ['if !bursts && (!dormant', `if deepDrop && minimum > 200_000 {
\t\tt.Fatalf("deep-drop fixture did not reach a low send budget: %d", minimum)
\t}
\tif !bursts && (!dormant`],
        ['source, err := NewEncodedSource(SourceOptions{ID: "recovery"', `originalCeiling := uint32(highBitrate)
\tif adaptive {
\t\toriginalCeiling = 50_000_000
\t}
\tsource, err := NewEncodedSource(SourceOptions{ID: "recovery"`],
        ['Height: 16, Bitrate: uint32(highBitrate)', 'Height: 16, Bitrate: originalCeiling'],
        ['source.SetLowestLayerRateControlled(!raw)', `source.SetLowestLayerRateControlled(!raw)
\tif adaptive {
\t\tsource.SetAdaptiveOriginalStartupBudget(uint32(highBitrate))
\t}`],
        ['data := make([]byte, max(len(sfu.VP8KeyFrame8x8), int(source.CodecBudget(layer, bitrate)/8/30)))', `codecTarget := source.CodecBudget(layer, bitrate)
			if encoderOverrun && layer == 0 && state.VideoBudget < 2_000_000 {
				if os.Getenv("PIIK_RECOVERY_WITHOUT_HEADROOM") == "" {
					codecTarget = source.CodecBudget(layer, min(int64(lowBitrate), NativeDirectRecoveryBudget(state.VideoBudget)))
				}
				// Model a busy native encoder overshooting at low rates while
				// preserving the real RTP/TWCC loop.
				codecTarget = codecTarget * 135 / 100
			}
			data := make([]byte, max(len(sfu.VP8KeyFrame8x8), int(codecTarget/8/30)))`],
        ['for layer, bitrate := range []int64{lowest, int64(highBitrate)} {', `original := int64(highBitrate)
\t\tif adaptive {
\t\t\toriginal = max(1000, state.VideoBudget * 85 / 100)
\t\t}
\t\tfor layer, bitrate := range []int64{lowest, original} {`],
        ['\t\t\ttransport.mu.Lock()\n\t\t\tt.Logf(', `\t\t\ttransport.mu.Lock()
\t\t\tif adaptive && transport.probe.Id != ccutils.ProbeClusterIdInvalid {
\t\t\t\tgoal := transport.probe.Goal
\t\t\t\tif goal.DesiredBps > goal.AvailableBandwidthBps + goal.AvailableBandwidthBps / 2 {
\t\t\t\t\ttransport.mu.Unlock()
\t\t\t\t\tt.Fatalf("adaptive probe requested %d bps at an estimate of %d bps", goal.DesiredBps, goal.AvailableBandwidthBps)
\t\t\t\t}
\t\t\t}
\t\t\tt.Logf(`],
    ]);
    patch('internal/media/forwarding/encoded_source_test.go', [
        ['func TestCodecBudgetUsesActualSourceFraming', `func TestNativeDirectRecoveryBudgetReservesOnlyLowRateHeadroom(t *testing.T) {
	low := int64(547_825)
	if budget := NativeDirectRecoveryBudget(low); budget <= 0 || budget*135/100 > low {
		t.Fatalf("recovery leaves insufficient room for a busy native encoder: %d", budget)
	}
	for _, budget := range []int64{0, 2_000_000, 13_000_000} {
		if got := NativeDirectRecoveryBudget(budget); got != budget {
			t.Fatalf("unexpected normal-rate change: %d -> %d", budget, got)
		}
	}
	if budget := NativeDirectRecoveryBudget(1_950_000); budget < 1_900_000 || budget >= 1_950_000 {
		t.Fatalf("headroom did not taper smoothly: %d", budget)
	}
}

func TestCodecBudgetUsesActualSourceFraming`],
    ]);
    patch('internal/media/forwarding/encoded_source.go', [
        ['payloader = &codecs.VP8Payloader{EnablePictureID: true}\n\t\t}', 'payloader = &codecs.VP8Payloader{EnablePictureID: true}\n\t\t} else if options.Codec.MimeType == webrtc.MimeTypeAV1 {\n\t\t\tpayloader = &codecs.AV1Payloader{}\n\t\t}'],
        ['// CodecBudget converts', `// NativeDirectRecoveryBudget leaves headroom for the real-time Windows
// encoder when the direct child has fallen to its low rendition. The
// transport still owns the bandwidth estimate and must prove any increase
// through its usual congestion and probing gates.
func NativeDirectRecoveryBudget(budget int64) int64 {
	if budget <= 0 || budget >= 2_000_000 {
		return budget
	}
	// Keep up to 30% free below 1 Mbps, tapering to zero at 2 Mbps.
	reservePermille := min(300, (2_000_000-budget)*300/1_000_000)
	return budget - budget*reservePermille/1000
}

// CodecBudget converts`],
    ]);
}
