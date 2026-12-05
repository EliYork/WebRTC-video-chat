const {
    app,
    BrowserWindow,
    session,
    desktopCapturer,
    ipcMain,
    screen,
    Menu,
    webContents,
    clipboard,
    Tray,
    nativeImage,
} = require('electron');
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { isAbsolute, join } = require('node:path');
const { mkdirSync, writeFileSync, readFileSync } = require('node:fs');
const { createRefresh, isRefreshKey } = require('./refresh.cjs');
const { createAbout } = require('./about.cjs');
const { createRoomPanel } = require('./room-panel.cjs');
const { createPanels } = require('./panels.cjs');
const { createWindowPreferences, visibleBounds } = require('./window-preferences.cjs');
const { createWindowLifecycle, bindWindowControls } = require('./window-lifecycle.cjs');
const { createWindowStartup } = require('./window-startup.cjs');
const { openRoom } = require('./startup-recovery.cjs');
const { createNativeRuntime } = require('./native-runtime.cjs');
const { createFileLog } = require(app.isPackaged
    ? join(process.resourcesPath, 'file-log.cjs')
    : '../../src/utils/RotatingFileLog.cjs');
const smoke = process.argv.includes('--smoke-test');
const realSmokeClipboard = smoke && process.argv.includes('--smoke-real-clipboard');
const loopbackOrigin = (value) => {
    const url = new URL(value);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password || url.pathname !== '/' || url.search || url.hash)
        throw Error('Test windows require a plain loopback HTTP origin');
    return url.origin;
};
// Explicit development preview only; installed clients keep the fixed origin.
const previewArg = !app.isPackaged && process.argv.find(arg => arg.startsWith('--preview-origin='));
const preview = previewArg && loopbackOrigin(previewArg.slice('--preview-origin='.length));
const origin = smoke
    ? loopbackOrigin(process.env.ELIYORK_TEST_ORIGIN)
    : preview || 'https://voice.eliyork.com';
if (preview) app.setPath('userData', process.env.ELIYORK_PREVIEW_USER_DATA || join(app.getPath('appData'), 'EliYork Voice UI Preview'));
if (!preview && !smoke) {
    // Preserve preferences, update state and native settings across the rename.
    const profile = join(app.getPath('appData'), 'EliYork Voice');
    mkdirSync(profile, { recursive: true });
    app.setPath('userData', profile);
}
if (smoke) {
    const profile = process.env.ELIYORK_TEST_USER_DATA;
    if (!profile || !isAbsolute(profile)) throw Error('Smoke test requires a fresh absolute user data directory');
    mkdirSync(profile, { mode: 0o700 });
    app.setPath('userData', profile);
    app.commandLine.appendSwitch('mute-audio');
    app.commandLine.appendSwitch('use-fake-device-for-media-stream');
    app.disableHardwareAcceleration();
}
let smokeClipboardText = '';
const readSmokeClipboard = () => realSmokeClipboard ? clipboard.readText() : smokeClipboardText;
app.setName('晓语音');
app.setAppUserModelId('com.eliyork.voice');
// Keep the version readable by existing diagnostics after the display-name change.
app.userAgentFallback += ` eliyork-voice-desktop/${app.getVersion()}`;
let mainWindow,
    native,
    picker,
    openingPicker = false,
    quitting = false,
    nativeReady,
    nativePort;
let updates, panels, pendingNotice, windowLifecycle, windowStartup;
let shutdown, quitScheduled = false, readyToQuit = false;
let nativeNeedsRecovery = false;
function nativeChanged({ state, port }) {
    nativePort = port;
    if (quitting) return;
    if (state === 'failed') nativeNeedsRecovery = true;
    if (!nativeNeedsRecovery) return;
    const notice = state === 'ready'
        ? { title: '共享组件已恢复', detail: '语音和聊天保持原状。需要共享时，请重新选择画面并开始共享。' }
        : state === 'starting'
          ? { title: '正在恢复共享组件', detail: '请稍候，语音和聊天仍可继续使用。' }
          : { title: '原生共享组件不可用', detail: '语音和聊天仍可用。可以单独恢复组件，然后重新选择共享画面。', recover: true };
    pendingNotice = state === 'ready' ? null : notice;
    if (state === 'ready') nativeNeedsRecovery = false;
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('voice:notice', notice);
}
const trusted = (value) => {
    try {
        return new URL(value).origin === origin;
    } catch {
        return false;
    }
};
const owned = (contents, value) =>
    contents === mainWindow?.webContents && trusted(value);
const nativeDiscoveryProof = randomBytes(32).toString('hex');
const includeNativeDiscoveryProof = (details, callback) => {
    const headers = details.requestHeaders;
    if (nativePort && details.method === 'GET' && details.frame &&
        details.frame === mainWindow?.webContents.mainFrame && owned(details.webContents, details.frame.url)) {
        const url = new URL(details.url);
        if (url.origin === `http://127.0.0.1:${nativePort}` &&
            ['/health', '/connect-discovery'].includes(url.pathname)) {
            headers['X-EliYork-Native-Discovery'] = nativeDiscoveryProof;
        }
    }
    callback({ requestHeaders: headers });
};
const desktopLog = createFileLog({ filePath: () => join(app.getPath('userData'), 'desktop.log') });
function log(text) { desktopLog.write(`${new Date().toISOString()} ${text}`); }
function launchNative() {
    const directory = join(app.getPath('userData'), 'native');
    mkdirSync(directory, { recursive: true });
    const runtime = app.isPackaged
        ? join(process.resourcesPath, 'native')
        : join(__dirname, '../../integrations/piik/.build');
    const args = [
        '--site',
        origin,
        '--config',
        join(directory, 'app.json'),
        '--debug',
        '--log-dir',
        join(directory, 'logs'),
    ];
    if (smoke && process.env.ELIYORK_TEST_CAPTURE)
        args.push('--capture-process', process.env.ELIYORK_TEST_CAPTURE);
    native = spawn(smoke && process.env.ELIYORK_TEST_NATIVE || join(runtime, 'piik-app.exe'), args, {
        cwd: runtime,
        windowsHide: true,
        stdio: 'pipe',
        env: { ...process.env, PIIK_CLIENT_GATE_NO_BROWSER: 'true', PIIK_SHARE_AUDIO_HOST_PID: String(process.pid),
            ELIYORK_NATIVE_DISCOVERY_PROOF: nativeDiscoveryProof },
    });
    return native;
}
function startNative() {
    nativeReady = nativeRuntime.start();
    void nativeReady.catch(error => log(`native-unavailable ${error.message}`));
    return nativeReady;
}
async function stopNativeChild(child) {
    if (!child || !Number.isInteger(child.pid) || child.exitCode !== null || child.signalCode !== null)
        return;
    await new Promise((done, reject) => {
        let forced;
        const finish = error => {
            clearTimeout(timer); clearTimeout(forced);
            child.removeListener('exit', exited);
            if (error) reject(error); else done();
        };
        const exited = () => finish();
        const timer = setTimeout(() => {
            forced = setTimeout(() => finish(Error('原生组件未能退出，请重试恢复。')), 5000);
            const kill = spawn(
                'taskkill.exe',
                ['/PID', String(child.pid), '/T', '/F'],
                { windowsHide: true, stdio: 'ignore' }
            );
            kill.once('exit', code => {
                if (child.exitCode !== null || child.signalCode !== null) finish();
                else if (code !== 0) finish(Error('原生组件清理失败，请重试恢复。'));
            });
            kill.once('error', () => finish(Error('原生组件清理失败，请重试恢复。')));
        }, 8000);
        child.once('exit', exited);
        try { child.stdin.end('\n'); } catch { /* Forced tree cleanup still owns the child. */ }
    });
}
const nativeRuntime = createNativeRuntime({ launch: launchNative, stopChild: stopNativeChild, changed: nativeChanged, log });
const stopNative = () => nativeRuntime.stop();
async function recoverNative() {
    if (quitting) return { ok: false };
    try { await startNative(); return { ok: !quitting }; }
    catch { return { ok: false }; } // The state notification supplies a retry action.
}
function beginShutdown() {
    if (shutdown) return shutdown;
    quitting = true;
    shutdown = Promise.resolve().then(async () => {
        try {
            updates?.stop();
            windowStartup?.dispose();
            windowLifecycle?.dispose();
            picker?.close();
            panels?.close();
        } finally {
            await stopNative();
            if (!process.exitCode) updates?.installOnExit();
        }
    }).catch(error => log(`shutdown-failed ${error.message}`));
    return shutdown;
}
async function chooseSource(request, callback) {
    const owner = mainWindow;
    const current = () => !quitting && owner === mainWindow && !owner?.isDestroyed() &&
        request.frame && request.frame === owner?.webContents.mainFrame &&
        owned(webContents.fromFrame(request.frame), request.frame.url);
    if (!current() || picker || openingPicker) return callback({});
    if (smoke) return callback({ video: request.frame });
    openingPicker = true;
    let sources;
    try {
        sources = await desktopCapturer.getSources({
            types: ['screen', 'window'],
            thumbnailSize: { width: 320, height: 180 },
        });
    } catch (error) {
        log(`picker-sources-failed ${error.message}`);
        return callback({});
    } finally {
        openingPicker = false;
    }
    if (!current()) return callback({});
    const window = createRoomPanel(mainWindow, 'picker-preload.cjs', smoke);
    picker = window;
    let answered = false;
    const selected = (event, selection) => {
        if (
            event.sender !== window.webContents ||
            event.senderFrame !== window.webContents.mainFrame
        )
            return;
        if (!current()) { window.close(); return; }
        const source = sources.find((s) => s.id === selection?.id);
        if (!source || answered) return;
        answered = true;
        callback({
            video: source,
            ...(request.audioRequested && selection.audio === true
                ? { audio: 'loopback' }
                : {}),
        });
        window.close();
    };
    const cancel = event => { if (event.sender === window.webContents) window.close(); };
    ipcMain.on('pick-cancel', cancel);
    ipcMain.on('pick-source', selected);
    window.on('closed', () => {
        ipcMain.off('pick-cancel', cancel);
        ipcMain.off('pick-source', selected);
        picker = null;
        if (!answered) callback({});
    });
    try {
        await window.loadFile(join(__dirname, 'picker.html'));
        if (window.isDestroyed()) return;
        if (!current()) { window.close(); return; }
        window.webContents.send('sources', {
            sources: sources.map((s) => ({
                id: s.id,
                name: s.name,
                thumbnail: s.thumbnail.toDataURL(),
            })),
            audioRequested: request.audioRequested,
        });
        window.show();
    } catch (error) {
        log(`picker-load-failed ${error.message}`);
        if (!window.isDestroyed()) window.destroy();
    }
}
if (!app.requestSingleInstanceLock()) app.quit();
else {
    app.on('second-instance', () => {
        windowLifecycle?.restore();
    });
    app.whenReady()
        .then(async () => {
            mkdirSync(app.getPath('userData'), { recursive: true });
            const windowPreferences = createWindowPreferences(join(app.getPath('userData'), 'window-preferences.json'), log);
            panels = createPanels({ BrowserWindow, ipcMain, screen, window: () => mainWindow, hidden: smoke, log,
                preferences: windowPreferences, trayAvailable: () => windowLifecycle?.trayAvailable() || false });
            startNative();
            ipcMain.handle('voice:media-network', event => {
                if (!owned(event.sender, event.senderFrame?.url) || event.senderFrame !== mainWindow.webContents.mainFrame) return null;
                return require('./media-network.cjs').getMediaNetwork();
            });
            ipcMain.handle('voice:native-share-ready', async (event) => {
                if (!owned(event.sender, event.senderFrame?.url) ||
                    event.senderFrame !== mainWindow.webContents.mainFrame)
                    throw Error('Native share readiness denied');
                try {
                    await nativeReady;
                    if (nativeRuntime.snapshot().state !== 'ready') throw Error('native-not-ready');
                } catch {
                    throw Error('共享组件未就绪。请在客户端中恢复共享组件后重试。');
                }
            });
            ipcMain.handle('voice:clipboard-write', async (event, text) => {
                if (
                    !owned(event.sender, event.senderFrame?.url) ||
                    event.senderFrame !== mainWindow.webContents.mainFrame ||
                    typeof text !== 'string' ||
                    Buffer.byteLength(text, 'utf8') > 8 * 1024 * 1024
                )
                    throw Error('Clipboard write denied');
                if (smoke && !realSmokeClipboard) smokeClipboardText = text;
                else await clipboard.writeText(text);
            });
            const permissions = new Set([
                'fullscreen',
                'speaker-selection',
                'local-network',
                'loopback-network',
                'local-network-access',
                'display-capture',
                'clipboard-sanitized-write',
            ]);
            // Only the client's own room frame may use the microphone or camera.
            // The web controls still decide when to request and release a device.
            session.defaultSession.setPermissionCheckHandler(
                (contents, permission, requestingOrigin, details) =>
                    owned(contents, requestingOrigin) &&
                    (permissions.has(permission) ||
                        (permission === 'media' && details?.isMainFrame === true))
            );
            session.defaultSession.setPermissionRequestHandler(
                (contents, permission, callback, details) => {
                    const trustedRequest = owned(contents, details.requestingUrl || contents?.getURL()) &&
                        details.isMainFrame !== false;
                    callback(trustedRequest && (permissions.has(permission) ||
                        (permission === 'media' && details.isMainFrame === true)));
                }
            );
            session.defaultSession.webRequest.onBeforeSendHeaders(
                { urls: ['http://127.0.0.1/*'] }, includeNativeDiscoveryProof,
            );
            session.defaultSession.setDisplayMediaRequestHandler(
                (request, callback) => {
                    void chooseSource(request, callback).catch((error) => {
                        log(`picker-error ${error.message}`);
                        callback({});
                    });
                }
            );
            const geometry = windowPreferences.getGeometry();
            const bounds = visibleBounds(geometry, screen);
            mainWindow = new BrowserWindow({
                icon: join(__dirname, 'assets/app.png'),
                title: app.getName(),
                titleBarStyle: 'hidden',
                titleBarOverlay: false,
                autoHideMenuBar: true,
                ...bounds,
                minWidth: Math.min(800, bounds.width),
                minHeight: Math.min(600, bounds.height),
                show: false,
                backgroundColor: '#fbf7f9',
                webPreferences: {
                    // Tray mode must keep channel/media timers running.
                    backgroundThrottling: false,
                    preload: join(__dirname, 'preload.cjs'),
                    sandbox: true,
                    contextIsolation: true,
                    nodeIntegration: false,
                },
            });
            mainWindow.webContents.setAudioMuted(smoke);
            if (geometry?.maximized === true) mainWindow.maximize();
            const remember = () => windowPreferences.rememberWindow(mainWindow);
            for (const event of ['moved', 'resized', 'maximize', 'unmaximize', 'close']) mainWindow.on(event, remember);
            const recoverPosition = () => {
                if (mainWindow.isDestroyed() || mainWindow.isFullScreen() || mainWindow.isMaximized() || mainWindow.isMinimized()) return;
                const current = mainWindow.getNormalBounds();
                const next = visibleBounds(current, screen);
                const area = screen.getDisplayMatching(current).workArea;
                mainWindow.setMinimumSize(Math.min(800, area.width), Math.min(600, area.height));
                if (Object.keys(next).some(key => current[key] !== next[key])) mainWindow.setBounds(next);
            };
            screen.on('display-removed', recoverPosition);
            screen.on('display-metrics-changed', recoverPosition);
            mainWindow.on('restore', recoverPosition);
            mainWindow.once('closed', () => {
                screen.off('display-removed', recoverPosition);
                screen.off('display-metrics-changed', recoverPosition);
            });
            const makeStartup = () => {
                windowStartup?.dispose();
                windowStartup = createWindowStartup({
                    window: mainWindow, hidden: smoke, trusted,
                    css: readFileSync(join(__dirname, 'titlebar.css'), 'utf8'), log,
                });
                return windowStartup;
            };
            const refreshPage = createRefresh({
                window: () => mainWindow,
                blocked: () => quitting || Boolean(picker),
                confirm: async () => (await panels.confirm({
                    title: '刷新频道页面？',
                    detail: '刷新会断开当前语音并结束共享。页面加载后需要重新加入语音或开始共享。',
                    accept: '刷新页面', cancel: '留在频道',
                })).response === 0,
            });
            const showAbout = createAbout({ app, panels, window: () => mainWindow,
                updates: () => updates, origin, cancelled: () => quitting });
            windowLifecycle = createWindowLifecycle({
                window: mainWindow, Tray, Menu,
                icon: nativeImage.createFromPath(join(__dirname, 'assets/tray.png')),
                preferences: windowPreferences, panels, showSettings: showAbout,
                quit: () => app.quit(), isQuitting: () => quitting,
                beforeHide: () => picker?.close(), log, enableTray: !smoke,
                canRestore: () => windowStartup?.isReady() || false,
            });
            mainWindow.on('session-end', () => { void beginShutdown(); });
            const allowedFrame = (event) =>
                owned(event.sender, event.senderFrame?.url) &&
                event.senderFrame === mainWindow.webContents.mainFrame;
            bindWindowControls({ ipcMain, window: mainWindow, allow: allowedFrame });
            ipcMain.handle('voice:refresh', (event) => {
                if (!allowedFrame(event)) throw Error('Refresh denied');
                return refreshPage();
            });
            ipcMain.handle('voice:menu', (event) => {
                if (!allowedFrame(event)) throw Error('Menu denied');
                Menu.getApplicationMenu()?.items[0]?.submenu?.popup({ window: mainWindow });
            });
            ipcMain.handle('voice:native-recover', (event) => {
                if (!allowedFrame(event)) throw Error('Native recovery denied');
                return recoverNative();
            });
            ipcMain.handle('voice:update-toolbar-action', (event, action) => {
                if (!allowedFrame(event) || action !== 'about')
                    throw Error('Update action denied');
                void showAbout().catch(error => log(`about-error ${error.message}`));
            });
            ipcMain.handle('voice:release-notice', (event, version) => {
                if (!allowedFrame(event)) throw Error('Update notice denied');
                updates?.notice(version);
            });
            const sendUpdateState = ({ status, version, busy, progress, error }) => {
                if (!mainWindow.isDestroyed() && trusted(mainWindow.webContents.getURL()))
                    mainWindow.webContents.send('voice:update-state', {
                        status, version, busy, percent: progress?.percent, error,
                    });
            };
            if (preview && process.argv.includes('--preview-about')) {
                mainWindow.webContents.once('did-finish-load', () => {
                    void showAbout().catch(error => log(`about-error ${error.message}`));
                });
            }
            mainWindow.webContents.on('did-finish-load', () => {
                if (!trusted(mainWindow.webContents.getURL())) return;
                if (pendingNotice) mainWindow.webContents.send('voice:notice', pendingNotice);
                if (updates) sendUpdateState(updates.snapshot());
            });
            mainWindow.webContents.on('before-input-event', (event, input) => {
                if (isRefreshKey(input)) {
                    event.preventDefault();
                    void refreshPage().catch((error) => log(`refresh-error ${error.message}`));
                } else if (input.type === 'keyDown' && input.key === 'F12') {
                    event.preventDefault();
                    mainWindow.webContents.toggleDevTools();
                }
            });
            mainWindow.webContents.on('page-title-updated', (event) => {
                event.preventDefault();
                mainWindow.setTitle(app.getName());
            });
            mainWindow.webContents.setWindowOpenHandler(() => ({
                action: 'deny',
            }));
            mainWindow.webContents.on('will-navigate', (event, url) => {
                if (!trusted(url)) event.preventDefault();
            });
            mainWindow.webContents.on('will-redirect', (event, url) => {
                if (!trusted(url)) event.preventDefault();
            });
            const buildMenu = () => {
                const sendCallCommand = (channel) => {
                    if (!mainWindow.isDestroyed() && trusted(mainWindow.webContents.getURL()))
                        mainWindow.webContents.send(channel);
                };
                Menu.setApplicationMenu(
                    Menu.buildFromTemplate([
                        {
                            label: '应用',
                            submenu: [
                                {
                                    label: '关于与更新…',
                                    click: () => void showAbout().catch(error => log(`about-error ${error.message}`)),
                                },
                                {
                                    label: '复制诊断',
                                    click: () => sendCallCommand('voice:copy-call-diagnostics'),
                                },
                                {
                                    label: '查看通话日志…',
                                    click: () => sendCallCommand('voice:show-call-logs'),
                                },
                                {
                                    label: '诊断工具',
                                    accelerator: 'F12',
                                    click: () =>
                                        mainWindow.webContents.toggleDevTools(),
                                },
                                { type: 'separator' },
                                { role: 'quit', label: '退出' },
                            ],
                        },
                    ])
                );
                // The title bar's Settings button opens the application menu.
                mainWindow.removeMenu();
            };
            if (!smoke && app.isPackaged) {
                updates = require('./updater.cjs').createUpdates({
                    updater: require('electron-updater').autoUpdater,
                    app,
                    window: () => mainWindow,
                    log,
                    preferences: windowPreferences,
                    prepareInstall: () => nativeRuntime.suspendForInstall(),
                    recoverInstall: async () => {
                        if (quitting) return false;
                        nativeReady = nativeRuntime.resumeAfterInstallFailure();
                        await nativeReady;
                        return !quitting;
                    },
                });
                updates.subscribe(sendUpdateState);
            }
            buildMenu();
            const opened = await openRoom({
                url: `${origin}/room/lobby`, createStartup: makeStartup,
                confirm: options => smoke ? Promise.resolve({ response: 1 }) : panels.confirm(options),
                cancelled: () => quitting || mainWindow.isDestroyed(), log,
            });
            if (!opened) { app.quit(); return; }
            if (smoke) {
                try {
                    await Promise.race([
                        nativeReady,
                        new Promise((_, reject) =>
                            setTimeout(
                                () => reject(Error('native startup timed out')),
                                30000
                            )
                        ),
                    ]);
                    await mainWindow.webContents.executeJavaScript(
                        `new Promise((resolve,reject)=>{const end=Date.now()+15000;const wait=()=>{if(document.documentElement.dataset.roomBoot==='ready')resolve();else if(Date.now()>end)reject(Error('room boot timeout'));else setTimeout(wait,100)};wait()})`
                    );
                    const media =
                        await mainWindow.webContents.executeJavaScript(
                            `(async () => {
                                const devices = await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
                                const microphone = devices.getAudioTracks().length;
                                const camera = devices.getVideoTracks().length;
                                devices.getTracks().forEach(track => track.stop());
                                const frame = document.createElement('iframe');
                                frame.allow = 'microphone; camera';
                                frame.hidden = true;
                                document.body.append(frame);
                                const embedded = await frame.contentWindow.navigator.mediaDevices
                                    .getUserMedia({ audio: true, video: true }).then(stream => {
                                        stream.getTracks().forEach(track => track.stop());
                                        return false;
                                    }, error => error.name === 'NotAllowedError');
                                frame.remove();
                                const screen = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
                                const display = screen.getVideoTracks().length;
                                screen.getTracks().forEach(track => track.stop());
                                return { microphone, camera, embedded, display };
                            })()`,
                            true
                        );
                    const result =
                        await mainWindow.webContents.executeJavaScript(
                            `({url:location.origin,secure:isSecureContext,media:!!navigator.mediaDevices,displayCapture:typeof navigator.mediaDevices?.getDisplayMedia,nodeExposed:typeof require!=='undefined',roomReady:document.documentElement.dataset.roomBoot==='ready'})`
                        );
                    result.updaterLoaded =
                        typeof require('electron-updater').NsisUpdater ===
                        'function';
                    result.qualityLabelFits = await mainWindow.webContents
                        .executeJavaScript(`(() => {
                        const tile = document.createElement('div');
                        tile.className = 'video-tile is-screen-share';
                        tile.style.width = '220px';
                        tile.innerHTML = '<div class="tile-header"><div class="window-title-region">测试共享</div><div class="tile-header-controls"><div class="tile-header-actions"><button class="fullscreen-btn">⛶</button></div></div></div>';
                        document.body.append(tile);
                        const badge = VoiceMediaQualityView.render(tile, '4K · 60fps', '播放');
                        const fits = badge.scrollWidth <= badge.clientWidth && badge.textContent.includes('60fps');
                        tile.remove(); return fits;
                    })()`);
                    result.nativePicker = await mainWindow.webContents.executeJavaScript(`(async () => {
                        await window.EliYorkDesktop.waitForNativeShare();
                        const wait = async (condition) => {
                            for (let i = 0; i < 160; i++) {
                                if (condition()) return;
                                await new Promise(resolve => setTimeout(resolve, 100));
                            }
                            throw Error('Native share picker did not load');
                        };
                        document.querySelector('#stageJoinVoice').click();
                        await wait(() => document.querySelector('#destroyPeer').dataset.sessionAction === 'hangup');
                        document.querySelector('#shareScreen').click();
                        const dialog = document.querySelector('[data-device-popover="screen"]');
                        await wait(() => dialog.querySelector('.share-source-card'));
                        const provider = dialog.querySelector('[data-screen-share-provider]');
                        const audio = dialog.querySelector('[data-native-audio-mode]');
                        const headerBottom = document.querySelector('.workspace-topbar').getBoundingClientRect().bottom;
                        const picker = {
                            provider: provider.value, providerHidden: provider.type === 'hidden',
                            backdropBelowTitlebar: headerBottom > 0 &&
                                Math.abs(parseFloat(getComputedStyle(dialog, '::backdrop').top) - headerBottom) < 1 &&
                                dialog.getBoundingClientRect().top >= headerBottom,
                            audio: audio.value, label: audio.selectedOptions[0].textContent,
                            cards: dialog.querySelectorAll('.share-source-card').length,
                            approvalVisible: /授权/.test(dialog.innerText),
                        };
                        dialog.querySelector('[data-screen-share-cancel]').click();
                        document.querySelector('#destroyPeer').click();
                        await wait(() => document.querySelector('#destroyPeer').dataset.sessionAction === 'join');
                        return picker;
                    })()`);
                    result.nativeHealth =
                        await mainWindow.webContents.executeJavaScript(
                            `fetch('http://127.0.0.1:${nativePort}/health').then(r=>r.status)`
                        );
                    const healthWithoutProof = await fetch(`http://127.0.0.1:${nativePort}/health`, {
                        signal: AbortSignal.timeout(3000),
                    });
                    result.nativeDiscoveryWithoutProof = healthWithoutProof.status;
                    await healthWithoutProof.body?.cancel();
                    const chromeGeometry = () => mainWindow.webContents.executeJavaScript(`(() => {
                        const r = document.querySelector('.desktop-refresh').getBoundingClientRect();
                        const h = document.querySelector('.workspace-topbar').getBoundingClientRect();
                        const controls = document.querySelector('.desktop-window-controls');
                        const area = controls.getBoundingClientRect();
                        return { overlay: Boolean(navigator.windowControlsOverlay?.visible), width: innerWidth,
                            controls: {left: area.left, right: area.right, count: controls.querySelectorAll('button').length},
                            refresh: {x:r.x,y:r.y,width:r.width,height:r.height,right:r.right},
                            header: {x:h.x,y:h.y,width:h.width,height:h.height},
                            drag: getComputedStyle(document.querySelector('.workspace-topbar')).webkitAppRegion,
                            noDrag: getComputedStyle(document.querySelector('.desktop-refresh')).webkitAppRegion,
                            titleCount: [...document.querySelectorAll('.workspace-brand strong, .server-navigation strong')].filter(n=>n.getBoundingClientRect().width>0).map(n=>n.textContent) };
                    })()`);
                    result.chromeCases = [];
                    for (const size of [[1440,940,1], [800,600,1], [1920,1080,1.25], [2560,1440,1.5], [3840,2160,2]]) {
                        mainWindow.setSize(size[0], size[1]);
                        mainWindow.webContents.setZoomFactor(size[2]);
                        // eslint-disable-next-line no-await-in-loop -- Wait for this hidden window's geometry.
                        await new Promise(done => setTimeout(done, 150));
                        // eslint-disable-next-line no-await-in-loop -- Measure each size/zoom.
                        const geometry = await chromeGeometry();
                        if (geometry.overlay || geometry.header.x !== 0 || geometry.header.y !== 0 ||
                            geometry.controls.count !== 3 || Math.abs(geometry.controls.right - geometry.width) > 2 ||
                            Math.abs(geometry.refresh.right - geometry.controls.left) > 2 ||
                            geometry.drag !== 'drag' || geometry.noDrag !== 'no-drag' ||
                            geometry.titleCount.join() !== app.getName()) throw Error(JSON.stringify(geometry));
                        result.chromeCases.push({ size, geometry });
                    }
                    mainWindow.setSize(1440, 940);
                    mainWindow.webContents.setZoomFactor(1);
                    result.windowTitle = mainWindow.getTitle();
                    result.menuHidden = !mainWindow.isMenuBarVisible();
                    result.settingsItems = Menu.getApplicationMenu().items[0].submenu.items
                        .filter(item => item.type !== 'separator').map(item => item.label);
                    result.settingsEntry = await mainWindow.webContents.executeJavaScript(`document.querySelector('.desktop-menu')?.textContent.includes('设置')`);
                    const settingsWindow = await showAbout();
                    result.aboutDialog = await settingsWindow.webContents.executeJavaScript(`new Promise(resolve=>{const poll=()=>{const c=document.querySelector('#client-version');if(c?.textContent)resolve(document.querySelector('#window-title').textContent==='关于与更新'&&document.querySelector('#web-version').textContent.length>0);else setTimeout(poll,20)};poll()})`);
                    result.aboutMuted = settingsWindow.webContents.isAudioMuted();
                    settingsWindow.close();
                    await mainWindow.webContents.executeJavaScript(`document.querySelector('#stageJoinVoice').click()`);
                    await mainWindow.webContents.executeJavaScript(`new Promise((resolve,reject)=>{const end=Date.now()+10000;const poll=()=>{if(document.querySelector('#destroyPeer').dataset.sessionAction==='hangup')resolve();else if(Date.now()>end)reject(Error('fake voice join failed'));else setTimeout(poll,50)};poll()})`);
                    const originalConfirm = panels.confirm;
                    let confirmations = 0;
                    const originalPid = native.pid;
                    try {
                        panels.confirm = async () => { confirmations++; return {response:1}; };
                        await mainWindow.webContents.executeJavaScript(`window.__refreshMarker='preserved';document.querySelector('.desktop-refresh').click()`);
                        await new Promise(done => setTimeout(done, 150));
                        result.refreshCancelled = confirmations === 1 && await mainWindow.webContents.executeJavaScript(`window.__refreshMarker==='preserved' && document.querySelector('#destroyPeer').dataset.sessionAction==='hangup'`);
                        panels.confirm = async () => { confirmations++; return {response:0}; };
                        const reloaded = new Promise(resolve => mainWindow.webContents.once('did-finish-load', resolve));
                        // sendInputEvent targets this hidden test window only.
                        mainWindow.webContents.sendInputEvent({type:'keyDown',keyCode:'R',modifiers:['control']});
                        mainWindow.webContents.sendInputEvent({type:'keyUp',keyCode:'R',modifiers:['control']});
                        await reloaded;
                        await mainWindow.webContents.executeJavaScript(`new Promise((resolve,reject)=>{const end=Date.now()+10000;const poll=()=>{if(document.documentElement.dataset.roomBoot==='ready')resolve();else if(Date.now()>end)reject(Error('reload boot failed'));else setTimeout(poll,50)};poll()})`);
                        result.refreshKeptNative = confirmations === 2 && native.pid === originalPid && await mainWindow.webContents.executeJavaScript(`fetch('http://127.0.0.1:${nativePort}/health').then(r=>r.ok)`);
                    } finally {
                        panels.confirm = originalConfirm;
                    }
                    if (!result.refreshCancelled || !result.refreshKeptNative || !result.menuHidden || result.windowTitle !== app.getName()) throw Error(JSON.stringify(result));
                    // Stop only this isolated App. The page and joined voice
                    // membership must survive a component-only recovery.
                    await mainWindow.webContents.executeJavaScript(`document.querySelector('#stageJoinVoice').click()`);
                    await mainWindow.webContents.executeJavaScript(`new Promise((resolve,reject)=>{const end=Date.now()+10000;const poll=()=>{if(document.querySelector('#main').dataset.voiceState==='joined')resolve();else if(Date.now()>end)reject(Error('voice rejoin before recovery failed'));else setTimeout(poll,50)};poll()})`);
                    const failedPid = native.pid;
                    await mainWindow.webContents.executeJavaScript(`window.__nativeRecoveryMarker = 'same-room'`);
                    await stopNativeChild(native);
                    await mainWindow.webContents.executeJavaScript(`new Promise((resolve,reject)=>{const end=Date.now()+3000;const poll=()=>{const button=document.querySelector('.desktop-notice button');if(button?.textContent==='恢复共享组件')resolve();else if(Date.now()>end)reject(Error('native recovery notice missing'));else setTimeout(poll,20)};poll()})`);
                    await mainWindow.webContents.executeJavaScript(`new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))`);
                    await new Promise(resolve => setTimeout(resolve, 150));
                    writeFileSync(join(app.getPath('userData'), 'desktop-native-recovery.png'), (await mainWindow.webContents.capturePage()).toPNG());
                    await mainWindow.webContents.executeJavaScript(`document.querySelector('.desktop-notice button').click()`);
                    await mainWindow.webContents.executeJavaScript(`new Promise((resolve,reject)=>{const end=Date.now()+35000;const poll=()=>{if(document.querySelector('.desktop-notice strong')?.textContent==='共享组件已恢复')resolve();else if(Date.now()>end)reject(Error('native recovery notice timeout'));else setTimeout(poll,20)};poll()})`);
                    result.nativeRecovery = native.pid !== failedPid &&
                        await mainWindow.webContents.executeJavaScript(`window.__nativeRecoveryMarker === 'same-room' && document.querySelector('#main').dataset.voiceState === 'joined'`);
                    result.recoveredNativeHealth = await mainWindow.webContents.executeJavaScript(`fetch('http://127.0.0.1:${nativePort}/health').then(r=>r.status)`);
                    const recoveredPid = native.pid;
                    await recoverNative();
                    result.healthyNativeKept = native.pid === recoveredPid;
                    if (!result.nativeRecovery || result.recoveredNativeHealth !== 200 || !result.healthyNativeKept)
                        throw Error('Native recovery failed');
                    writeFileSync(join(app.getPath('userData'), 'desktop-chrome.png'), (await mainWindow.webContents.capturePage()).toPNG());
                    // The default smoke run exercises the renderer and IPC
                    // bridge with an in-memory clipboard sink.
                    result.clipboardMode = realSmokeClipboard ? 'system' : 'memory';
                    const marker = `EliYork clipboard smoke ${Date.now()}`;
                    await mainWindow.webContents.executeJavaScript(
                        `EliYorkDesktop.writeClipboardText(${JSON.stringify(marker)})`
                    );
                    result.clipboardWrite = (await readSmokeClipboard()) === marker;
                    const copyFromMenu = Menu.getApplicationMenu().items[0].submenu.items
                        .find(item => item.label === '复制诊断');
                    result.callDiagnosticsInSettings = Boolean(copyFromMenu);
                    copyFromMenu?.click();
                    for (let attempt = 0; attempt < 110; attempt++) {
                        // eslint-disable-next-line no-await-in-loop -- A system clipboard read can be asynchronous.
                        const value = await readSmokeClipboard();
                        if (value !== marker) {
                            const data = JSON.parse(value);
                            const localProfile = data.通话记录?.[0]?.本机 || data;
                            result.diagnosticsCopied = data.诊断格式 >= 4;
                            result.diagnosticVersions = {
                                web: localProfile.网页版本,
                                desktop: localProfile.客户端版本,
                                schema: data.诊断格式,
                            };
                            break;
                        }
                        // eslint-disable-next-line no-await-in-loop -- Bound the asynchronous copy check.
                        await new Promise((done) => setTimeout(done, 100));
                    }
                    result.clipboardReadDenied = await mainWindow.webContents.executeJavaScript(
                        `navigator.clipboard.readText().then(()=>false,()=>true)`
                    );
                    if (
                        result.url !== origin ||
                        result.nodeExposed ||
                        !result.media ||
                        media.microphone !== 1 ||
                        media.camera !== 1 ||
                        !media.embedded ||
                        media.display !== 1 ||
                        result.nativeHealth !== 200 ||
                        result.nativeDiscoveryWithoutProof !== 403 ||
                        !result.clipboardWrite ||
                        !result.clipboardReadDenied ||
                        !result.diagnosticsCopied ||
                        !result.callDiagnosticsInSettings ||
                        !result.qualityLabelFits
                    )
                        throw Error(JSON.stringify({ result, media }));
                    writeFileSync(
                        process.env.ELIYORK_TEST_REPORT,
                        JSON.stringify({
                            ...result,
                            ...media,
                            nativePid: native.pid,
                            audioMuted: mainWindow.webContents.isAudioMuted(),
                            sandbox: true,
                        })
                    );
                } catch (error) {
                    log(error.stack || String(error));
                    process.exitCode = 1;
                }
                app.quit();
            }
        })
        .catch(async (error) => {
            if (quitting) return;
            windowStartup?.dispose();
            log(error.stack);
            if (!smoke && (!mainWindow || mainWindow.isDestroyed())) {
                require('electron').dialog.showErrorBox('晓语音启动失败', '请重新打开客户端。');
            } else if (!smoke && panels) await panels.confirm({
                title: `暂时无法打开${app.getName()}`,
                detail: '请检查网络后重新打开客户端。原有设置会保留；详细原因已记录在本地日志中。',
                accept: '关闭客户端', cancel: '关闭',
            }).catch(() => {});
            process.exitCode = 1;
            app.quit();
        });
    app.on('window-all-closed', () => app.quit());
    app.on('before-quit', (event) => {
        if (readyToQuit) return;
        event.preventDefault();
        if (quitScheduled) return;
        quitScheduled = true;
        void beginShutdown().finally(() => { readyToQuit = true; app.quit(); });
    });
}
