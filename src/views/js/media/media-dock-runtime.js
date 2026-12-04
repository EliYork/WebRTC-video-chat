(function exposeVoiceMediaDockRuntime(global) {
    'use strict';

    const RESOLUTION_PRESETS = Object.freeze([
        'auto',
        '720p',
        '1080p',
        '1440p',
        '2160p',
    ]);
    const FRAME_RATES = Object.freeze([15, 30, 60]);
    const DEFAULT_SCREEN_SHARE_OPTIONS = Object.freeze({
        resolutionPreset: '1080p',
        frameRate: 60,
        mode: 'game',
    });
    const DEVICE_TYPES = Object.freeze(['mic', 'camera', 'output']);
    const DEVICE_HOVER_CLOSE_MS = 300;
    const DEVICE_LONG_PRESS_MS = 500;
    const REQUIRED_REFS = Object.freeze({
        callDuration: '#callDuration',
        cameraButton: '#toggleVideo',
        cameraDeviceStatus: '#cameraDeviceStatus',
        cameraList: '[data-device-list="camera"]',
        copyButton: '#copyRoomLink',
        frameRateSelect: '[data-screen-share-frame-rate]',
        localUserName: '#localUserName',
        micButton: '#toggleAudio',
        micDeviceStatus: '#micDeviceStatus',
        micGainSlider: '#micGainSlider',
        micGainValue: '#micGainValue',
        micList: '[data-device-list="mic"]',
        noiseModeSelect: '[data-audio-noise-mode]',
        speechGateToggle: '[data-rnnoise-speech-gate]',
        processingStatus: '[data-audio-processing-status]',
        outputButton: '#toggleOutput',
        outputDeviceStatus: '#outputDeviceStatus',
        outputList: '[data-device-list="output"]',
        outputSlider: '#outputVolume',
        outputValue: '#outputVolumeValue',
        resolutionSelect: '[data-screen-share-resolution]',
        screenButton: '#shareScreen',
        screenSettingsStatus: '[data-screen-share-settings-status]',
        screenStartButton: '[data-screen-share-start]',
        screenCancelButton: '[data-screen-share-cancel]',
        screenStatus: '#screenStatusText',
        sessionButton: '#destroyPeer',
        statusMessages: '#voiceStatusMessages',
    });

    const clamp = (value, minimum, maximum, fallback) => {
        const numericValue = Number(value);
        return Number.isFinite(numericValue)
            ? Math.max(minimum, Math.min(maximum, numericValue))
            : fallback;
    };
    const formatDuration = (durationMs = 0) => {
        const seconds = Math.max(0, Math.floor(Number(durationMs) / 1000));
        const minutes = Math.floor(seconds / 60);
        const remainingSeconds = seconds % 60;
        return `${String(minutes).padStart(2, '0')}:${String(
            remainingSeconds
        ).padStart(2, '0')}`;
    };
    const normalizeResolutionPreset = (value) =>
        RESOLUTION_PRESETS.includes(value)
            ? value
            : DEFAULT_SCREEN_SHARE_OPTIONS.resolutionPreset;
    const normalizeFrameRate = (value) => {
        const numericValue = Number(value);
        return FRAME_RATES.includes(numericValue)
            ? numericValue
            : DEFAULT_SCREEN_SHARE_OPTIONS.frameRate;
    };
    const setButtonLabel = (button, label) => {
        button.title = label;
        button.setAttribute('aria-label', label);
    };
    const setText = (element, value) => {
        if (element) {
            element.textContent = String(value ?? '');
        }
    };

    const createMediaDockRuntime = ({
        root,
        adapter,
        initialScreenShareOptions = DEFAULT_SCREEN_SHARE_OPTIONS,
        getLastScreenShareOptions = () => initialScreenShareOptions,
        logger = global.console,
        morphIconUI = global.VoiceMorphIconUI,
    } = {}) => {
        if (!root) {
            throw new Error('Media Dock requires a root element.');
        }
        if (!adapter) {
            throw new Error('Media Dock requires an adapter.');
        }

        [
            'getSnapshot',
            'hangUp',
            'joinVoice',
            'leaveVoice',
            'selectCamera',
            'selectMicrophone',
            'selectOutput',
            'setOutputMuted',
            'setOutputVolume',
            'startScreenShare',
            'stopScreenShare',
            'subscribe',
            'toggleCamera',
            'toggleMicrophone',
        ].forEach((name) => {
            if (typeof adapter[name] !== 'function') {
                throw new TypeError(`Media Dock requires adapter.${name}().`);
            }
        });

        let initialized = false;
        let destroyed = false;
        let refs;
        let unsubscribe;
        let lastSnapshot = {};
        let openPopoverType;
        let popoverRevision = 0;
        let closeWatcher;
        let popovers = [];
        let fallbackPopup;
        let fallbackPlaceholder;
        let fallbackBackdrop;
        let previousFocus;
        let hoverCloseTimer;
        let copyRestoreTimer;
        let resolutionPreset = normalizeResolutionPreset(
            initialScreenShareOptions.resolutionPreset
        );
        let frameRate = normalizeFrameRate(initialScreenShareOptions.frameRate);
        let shareMode = initialScreenShareOptions.mode === 'detail' ? 'detail' : 'game';
        let codecMode = ['av1', 'h264', 'vp8'].includes(initialScreenShareOptions.codecMode) ? initialScreenShareOptions.codecMode : 'auto';
        let startBitrate = ['1500', '5500'].includes(String(initialScreenShareOptions.startBitrate)) ? String(initialScreenShareOptions.startBitrate) : 'browser';
        let editorMode = 'source';
        let observedSharing = false;
        const screenPanel = () => popovers.find(el => el.dataset.devicePopover === 'screen');
        const screenField = selector => screenPanel()?.querySelector(selector) || root.querySelector(selector);
        const signalDialog = (name, detail) => {
            if (global.CustomEvent) global.document.dispatchEvent(new global.CustomEvent(name, { detail }));
        };
        const pendingActions = new Set();
        const intentRevisions = new Map();
        const listenerCleanups = [];

        const resolveRefs = () => {
            const resolved = Object.fromEntries(
                Object.entries(REQUIRED_REFS).map(([name, selector]) => [
                    name,
                    root.querySelector(selector),
                ])
            );
            const missing = Object.entries(resolved)
                .filter(([, element]) => !element)
                .map(([name]) => name);

            if (missing.length) {
                throw new Error(
                    `Media Dock is missing required element(s): ${missing.join(', ')}.`
                );
            }
            resolved.outputUnsupported = root.querySelector(
                '[data-output-unsupported]'
            );
            return resolved;
        };
        const listen = (target, type, listener, options) => {
            target?.addEventListener?.(type, listener, options);
            listenerCleanups.push(() =>
                target?.removeEventListener?.(type, listener, options)
            );
        };
        const getSnapshot = () => ({
            ...lastSnapshot,
            screenShareFrameRate: frameRate,
            screenShareResolutionPreset: resolutionPreset,
            screenShareMode: shareMode,
            screenShareCodecMode: codecMode,
            screenShareStartBitrate: startBitrate,
        });
        const getCurrentAdapterSnapshot = () => {
            lastSnapshot = adapter.getSnapshot() || {};
            return lastSnapshot;
        };
        const isActive = () => initialized && !destroyed;

        const renderToggleButton = ({
            button,
            enabled,
            disabled,
            iconClass,
            iconName,
            label,
            pending,
            cancelPending = false,
        }) => {
            button.classList.toggle('is-off', !enabled);
            button.disabled = Boolean(disabled || (pending && !cancelPending));
            button.setAttribute('aria-busy', String(Boolean(pending)));
            button.setAttribute('aria-pressed', String(Boolean(enabled)));
            setButtonLabel(button, label);
            if (!morphIconUI?.syncButtonIcon?.(button, iconName)) {
                const icon = button.querySelector('i');
                if (icon) {
                    icon.className = iconClass;
                }
            }
        };
        const getDeviceLabel = (device, index, fallbackPrefix) =>
            device?.label || `${fallbackPrefix} ${index + 1}`;
        const renderDeviceList = ({
            devices,
            list,
            selectedDeviceId,
            status,
            type,
        }) => {
            const fallbackPrefix =
                type === 'mic'
                    ? '麦克风'
                    : type === 'camera'
                      ? '摄像头'
                      : '输出设备';
            const normalizedSelected = selectedDeviceId || 'default';
            const allDevices = [
                { deviceId: 'default', label: '默认设备' },
                ...(Array.isArray(devices) ? devices : []).filter(
                    (device) => device?.deviceId !== 'default'
                ),
            ];

            list.replaceChildren();
            allDevices.forEach((device, index) => {
                const button = global.document.createElement('button');
                const label = global.document.createElement('span');
                const icon = global.document.createElement('i');
                const isSelected = device.deviceId === normalizedSelected;

                button.type = 'button';
                button.className = 'media-device-option';
                button.dataset.deviceId = device.deviceId;
                button.dataset.deviceType = type;
                button.setAttribute('aria-pressed', String(isSelected));
                label.textContent =
                    device.deviceId === 'default'
                        ? '默认设备'
                        : getDeviceLabel(device, index - 1, fallbackPrefix);
                icon.className = 'fas fa-check';
                icon.setAttribute('aria-hidden', 'true');
                button.append(label, icon);
                list.append(button);
            });

            const selectedDevice = allDevices.find(
                (device) => device.deviceId === normalizedSelected
            );
            setText(
                status,
                normalizedSelected === 'default'
                    ? '默认设备'
                    : selectedDevice?.label || '已选择设备'
            );
        };
        const renderOutput = (snapshot) => {
            const volume = clamp(snapshot.outputVolume, 0, 2, 1);
            const percent = Math.round(volume * 100);
            const muted = Boolean(snapshot.outputMuted);
            const label = refs.outputButton.querySelector('span');

            refs.outputButton.classList.toggle('is-off', muted || volume === 0);
            refs.outputButton.setAttribute('aria-pressed', String(muted));
            setButtonLabel(
                refs.outputButton,
                muted ? `播放已静音，音量 ${percent}%` : `播放音量 ${percent}%`
            );
            if (
                !morphIconUI?.syncButtonIcon?.(
                    refs.outputButton,
                    muted || volume === 0 ? 'volume-off' : 'volume-2'
                )
            ) {
                const icon = refs.outputButton.querySelector('i');
                if (icon) {
                    icon.className =
                        muted || volume === 0
                            ? 'fas fa-volume-up media-dock-icon-slash'
                            : volume < 0.5
                              ? 'fas fa-volume-down'
                              : 'fas fa-volume-up';
                }
            }
            setText(label, muted ? '已静音' : '声音');
            refs.outputSlider.value = String(volume);
            refs.outputSlider.title = `${percent}%`;
            refs.outputSlider.setAttribute('aria-valuetext', `${percent}%`);
            setText(refs.outputValue, `${percent}%`);
        };
        const renderNoise = (snapshot) => {
            const modeSelect = refs.noiseModeSelect;
            if (refs.speechGateToggle) {
                refs.speechGateToggle.checked = snapshot.rnnoiseSpeechGateEnabled !== false;
                refs.speechGateToggle.disabled = snapshot.requestedNoiseMode !== 'rnnoise' ||
                    Boolean(snapshot.audioSettingsPending) ||
                    typeof adapter.setRnnoiseSpeechGate !== 'function' ||
                    (snapshot.audioProcessing?.mode === 'rnnoise' && snapshot.audioProcessing.speechGateSupported === false);
            }
            if (modeSelect) {
                modeSelect.value = snapshot.requestedNoiseMode || 'browser';
                modeSelect.dataset.activeNoiseMode = snapshot.audioProcessing?.mode || '';
                modeSelect.setAttribute('aria-busy', String(Boolean(snapshot.audioSettingsPending)));
                const rnnoiseOption = modeSelect.querySelector('[value="rnnoise"]');
                if (rnnoiseOption) rnnoiseOption.disabled = !snapshot.aiNoiseSupported;
            }
            const diagnostic = refs.processingStatus;
            if (diagnostic) {
                diagnostic.hidden = !snapshot.audioSettingsError;
                setText(diagnostic, snapshot.audioSettingsError ? '降噪切换失败，请重试。' : '');
            }
            const micGain = clamp(snapshot.microphoneGain, 0, 200, 100);
            refs.micGainSlider.value = String(micGain);
            setText(refs.micGainValue, `${Math.round(micGain)}%`);
        };
        const renderStatusMessages = (snapshot) => {
            const messages = [];
            Object.entries(snapshot.mediaErrors || {}).forEach(
                ([kind, message]) => {
                    if (message) {
                        messages.push({ kind, message });
                    }
                }
            );

            refs.statusMessages.replaceChildren();
            messages.forEach(({ kind, message }) => {
                const item = global.document.createElement('span');
                item.className = 'voice-status-message';
                item.dataset.voiceStatusKind = kind;
                item.textContent = message;
                if (['output', 'playback', 'audio-connection'].includes(kind)) {
                    const recover = global.document.createElement('button');
                    recover.type = 'button';
                    recover.className = 'voice-status-recover no-drag';
                    recover.textContent = '恢复声音';
                    recover.dataset.audioRecovery = 'true';
                    item.append(recover);
                }
                refs.statusMessages.append(item);
            });
            refs.statusMessages.classList.toggle(
                'hidden',
                messages.length === 0
            );
        };
        const renderSessionButton = (snapshot) => {
            const joining =
                snapshot.desiredVoiceJoined && !snapshot.actualVoiceJoined;
            const joined = Boolean(snapshot.actualVoiceJoined);
            const action = joined ? 'hangup' : joining ? 'leave' : 'join';
            const label = joined
                ? '离开当前语音频道'
                : joining
                  ? '取消加入语音'
                  : '加入当前语音频道';
            const icon = refs.sessionButton.querySelector('i');

            refs.sessionButton.classList.remove('hidden');
            refs.sessionButton.dataset.sessionAction = action;
            refs.sessionButton.disabled = pendingActions.has('session');
            refs.sessionButton.setAttribute(
                'aria-busy',
                String(pendingActions.has('session'))
            );
            setButtonLabel(refs.sessionButton, label);
            setText(refs.sessionButton.querySelector('[data-session-label]'), joined ? '离开语音' : joining ? '取消加入' : '加入语音');
            if (icon) {
                icon.className =
                    action === 'join' ? 'fas fa-phone' : 'fas fa-phone-slash';
            }
        };
        const render = (snapshot = adapter.getSnapshot()) => {
            if (!isActive()) {
                return false;
            }
            lastSnapshot = snapshot || {};
            const mediaAvailable = Boolean(lastSnapshot.mediaControlsAvailable);
            const microphonePending =
                Boolean(lastSnapshot.microphonePending) ||
                pendingActions.has('microphone');
            const cameraPending =
                Boolean(lastSnapshot.cameraPending) ||
                pendingActions.has('camera');
            const screenPending =
                Boolean(lastSnapshot.screenSharePending) ||
                pendingActions.has('screen');
            const sharing = Boolean(lastSnapshot.screenShareEnabled);
            if (sharing) observedSharing = true;
            if (!lastSnapshot.actualVoiceJoined && !lastSnapshot.desiredVoiceJoined) observedSharing = false;
            const screenSelectDisabled = screenPending;

            root.classList.remove('hidden');
            root.dataset.connectionState =
                lastSnapshot.connectionState || 'idle';
            root.dataset.mediaDockInitialized = 'true';
            root.setAttribute(
                'aria-busy',
                String(microphonePending || cameraPending || screenPending)
            );
            if (global.document.activeElement !== refs.localUserName)
                refs.localUserName.value = lastSnapshot.displayName || 'Guest';
            setText(
                refs.callDuration,
                formatDuration(lastSnapshot.callDurationMs)
            );
            const signal = root.querySelector('#callSignal');
            if (signal) {
                const quality = lastSnapshot.connectionQuality || {};
                signal.dataset.quality = quality.status || 'unknown';
                signal.dataset.bars = String(quality.bars ?? 0);
                const detail = quality.detail || '通话质量尚未测量';
                const format = (value, unit) => Number.isFinite(value) ? `${Math.round(value * 10) / 10}${unit}` : '';
                const micRate = format(quality.micKbps, ' kbps');
                const readout = root.querySelector('#callSignalDetail');
                if (readout) {
                    const metrics = [
                        ['rtt', format(quality.rttMs, ' ms')],
                        ['loss', format(quality.lossPercent, '%')],
                        ['mic-rate', micRate],
                    ];
                    let hasVisibleMetric = false;
                    for (const [name, value] of metrics) {
                        const field = readout.querySelector(`[data-call-${name}]`);
                        if (!field?.parentElement) continue;
                        field.parentElement.hidden = !value;
                        setText(field, value);
                        hasVisibleMetric ||= Boolean(value);
                    }
                    readout.hidden = !hasVisibleMetric;
                }
                signal.setAttribute('aria-label', micRate ? `${detail} · 麦克风发送 ${micRate}` : detail);
            }
            const micOn = Boolean(lastSnapshot.microphoneEnabled);
            const cameraOn = Boolean(lastSnapshot.cameraIntentOnly ? lastSnapshot.cameraIntent : lastSnapshot.cameraEnabled);
            renderToggleButton({
                button: refs.micButton,
                disabled: !(lastSnapshot.microphoneControlsAvailable ?? mediaAvailable),
                enabled: micOn,
                iconClass: micOn ? 'fas fa-microphone' : 'fas fa-microphone-slash',
                iconName: lastSnapshot.microphoneEnabled ? 'mic' : 'mic-off',
                label: lastSnapshot.microphoneIntentOnly
                    ? lastSnapshot.microphoneEnabled ? '加入语音后开启麦克风，点击关闭' : '加入语音后保持关闭，点击开启'
                    : lastSnapshot.microphonePending && !lastSnapshot.microphoneEnabled
                    ? '取消开启麦克风'
                    : lastSnapshot.microphoneError
                    ? '麦克风不可用'
                    : lastSnapshot.microphoneEnabled
                      ? '关闭麦克风'
                      : '打开麦克风',
                pending: microphonePending,
                cancelPending: Boolean(lastSnapshot.microphonePending),
            });
            renderToggleButton({
                button: refs.cameraButton,
                disabled: !(mediaAvailable || lastSnapshot.cameraIntentOnly),
                enabled: cameraOn,
                iconClass: cameraOn ? 'fas fa-video' : 'fas fa-video-slash',
                iconName: cameraOn ? 'video' : 'video-off',
                label: lastSnapshot.cameraIntentOnly && !lastSnapshot.desiredVoiceJoined
                    ? cameraOn ? '加入语音后开启摄像头，点击关闭' : '加入语音后保持摄像头关闭，点击开启'
                    : lastSnapshot.cameraPending
                    ? lastSnapshot.cameraEnabled ? '关闭摄像头' : '取消开启摄像头'
                    : lastSnapshot.cameraError
                    ? '摄像头不可用'
                    : lastSnapshot.cameraEnabled
                      ? '关闭摄像头'
                      : '打开摄像头',
                pending: cameraPending,
                cancelPending: Boolean(lastSnapshot.cameraPending),
            });
            renderToggleButton({
                button: refs.screenButton,
                disabled: !mediaAvailable,
                enabled: sharing,
                iconClass: sharing ? 'fas fa-desktop' : 'fas fa-desktop media-dock-icon-slash',
                iconName: sharing ? 'screen-share' : 'screen-share-off',
                label: sharing ? '停止屏幕共享' : '开始屏幕共享',
                pending: screenPending && !sharing,
            });
            setText(
                refs.screenButton.querySelector('span'),
                sharing ? '停止共享' : '共享'
            );
            const native = screenField('[data-screen-share-provider]')?.value === 'native';
            const sourceReady = !native || (sharing && editorMode === 'quality') || Boolean(screenField('[data-piik-native-source]')?.value);
            const browserUnsupported = !native && lastSnapshot.browserScreenShareSupported === false;
            const pickerUnavailable = browserUnsupported && (!sharing || editorMode !== 'quality');
            const nativeApplication = screenField('[data-native-audio-target]');
            const nativeAudioMode = screenField('[data-native-audio-mode]');
            const audioReady = !native || (!nativeAudioMode?.selectedOptions?.[0]?.disabled &&
                (nativeAudioMode?.value !== 'application' ||
                    (Boolean(nativeApplication?.value) && !nativeApplication?.selectedOptions?.[0]?.disabled)));
            refs.screenStartButton.disabled = !mediaAvailable || screenPending || !sourceReady || !audioReady || pickerUnavailable;
            setText(screenField('[data-share-browser-title]'), browserUnsupported ? '此浏览器不支持屏幕共享' : '屏幕、窗口或浏览器标签页');
            const browserHint = screenField('[data-share-browser-hint]');
            if (browserHint) browserHint.hidden = !browserUnsupported;
            setText(browserHint, browserUnsupported ? '可在电脑浏览器或 Windows 客户端发起共享。' : '');
            setText(refs.screenStartButton, screenPending ? '正在处理…' : sharing ? (editorMode === 'quality' ? '应用画质' : '切换来源') : native ? '开始共享' : '选择画面');
            refs.screenStatus.classList.toggle('hidden', !sharing && !screenPending && !observedSharing);
            refs.resolutionSelect.value = resolutionPreset;
            refs.frameRateSelect.value = String(frameRate);
            refs.resolutionSelect.disabled = screenSelectDisabled;
            refs.frameRateSelect.disabled = screenSelectDisabled;
            const modeSelect = screenField('[data-screen-share-mode]');
            if (modeSelect) {
                modeSelect.value = shareMode;
                modeSelect.disabled = screenSelectDisabled;
            }
            const selectedCodec = native && codecMode === 'vp8' ? 'auto' : codecMode;
            for (const [selector, value] of [['[data-screen-share-codec]', selectedCodec], ['[data-screen-share-start-bitrate]', startBitrate]]) {
                const select = screenField(selector);
                if (select) { select.value = value; select.disabled = screenSelectDisabled; }
            }
            const vp8Option = screenField('[data-screen-share-codec] option[value="vp8"]');
            if (vp8Option) { vp8Option.hidden = native; vp8Option.disabled = native; }
            const av1Option = screenField('[data-screen-share-codec] option[value="av1"]');
            setText(av1Option, native ? 'AV1 硬件编码' : 'AV1 优先（实验）');
            const stateText = screenPending ? '正在处理共享…' : sharing ? (lastSnapshot.screenShareAudioActive ? '共享画面和声音' : '共享画面') : '已停止共享';
            setText(refs.screenStatus, stateText);
            refs.screenStatus.dataset.shareState = screenPending ? 'pending' : sharing ? 'active' : 'stopped';
            const stageControls = global.document.querySelector?.('[data-local-share-controls]');
            if (stageControls) {
                stageControls.hidden = !sharing && !screenPending;
                setText(stageControls.querySelector('[data-local-share-state]'), stateText);
                stageControls.querySelectorAll('[data-share-action]').forEach(button => { button.disabled = screenPending && button.dataset.shareAction !== 'stop'; });
            }
            const stopButton = screenField('[data-share-action="stop"]');
            if (stopButton) stopButton.hidden = !sharing && !screenPending;
            const provider = screenField('[data-screen-share-provider]');
            screenPanel()?.querySelectorAll('[data-screen-share-cancel]').forEach(button => { button.disabled = screenPending; });
            const sourceSection = screenField('[data-share-source-section]');
            if (sourceSection) sourceSection.hidden = sharing && editorMode === 'quality';
            const browserSource = screenField('[data-share-browser-source]');
            if (browserSource) browserSource.hidden = native;
            const nativeSection = screenField('[data-piik-native-options]');
            if (nativeSection) nativeSection.hidden = !native;
            const modeRow = screenField('[data-share-mode-row]');
            if (modeRow) modeRow.hidden = native;
            screenPanel()?.querySelectorAll('[data-screen-share-audio], [data-screen-share-bitrate], [data-native-audio-mode], [data-native-audio-target]').forEach(el => { el.disabled = screenPending; });
            const routeMode = screenField('[data-screen-share-route-mode]');
            if (routeMode) routeMode.disabled = sharing || screenPending;
            setText(screenField('[data-share-dialog-title]'), sharing ? (editorMode === 'quality' ? '调整共享画质' : '切换共享内容') : '选择共享内容');
            const old = lastSnapshot.screenShareOptions;
            const audioMode = screenField('[data-native-audio-mode]')?.value || 'none';
            const audio = native ? audioMode !== 'none' : screenField('[data-screen-share-audio]')?.checked === true;
            const restart = sharing && (old?.provider !== (native ? 'native' : 'web') || old?.shareAudio !== audio ||
                (native && (old?.nativeAudioMode !== audioMode || old?.nativeAudioTargetKey !== (screenField('[data-native-audio-target]')?.value || '') || (editorMode === 'source' && audioMode !== 'none'))) ||
                old?.codecMode !== selectedCodec || (!native && !provider));
            setText(
                refs.screenSettingsStatus,
                screenPending ? '正在应用…' : restart ? '观看画面将短暂中断' : ''
            );

            renderSessionButton(lastSnapshot);
            renderOutput(lastSnapshot);
            renderNoise(lastSnapshot);
            renderDeviceList({
                devices: lastSnapshot.availableMicrophones,
                list: refs.micList,
                selectedDeviceId: lastSnapshot.selectedMicrophoneId,
                status: refs.micDeviceStatus,
                type: 'mic',
            });
            renderDeviceList({
                devices: lastSnapshot.availableCameras,
                list: refs.cameraList,
                selectedDeviceId: lastSnapshot.selectedCameraId,
                status: refs.cameraDeviceStatus,
                type: 'camera',
            });
            renderDeviceList({
                devices: lastSnapshot.availableOutputs,
                list: refs.outputList,
                selectedDeviceId: lastSnapshot.selectedOutputId,
                status: refs.outputDeviceStatus,
                type: 'output',
            });
            refs.outputUnsupported?.classList.toggle(
                'hidden',
                !lastSnapshot.outputSelectionUnsupported
            );
            renderStatusMessages(lastSnapshot);
            return true;
        };

        const runIntent = async (key, action, supersede = false) => {
            if (!isActive() || (!supersede && pendingActions.has(key))) {
                return false;
            }
            const revision = (intentRevisions.get(key) || 0) + 1;
            intentRevisions.set(key, revision);
            pendingActions.add(key);
            render(lastSnapshot);
            const isCurrent = () => isActive() && intentRevisions.get(key) === revision;
            try {
                return await action(isCurrent);
            } catch (error) {
                logger?.warn?.(`Media Dock ${key} action failed.`, error);
                return false;
            } finally {
                if (intentRevisions.get(key) === revision) {
                    pendingActions.delete(key);
                    if (isActive()) render(getCurrentAdapterSnapshot());
                }
            }
        };
        const handleSessionClick = () => {
            const snapshot = getCurrentAdapterSnapshot();
            void runIntent('session', () =>
                snapshot.actualVoiceJoined
                    ? adapter.hangUp()
                    : snapshot.desiredVoiceJoined
                      ? adapter.leaveVoice()
                      : adapter.joinVoice()
            );
        };
        const handleMicrophoneClick = () => {
            void runIntent('microphone', () => adapter.toggleMicrophone(),
                Boolean(getCurrentAdapterSnapshot().microphonePending));
        };
        const handleCameraClick = () => {
            void runIntent('camera', () => adapter.toggleCamera(),
                Boolean(getCurrentAdapterSnapshot().cameraPending));
        };
        const handleScreenClick = () => {
            const snapshot = getCurrentAdapterSnapshot();
            if (snapshot.screenSharePending) {
                void runIntent('screen', () => adapter.stopScreenShare(), true);
                return;
            }
            if (snapshot.screenShareEnabled) {
                void runIntent('screen', () => adapter.stopScreenShare());
            } else openPopover('screen');
        };
        const handleScreenStart = () => {
            const snapshot = getCurrentAdapterSnapshot();
            if (!snapshot.mediaControlsAvailable || snapshot.screenSharePending) return;
            if (refs.resolutionSelect.reportValidity?.() === false) return;
            // Call capture directly from this click to preserve browser user activation.
            void runIntent('screen', async (isCurrent) => {
                const dialogRevision = popoverRevision;
                setText(screenField('[data-share-dialog-feedback]'), '');
                const options = {
                          frameRate,
                          resolutionPreset,
                          mode: shareMode,
                          codecMode: screenField('[data-screen-share-provider]')?.value === 'native' && codecMode === 'vp8' ? 'auto' : codecMode,
                          startBitrate,
                          provider: screenField('[data-screen-share-provider]')?.value || 'web',
                          nativeSourceKey: (editorMode === 'quality' ? snapshot.screenShareOptions?.nativeSourceKey : screenField('[data-piik-native-source]')?.value) || '',
                          nativeAudioMode: screenField('[data-native-audio-mode]')?.value || 'none',
                          nativeAudioTargetKey: screenField('[data-native-audio-target]')?.value || '',
                          shareAudio: screenField('[data-screen-share-provider]')?.value === 'native' ? (screenField('[data-native-audio-mode]')?.value || 'none') !== 'none' : screenField('[data-screen-share-audio]')?.checked === true,
                          maxBitrate: Number(screenField('[data-screen-share-bitrate]')?.value) || null,
                          routeMode: screenField('[data-screen-share-route-mode]')?.value || 'p2p',
                      };
                const started = await (snapshot.screenShareEnabled ? adapter.updateScreenShare?.(options, editorMode) : adapter.startScreenShare(options));
                if (!isCurrent() || dialogRevision !== popoverRevision || openPopoverType !== 'screen') return started;
                if (started !== false && started !== undefined) closePopovers();
                else if (openPopoverType === 'screen') setText(screenField('[data-share-dialog-feedback]'), getCurrentAdapterSnapshot().screenShareError || '操作未完成或已取消。请检查来源后重试。');
                return started;
            });
        };
        const handleOutputClick = () => {
            const snapshot = getCurrentAdapterSnapshot();
            void runIntent('output-muted', () =>
                adapter.setOutputMuted(!snapshot.outputMuted)
            );
        };
        const handleOutputInput = () => {
            const volume = clamp(refs.outputSlider.value, 0, 2, 1);
            adapter.setOutputVolume(volume);
        };
        const handleMicGainInput = () => {
            const gain = clamp(refs.micGainSlider.value, 0, 200, 100);
            adapter.setMicrophoneGain?.(gain);
        };
        const setCopyState = (state) => {
            const icon = refs.copyButton.querySelector('i');
            const label = refs.copyButton.querySelector('span');
            const states = {
                default: ['复制频道链接', 'fas fa-link', '链接'],
                failure: ['复制失败', 'fas fa-exclamation-triangle', '失败'],
                success: ['已复制', 'fas fa-check', '已复制'],
            };
            const [buttonLabel, iconClass, visibleLabel] =
                states[state] || states.default;
            setButtonLabel(refs.copyButton, buttonLabel);
            refs.copyButton.classList.toggle('is-copied', state === 'success');
            if (icon) {
                icon.className = iconClass;
            }
            setText(label, visibleLabel);
        };
        const scheduleCopyRestore = () => {
            global.clearTimeout(copyRestoreTimer);
            copyRestoreTimer = global.setTimeout(
                () => setCopyState('default'),
                1500
            );
        };
        const handleCopyClick = () => {
            void runIntent('copy', async (isCurrent) => {
                const copied = await adapter.copyRoomLink?.();
                if (!isCurrent()) return copied;
                setCopyState(copied === false ? 'failure' : 'success');
                scheduleCopyRestore();
                return copied;
            });
        };
        const cancelHoverClose = () => {
            global.clearTimeout(hoverCloseTimer);
            hoverCloseTimer = undefined;
        };
        const scheduleHoverClose = (type, event) => {
            if (event.pointerType !== 'mouse' || openPopoverType !== type) return;
            cancelHoverClose();
            hoverCloseTimer = global.setTimeout(() => {
                if (openPopoverType === type) closePopovers();
            }, DEVICE_HOVER_CLOSE_MS);
        };
        const closePopovers = () => {
            cancelHoverClose();
            popoverRevision++;
            closeWatcher?.destroy(); closeWatcher = undefined;
            if (openPopoverType === 'screen') signalDialog('voice-share-dialog-close');
            root.querySelectorAll('[data-device-control]').forEach((control) => {
                control.classList.remove('is-open');
                if (DEVICE_TYPES.includes(control.dataset.deviceControl))
                    control.querySelector('button')?.setAttribute('aria-expanded', 'false');
            });
            popovers.forEach((popover) => {
                if (popover.open && typeof popover.close === 'function') popover.close();
                if (typeof popover.hidePopover === 'function' && popover.matches?.(':popover-open')) popover.hidePopover();
                popover.classList.remove('is-open');
            });
            if (fallbackPopup) {
                fallbackPlaceholder?.replaceWith(fallbackPopup);
                fallbackPopup.classList.remove('media-popover-fallback');
                fallbackBackdrop?.remove();
                fallbackPopup = fallbackPlaceholder = fallbackBackdrop = undefined;
            }
            openPopoverType = undefined;
            previousFocus?.focus?.();
            previousFocus = undefined;
        };
        const positionPopover = (type) => {
            const popover = popovers.find((element) => element.dataset.devicePopover === type);
            if (!popover?.getBoundingClientRect) {
                return;
            }
            if (type === 'screen') return;
            const margin = 8;
            const control = root.querySelector(
                `[data-device-control="${type}"]`
            );
            const anchor = control?.getBoundingClientRect?.();
            if (!anchor) return;
            const headerBottom = global.document.querySelector?.('.workspace-topbar')?.getBoundingClientRect?.().bottom || 0;
            const topLimit = headerBottom + margin;
            const spaceAbove = anchor.top - topLimit - margin;
            const spaceBelow = global.innerHeight - anchor.bottom - margin * 2;
            popover.style.maxHeight = `${Math.max(0, spaceAbove, spaceBelow)}px`;
            const rect = popover.getBoundingClientRect();
            const left = Math.max(
                margin,
                Math.min(anchor.left, global.innerWidth - rect.width - margin)
            );
            const above = anchor.top - rect.height - margin;
            const top =
                above >= topLimit
                    ? above
                    : Math.max(
                          topLimit,
                          Math.min(
                              anchor.bottom + margin,
                              global.innerHeight - rect.height - margin
                          )
                      );
            popover.style.left = `${left}px`;
            popover.style.top = `${top}px`;
            popover.style.right = 'auto';
        };
        const cancelShareDialog = () => {
            if (getCurrentAdapterSnapshot().screenSharePending || pendingActions.has('screen')) {
                setText(screenField('[data-share-dialog-feedback]'), '正在处理共享，请使用“停止共享”取消。');
                return;
            }
            closePopovers();
        };
        const openPopover = (type, { mode = 'source', fromHover = false } = {}) => {
            const opener = fromHover ? undefined : previousFocus || global.document.activeElement;
            closePopovers();
            if (type === 'screen') {
                editorMode = mode;
                const options = getCurrentAdapterSnapshot().screenShareOptions || getLastScreenShareOptions();
                if (options?.provider) {
                    resolutionPreset = normalizeResolutionPreset(options.resolutionPreset);
                    frameRate = normalizeFrameRate(options.frameRate);
                    shareMode = options.mode;
                    codecMode = options.codecMode;
                    startBitrate = options.startBitrate;
                    const values = [['[data-screen-share-provider]', options.provider], ['[data-screen-share-bitrate]', options.maxBitrate ?? 0], ['[data-screen-share-route-mode]', options.routeMode ?? 'p2p'], ['[data-native-audio-mode]', options.nativeAudioMode || (options.shareAudio ? 'source' : 'none')]];
                    values.forEach(([selector, value]) => { const el = screenField(selector); if (el && (selector !== '[data-screen-share-provider]' || global.EliYorkDesktop || value === 'web')) el.value = String(value); });
                    const audio = screenField('[data-screen-share-audio]');
                    if (audio) audio.checked = options.shareAudio === true;
                }
                setText(screenField('[data-share-dialog-feedback]'), '');
                render(getCurrentAdapterSnapshot());
            }
            const control = root.querySelector(
                `[data-device-control="${type}"]`
            );
            const popover = root.querySelector(
                `[data-device-popover="${type}"]`
            );
            if (!control || !popover) {
                return false;
            }
            control.classList.add('is-open');
            popover.classList.add('is-open');
            previousFocus = opener;
            const showNative = type === 'screen' ? popover.showModal : popover.showPopover;
            if (typeof showNative === 'function') showNative.call(popover);
            else {
                // Older embedded browsers need a body-level overlay to escape
                // the draggable window's containing block and stacking context.
                fallbackPopup = popover;
                fallbackPlaceholder = global.document.createComment('media-popup');
                popover.replaceWith(fallbackPlaceholder);
                popover.classList.add('media-popover-fallback');
                if (type === 'screen') {
                    fallbackBackdrop = global.document.createElement('div');
                    fallbackBackdrop.className = 'media-modal-fallback-backdrop';
                    fallbackBackdrop.addEventListener('click', (event) => {
                        event.preventDefault(); event.stopPropagation(); cancelShareDialog();
                    });
                    global.document.body.append(fallbackBackdrop);
                }
                global.document.body.append(popover);
                if (type === 'screen') popover.querySelector('select, button')?.focus();
            }
            if (DEVICE_TYPES.includes(type))
                control.querySelector('button')?.setAttribute('aria-expanded', 'true');
            openPopoverType = type;
            // Modal dialogs already participate in browser close requests.
            // Manual device popovers need an explicit watcher for Android Back.
            if (type !== 'screen' && global.CloseWatcher) {
                closeWatcher = new global.CloseWatcher();
                closeWatcher.addEventListener('close', closePopovers);
            }
            if (type === 'screen') {
                const previous = getCurrentAdapterSnapshot().screenShareOptions || getLastScreenShareOptions();
                signalDialog('voice-share-dialog-open', { mode, nativeSourceKey: previous?.nativeSourceKey, nativeAudioTargetKey: previous?.nativeAudioTargetKey });
            }
            if (DEVICE_TYPES.includes(type)) {
                adapter.refreshDevices?.(type);
            }
            global.requestAnimationFrame?.(() => positionPopover(type));
            return true;
        };
        const handleRootClick = (event) => {
            const deviceOption = event.target.closest?.(
                '[data-device-type][data-device-id]'
            );
            if (!deviceOption || (!root.contains(deviceOption) && !fallbackPopup?.contains(deviceOption))) {
                return;
            }
            const type = deviceOption.dataset.deviceType;
            const deviceId = deviceOption.dataset.deviceId;
            const action =
                type === 'mic'
                    ? adapter.selectMicrophone
                    : type === 'camera'
                      ? adapter.selectCamera
                      : adapter.selectOutput;
            void runIntent(`device-${type}`, () => action(deviceId), true);
        };
        const handleDocumentClick = (event) => {
            const action = event.target.closest?.('[data-share-action]')?.dataset.shareAction;
            if (action) {
                if (action === 'stop') {
                    void runIntent('screen', () => adapter.stopScreenShare(), true);
                    closePopovers();
                } else openPopover('screen', { mode: action });
                return;
            }
            if (!openPopoverType) return;
            // A source pager can replace its own node before the click reaches
            // the document. The event path still includes the original dialog.
            const path = event.composedPath?.();
            const inside = path
                ? path.includes(root) || path.includes(fallbackPopup)
                : root.contains(event.target) || fallbackPopup?.contains(event.target);
            if (!inside) closePopovers();
        };
        const handleDocumentKeydown = (event) => {
            if (event.defaultPrevented || event.isComposing) return;
            if (fallbackPopup && openPopoverType === 'screen' && event.key === 'Tab') {
                const focusable = Array.from(fallbackPopup.querySelectorAll('select, button, input:not([type="hidden"]), [tabindex="0"]')).filter((element) => !element.disabled && !element.closest('[hidden]'));
                const index = focusable.indexOf(global.document.activeElement);
                if (index < 0 || (!event.shiftKey && index === focusable.length - 1) || (event.shiftKey && index === 0)) {
                    event.preventDefault();
                    focusable[event.shiftKey ? focusable.length - 1 : 0]?.focus();
                }
            }
            if (event.key === 'Escape') {
                if (openPopoverType) event.preventDefault();
                if (openPopoverType === 'screen') { event.preventDefault(); cancelShareDialog(); }
                else closePopovers();
            }
        };
        const handleResize = () => {
            if (openPopoverType) {
                positionPopover(openPopoverType);
            }
        };
        const handleResolutionChange = () => {
            resolutionPreset = normalizeResolutionPreset(
                refs.resolutionSelect.value
            );
            render(lastSnapshot);
        };
        const handleFrameRateChange = () => {
            frameRate = normalizeFrameRate(refs.frameRateSelect.value);
            render(lastSnapshot);
        };

        const init = () => {
            if (destroyed) {
                throw new Error(
                    'Destroyed Media Dock runtime cannot be re-initialized.'
                );
            }
            if (initialized) {
                return false;
            }
            if (root.dataset.mediaDockInitialized === 'true') {
                throw new Error('Media Dock root already has an owner.');
            }

            refs = resolveRefs();
            popovers = Array.from(root.querySelectorAll('[data-device-popover]'));
            const bitrate = screenField('[data-screen-share-bitrate]');
            const savedRate = String(initialScreenShareOptions.maxBitrate ?? 0);
            if (bitrate && Array.from(bitrate.options || []).some(option => option.value === savedRate)) bitrate.value = savedRate;
            const shareProvider = screenField('[data-screen-share-provider]');
            if (shareProvider && global.EliYorkDesktop) shareProvider.value = 'native';
            initialized = true;
            root.dataset.mediaDockInitialized = 'true';
            refs.resolutionSelect.value = resolutionPreset;
            refs.frameRateSelect.value = String(frameRate);

            listen(refs.localUserName, 'change', (event) => {
                const input = event.currentTarget;
                const previous = lastSnapshot.displayName || 'Guest';
                const name = input.value.trim();
                input.value = (name && name !== previous && adapter.setDisplayName?.(name)) || previous;
            });
            listen(refs.localUserName, 'keydown', (event) => {
                if (event.isComposing || event.keyCode === 229 || !['Enter', 'Escape'].includes(event.key)) return;
                event.preventDefault();
                if (event.key === 'Escape') {
                    event.stopPropagation();
                    refs.localUserName.value = lastSnapshot.displayName || 'Guest';
                }
                refs.localUserName.blur();
            });
            listen(refs.sessionButton, 'click', handleSessionClick);
            listen(refs.micButton, 'click', handleMicrophoneClick);
            listen(refs.cameraButton, 'click', handleCameraClick);
            listen(refs.screenButton, 'click', handleScreenClick);
            listen(refs.screenStartButton, 'click', handleScreenStart);
            root.querySelectorAll('[data-screen-share-cancel]').forEach(button => listen(button, 'click', cancelShareDialog));
            for (const selector of ['[data-screen-share-provider]', '[data-piik-native-source]', '[data-screen-share-audio]', '[data-screen-share-bitrate]', '[data-native-audio-mode]', '[data-native-audio-target]']) listen(screenField(selector), 'change', () => render(getCurrentAdapterSnapshot()));
            listen(refs.outputButton, 'click', handleOutputClick);
            listen(refs.statusMessages, 'click', (event) => {
                if (event.target.closest?.('[data-audio-recovery]')) {
                    adapter.recoverAudio?.();
                }
            });
            listen(refs.outputSlider, 'input', handleOutputInput);
            listen(refs.micGainSlider, 'input', handleMicGainInput);
            listen(refs.noiseModeSelect, 'change', (event) => {
                // The controller handles rapid selections across mode and mic.
                void adapter.selectNoiseMode?.(event.target.value);
            });
            listen(refs.speechGateToggle, 'change', (event) => {
                void adapter.setRnnoiseSpeechGate?.(event.target.checked);
                render(adapter.getSnapshot());
            });
            listen(refs.copyButton, 'click', handleCopyClick);
            listen(refs.resolutionSelect, 'change', handleResolutionChange);
            listen(refs.frameRateSelect, 'change', handleFrameRateChange);
            listen(root.querySelector('[data-screen-share-mode]'), 'change', (event) => {
                shareMode = event.target.value === 'detail' ? 'detail' : 'game';
                frameRate = shareMode === 'game' ? 60 : 30;
                render(lastSnapshot);
            });
            listen(root.querySelector('[data-screen-share-codec]'), 'change', (event) => {
                codecMode = ['av1', 'h264', 'vp8'].includes(event.target.value) ? event.target.value : 'auto';
                render(lastSnapshot);
            });
            listen(root.querySelector('[data-screen-share-start-bitrate]'), 'change', (event) => {
                startBitrate = ['1500', '5500'].includes(event.target.value) ? event.target.value : 'browser';
                render(lastSnapshot);
            });
            listen(root, 'click', handleRootClick);
            root.querySelectorAll('[data-device-control]').forEach((control) => {
                const type = control.dataset.deviceControl;
                if (!DEVICE_TYPES.includes(type)) return;
                const popover = popovers.find(panel => panel.dataset.devicePopover === type);
                const openSettings = (event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    if (openPopoverType === 'screen') return;
                    cancelHoverClose();
                    if (openPopoverType !== type) openPopover(type);
                    if (event.type === 'keydown') {
                        previousFocus = control.querySelector('button');
                        popover?.querySelector('button:enabled, input:enabled, select:enabled, summary')?.focus();
                    }
                };
                listen(control, 'pointerenter', (event) => {
                    if (event.pointerType !== 'mouse' || openPopoverType === 'screen') return;
                    cancelHoverClose();
                    if (openPopoverType !== type) openPopover(type, { fromHover: true });
                });
                listen(control, 'pointerleave', (event) => scheduleHoverClose(type, event));
                listen(control, 'contextmenu', openSettings);
                listen(control, 'keydown', (event) => {
                    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) openSettings(event);
                });
                let press;
                let consumeClick = false;
                const clearPress = () => {
                    global.clearTimeout(press?.timer);
                    press = undefined;
                };
                listen(control, 'pointerdown', (event) => {
                    consumeClick = false;
                    if (event.pointerType !== 'touch' || !event.isPrimary) return;
                    clearPress();
                    const { pointerId, clientX, clientY } = event;
                    press = { pointerId, clientX, clientY, timer: global.setTimeout(() => {
                        if (openPopoverType === 'screen') return;
                        consumeClick = true;
                        if (openPopoverType !== type) openPopover(type);
                    }, DEVICE_LONG_PRESS_MS) };
                });
                listen(control, 'pointermove', (event) => {
                    if (press?.pointerId === event.pointerId &&
                        Math.hypot(event.clientX - press.clientX, event.clientY - press.clientY) > 10) clearPress();
                });
                for (const eventType of ['pointercancel', 'pointerup', 'lostpointercapture']) {
                    listen(control, eventType, (event) => { if (press?.pointerId === event.pointerId) clearPress(); });
                }
                listen(control, 'click', (event) => {
                    if (!consumeClick || event.detail === 0) return;
                    consumeClick = false;
                    event.preventDefault();
                    event.stopPropagation();
                }, true);
                listenerCleanups.push(clearPress);
            });
            root.querySelectorAll('[data-device-popover]').forEach(
                (popover) => {
                    listen(popover, 'click', (event) => {
                        if (!root.contains(popover)) handleRootClick(event);
                    });
                    if (popover.dataset.devicePopover === 'screen') {
                        listen(popover, 'cancel', (event) => { event.preventDefault(); cancelShareDialog(); });
                        listen(popover, 'click', (event) => {
                            if (event.target !== popover) return;
                            const rect = popover.getBoundingClientRect?.();
                            if (rect && (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom)) {
                                event.preventDefault(); event.stopPropagation(); cancelShareDialog();
                            }
                        });
                        return;
                    }
                    const type = popover.dataset.devicePopover;
                    listen(popover, 'pointerenter', (event) => {
                        if (event.pointerType === 'mouse' && openPopoverType === type) cancelHoverClose();
                    });
                    listen(popover, 'pointerleave', (event) => scheduleHoverClose(type, event));
                }
            );
            listen(global.document, 'click', handleDocumentClick);
            listen(global.document, 'keydown', handleDocumentKeydown);
            listen(global, 'resize', handleResize);
            listen(global, 'scroll', handleResize, true);

            try {
                unsubscribe = adapter.subscribe(render);
                if (typeof unsubscribe !== 'function') {
                    throw new TypeError(
                        'Media Dock adapter subscription must return an unsubscribe function.'
                    );
                }
                return true;
            } catch (error) {
                listenerCleanups.splice(0).forEach((cleanup) => cleanup());
                initialized = false;
                delete root.dataset.mediaDockInitialized;
                refs = undefined;
                throw error;
            }
        };
        const destroy = () => {
            if (destroyed) {
                return false;
            }
            destroyed = true;
            pendingActions.clear();
            closePopovers();
            listenerCleanups.splice(0).forEach((cleanup) => cleanup());
            unsubscribe?.();
            unsubscribe = undefined;
            global.clearTimeout(copyRestoreTimer);
            delete root.dataset.mediaDockInitialized;
            return true;
        };

        return {
            destroy,
            getRootElement: () => root,
            getSnapshot,
            init,
            render,
        };
    };

    global.VoiceMediaDockRuntime = {
        DEFAULT_SCREEN_SHARE_OPTIONS,
        FRAME_RATES,
        RESOLUTION_PRESETS,
        createMediaDockRuntime,
        formatDuration,
        normalizeFrameRate,
        normalizeResolutionPreset,
    };
})(window);
