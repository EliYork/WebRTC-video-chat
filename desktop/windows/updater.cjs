// Main owns the update service for the title bar and local settings.
function createUpdates({
    updater,
    app,
    window,
    log,
    prepareInstall,
    recoverInstall = async () => true,
    preferences,
    noticeDelay = () => 2000 + Math.floor(Math.random() * 10000),
    timers = { setTimeout, clearTimeout, setInterval, clearInterval },
}) {
    let status = 'idle',
        version = '',
        busy = false,
        stopped = false;
    let releaseNotes = '', fullSize = 0;
    let progress = null,
        error = '',
        lastChecked = null,
        token = null;
    let cancelled = false,
        phase = 'check',
        installAttempt, noticeTimer, announcedVersion = '', skippedVersion = '';
    const listeners = new Set();
    updater.autoDownload = false;
    updater.autoInstallOnAppQuit = false;
    updater.allowDowngrade = false;
    updater.allowPrerelease = false;
    updater.disableWebInstaller = true;
    updater.logger = {
        info: (message) => log(`update ${message}`),
        warn: (message) => log(`update ${message}`),
        error: (message) => {
            if (phase === 'download' && String(message).startsWith('Cannot download differentially, fallback to full download:')) {
                progress = fullSize ? { total: fullSize, percent: 0, transferred: 0, bytesPerSecond: 0, updatedAt: Date.now() } : null;
                update('downloading');
            }
            log(`update ${message}`);
        },
        debug: () => {},
    };
    const snapshot = () => ({
        status,
        version,
        releaseNotes, fullSize,
        currentVersion: app.getVersion(),
        busy,
        progress: progress && { ...progress },
        error,
        lastChecked,
        canCancel: status === 'downloading' && Boolean(token),
        mode: preferences?.getUpdateMode() || '',
    });
    const publish = () => {
        if (stopped) return;
        for (const listener of listeners) listener(snapshot());
    };
    const update = (next) => {
        status = next;
        publish();
    };
    const autoDownload = () => {
        const mode = preferences?.getUpdateMode();
        if ((mode === 'download' || mode === 'on-exit') && version !== skippedVersion)
            void download();
    };
    const taskbar = (value) => {
        const win = window();
        if (win && !win.isDestroyed()) win.setProgressBar(value);
    };
    const failed = (failure, nativeRecovered = false) => {
        if (stopped) return;
        taskbar(-1);
        if (cancelled) {
            error = '';
            update('cancelled');
            return;
        }
        log(`update-${phase}-failed ${failure.message}`);
        error =
            phase === 'check'
                ? '暂时无法连接更新服务，请检查网络后重试。'
                : phase === 'install'
                  ? nativeRecovered
                      ? '未能启动安装。客户端仍可使用，原生共享可重新开启。'
                      : '未能启动安装，原生共享组件也未恢复。请重新启动客户端。'
                  : '下载或完整性校验失败。请重新检查更新，未通过校验的文件不会安装。';
        update('error');
    };
    const recoverFailedInstall = (attempt) => {
        if (!attempt.recovery) {
            busy = true;
            attempt.recovery = Promise.resolve().then(async () => {
                let recovered = false;
                try { if (!stopped) recovered = await recoverInstall(); }
                catch { log('update-install-native-recovery-failed'); }
                if (installAttempt === attempt) {
                    installAttempt = undefined;
                    busy = false;
                    failed(attempt.failure, recovered === true);
                }
            });
        }
        return attempt.recovery;
    };
    // Keep an error listener after stop: late updater events must not crash Electron.
    updater.on('error', (failure) => {
        if (stopped) return;
        if (installAttempt) {
            installAttempt.failure ||= failure;
            if (installAttempt.handoff) void recoverFailedInstall(installAttempt);
        } else if (status !== 'downloaded' && phase !== 'install') failed(failure);
        else log(`update-error ${failure.message}`);
    });
    updater.on('update-available', (info) => {
        if (stopped) return;
        version = info.version;
        releaseNotes = typeof info.releaseNotes === 'string' ? info.releaseNotes : '';
        fullSize = info.files?.find(file => /\.exe$/i.test(file.url))?.size || 0;
        update('available');
    });
    updater.on('update-not-available', () => {
        if (!stopped) {
            version = '';
            update('current');
        }
    });
    updater.on('download-progress', (value) => {
        if (
            stopped ||
            cancelled ||
            !['downloading', 'verifying'].includes(status)
        )
            return;
        const number = (n) => (Number.isFinite(n) ? Math.max(0, n) : 0);
        progress = {
            percent: Math.min(100, number(value.percent)),
            transferred: number(value.transferred),
            total: number(value.total),
            bytesPerSecond: number(value.bytesPerSecond),
            updatedAt: Date.now(),
        };
        taskbar(progress.percent / 100);
        update(progress.percent >= 100 ? 'verifying' : 'downloading');
    });
    updater.on('update-downloaded', (info) => {
        if (stopped || cancelled) return;
        if (info?.version) version = info.version;
        taskbar(-1);
        update('downloaded');
    });
    async function check(refreshDownloaded = false) {
        if (busy || stopped || status === 'installing' || (status === 'downloaded' && !refreshDownloaded))
            return;
        busy = true;
        phase = 'check';
        error = '';
        progress = null;
        token = null;
        cancelled = false;
        update('checking');
        try {
            const result = await updater.checkForUpdates();
            if (stopped) return;
            if (!result) throw Error('Update service unavailable');
            token = result.cancellationToken || null;
            lastChecked = new Date().toISOString();
            if (status === 'checking') {
                version = result.isUpdateAvailable ? result.updateInfo?.version || '' : '';
                update(result.isUpdateAvailable ? 'available' : 'current');
            }
        } catch (failure) {
            failed(failure);
        } finally {
            busy = false;
            publish();
            autoDownload();
        }
    }
    async function download() {
        if (busy || stopped || status !== 'available') return;
        busy = true;
        phase = 'download';
        cancelled = false;
        error = '';
        progress = null;
        taskbar(2);
        update('downloading');
        try {
            await updater.downloadUpdate(token || undefined);
        } catch (failure) {
            failed(failure);
        } finally {
            busy = false;
            if (status !== 'downloading') taskbar(-1);
            publish();
        }
    }
    function cancel() {
        if (stopped || status !== 'downloading' || !token) return;
        cancelled = true;
        skippedVersion = version;
        token.cancel();
        taskbar(-1);
        update('cancelled');
    }
    async function install() {
        if (busy || stopped || status !== 'downloaded') return;
        busy = true;
        phase = 'install';
        const attempt = { handoff: false, failure: null, recovery: null };
        installAttempt = attempt;
        try {
            update('installing');
            taskbar(2);
            await prepareInstall();
            if (!stopped && !attempt.failure) {
                attempt.handoff = true;
                updater.quitAndInstall(false, true);
            }
        } catch (failure) {
            attempt.failure ||= failure;
        } finally {
            if (attempt.failure && !stopped) await recoverFailedInstall(attempt);
            busy = false;
            publish();
        }
    }
    function isNewer(offeredVersion, currentVersion) {
        const current = currentVersion.split('.').slice(0, 3).map(Number);
        const offered = offeredVersion.split('.').map(Number);
        const difference = offered.map((part, i) => part - current[i]).find((part) => part !== 0);
        return difference > 0;
    }
    function notice(offeredVersion) {
        if (stopped || typeof offeredVersion !== 'string' || !/^\d{1,8}\.\d{1,8}\.\d{1,8}$/.test(offeredVersion) ||
            (announcedVersion && !isNewer(offeredVersion, announcedVersion)) || !isNewer(offeredVersion, app.getVersion())) return;
        announcedVersion = offeredVersion;
        if (noticeTimer !== undefined) timers.clearTimeout(noticeTimer);
        const checkNotice = () => {
            noticeTimer = undefined;
            if (busy) noticeTimer = timers.setTimeout(checkNotice, noticeDelay());
            else if (!['available', 'downloaded'].includes(status) || isNewer(announcedVersion, version)) void check(true);
        };
        noticeTimer = timers.setTimeout(checkNotice, noticeDelay());
        noticeTimer.unref?.();
    }
    // Checks use the client's configured feed; a server notice carries only a version hint.
    const startup = timers.setTimeout(() => void check(), 3000);
    const periodic = timers.setInterval(() => void check(), 6 * 60 * 60 * 1000);
    startup.unref?.();
    periodic.unref?.();
    return {
        check,
        download,
        cancel,
        install,
        notice,
        setMode(value) {
            preferences?.setUpdateMode(value);
            if (value !== 'manual' && value !== '') skippedVersion = '';
            publish();
            autoDownload();
        },
        installOnExit() {
            if (preferences?.getUpdateMode() !== 'on-exit' || busy || status !== 'downloaded') return;
            try {
                if (!updater.install(true, false)) log('update-install-on-exit-failed');
            } catch (failure) { log(`update-install-on-exit-failed ${failure.message}`); }
        },
        snapshot,
        subscribe(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        stop() {
            stopped = true;
            token?.cancel();
            taskbar(-1);
            listeners.clear();
            timers.clearTimeout(startup);
            timers.clearInterval(periodic);
            if (noticeTimer !== undefined) timers.clearTimeout(noticeTimer);
        },
    };
}
module.exports = { createUpdates };
