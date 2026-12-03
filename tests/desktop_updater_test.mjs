import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createUpdates } from '../desktop/windows/updater.cjs';

const deferred = () => {
    let resolve, reject;
    const promise = new Promise((a, b) => {
        resolve = a;
        reject = b;
    });
    return { promise, resolve, reject };
};
function fixture(options = {}) {
    const updater = new EventEmitter(),
        check = deferred(),
        download = deferred();
    const order = [],
        states = [],
        bars = [];
    let checks = 0,
        downloads = 0;
    const token = { cancel: () => { if (downloads) download.reject(Error('cancelled')); } };
    updater.checkForUpdates = () => {
        checks++;
        return check.promise;
    };
    updater.downloadUpdate = (supplied) => {
        assert.equal(supplied, token);
        downloads++;
        return download.promise;
    };
    updater.quitAndInstall = () => order.push('install');
    const controller = createUpdates({
        updater,
        app: { getVersion: () => '0.1.3' },
        window: () => ({
            isDestroyed: () => false,
            setProgressBar: (value) => bars.push(value),
        }),
        log: () => {},
        prepareInstall: async () => order.push('media-stopped'),
        ...options,
    });
    controller.subscribe((state) => states.push(state));
    return {
        updater,
        controller,
        check,
        download,
        order,
        states,
        bars,
        available: (metadata = {}) => {
            updater.emit('update-available', { version: '0.1.4', ...metadata });
            check.resolve({
                isUpdateAvailable: true,
                cancellationToken: token,
            });
        },
        get checks() {
            return checks;
        },
        get downloads() {
            return downloads;
        },
    };
}

test('checking and real progress are observable, operations coalesce, install requires the explicit action after verification', async () => {
    const f = fixture();
    try {
        const checking = f.controller.check();
        assert.equal(f.controller.snapshot().status, 'checking');
        assert.equal(f.controller.snapshot().busy, true);
        await f.controller.check();
        assert.equal(f.checks, 1);
        f.available();
        await checking;
        assert.equal(f.downloads, 0);
        assert.equal(f.controller.snapshot().busy, false);
        const downloading = f.controller.download();
        await f.controller.download();
        assert.equal(f.downloads, 1);
        f.updater.emit('download-progress', {
            percent: 42,
            transferred: 420,
            total: 1000,
            bytesPerSecond: 100,
        });
        assert.equal(f.controller.snapshot().progress.percent, 42);
        assert.equal(f.controller.snapshot().canCancel, true);
        assert.equal(f.bars.at(-1), 0.42);
        f.updater.emit('download-progress', {
            percent: 100,
            transferred: 1000,
            total: 1000,
            bytesPerSecond: 100,
        });
        assert.equal(f.controller.snapshot().status, 'verifying');
        await f.controller.install();
        assert.deepEqual(f.order, []);
        f.updater.emit('update-downloaded', { version: '0.1.4' });
        f.download.resolve();
        await downloading;
        assert.equal(f.controller.snapshot().status, 'downloaded');
        assert.equal(f.bars.at(-1), -1);
        await f.controller.check();
        assert.equal(f.checks, 1);
        assert.deepEqual(f.order, []);
        const installing = f.controller.install();
        await f.controller.install();
        await installing;
        assert.deepEqual(f.order, ['media-stopped', 'install']);
        assert.equal(f.controller.snapshot().status, 'installing');
        assert.equal(f.updater.autoDownload, false);
        assert.equal(f.updater.autoInstallOnAppQuit, false);
    } finally {
        f.controller.stop();
    }
});

for (const phase of ['prepare', 'throw', 'event']) {
    test(`install ${phase} failure recovers the native component once`, async () => {
        const recovery = deferred();
        const failed = deferred();
        let attempts = 0, installerCalls = 0;
        const f = fixture({
            prepareInstall: async () => {
                if (phase === 'prepare') throw Error('Unable to suspend');
            },
            recoverInstall: () => { attempts++; return recovery.promise; },
        });
        try {
            f.controller.subscribe(state => { if (state.status === 'error') failed.resolve(state); });
            f.updater.emit('update-downloaded', { version: '0.1.4' });
            f.updater.quitAndInstall = () => {
                installerCalls++;
                if (phase === 'throw') throw Error('Installer failed');
            };
            const installing = f.controller.install();
            if (phase === 'event') {
                await installing;
                f.updater.emit('error', Error('Installer failed'));
                f.updater.emit('error', Error('Duplicate installer error'));
            }
            await new Promise(resolve => setImmediate(resolve));
            assert.equal(attempts, 1);
            assert.equal(installerCalls, phase === 'prepare' ? 0 : 1);
            assert.equal(f.controller.snapshot().busy, true);
            recovery.resolve(phase !== 'prepare');
            const result = await failed.promise;
            assert.equal(result.busy, false);
            assert.match(result.error, phase === 'prepare' ? /请重新启动客户端/ : /原生共享可重新开启/);
            await installing;
        } finally {
            recovery.resolve(false);
            f.controller.stop();
        }
    });
}

test('cancel cannot install, retry requires a fresh check, closing subscribers does not cancel a download', async () => {
    const f = fixture();
    try {
        const checked = f.controller.check();
        f.available();
        await checked;
        const unsubscribe = f.controller.subscribe(() => {});
        const pending = f.controller.download();
        unsubscribe();
        assert.equal(f.controller.snapshot().status, 'downloading');
        f.controller.cancel();
        await pending;
        assert.equal(f.controller.snapshot().status, 'cancelled');
        f.updater.emit('update-downloaded', { version: '0.1.4' });
        assert.equal(f.controller.snapshot().status, 'cancelled');
        await f.controller.download();
        assert.equal(f.downloads, 1);
        await f.controller.install();
        assert.deepEqual(f.order, []);
    } finally {
        f.controller.stop();
    }
});

test('network and digest failures surface in state without popups; stop clears progress and ignores late events', async () => {
    const f = fixture();
    const pending = f.controller.check();
    f.check.reject(Error('offline'));
    await pending;
    assert.equal(f.controller.snapshot().status, 'error');
    assert.match(f.controller.snapshot().error, /网络/);
    assert.equal(f.controller.snapshot().busy, false);
    f.controller.stop();
    const count = f.states.length;
    f.updater.emit('error', Error('late error'));
    f.updater.emit('update-available', { version: 'unexpected' });
    assert.equal(f.states.length, count);
    assert.equal(f.bars.at(-1), -1);
    const g = fixture();
    try {
        const checked = g.controller.check();
        g.available();
        await checked;
        const downloading = g.controller.download();
        g.download.reject(Error('SHA512 mismatch'));
        await downloading;
        assert.equal(g.controller.snapshot().status, 'error');
        assert.match(g.controller.snapshot().error, /校验/);
        await g.controller.install();
        assert.deepEqual(g.order, []);
    } finally {
        g.controller.stop();
    }
});

test('startup and periodic checks both publish a ready update without downloading', async () => {
    const callbacks = {}, cleared = [];
    const f = fixture({
        timers: {
            setTimeout: (fn, ms) => { callbacks.startup = fn; assert.equal(ms, 3000); return 1; },
            setInterval: (fn, ms) => { callbacks.periodic = fn; assert.equal(ms, 6 * 60 * 60 * 1000); return 2; },
            clearTimeout: id => cleared.push(id), clearInterval: id => cleared.push(id),
        },
    });
    try {
        callbacks.startup();
        f.available();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(f.states.at(-1).status, 'available');
        assert.equal(f.states.at(-1).version, '0.1.4');
        assert.equal(f.states.at(-1).busy, false);
        assert.equal(f.downloads, 0);
        f.updater.checkForUpdates = async () => ({
            isUpdateAvailable: true, updateInfo: { version: '0.1.5' },
        });
        callbacks.periodic();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(f.states.at(-1).status, 'available');
        assert.equal(f.states.at(-1).version, '0.1.5');
        assert.equal(f.downloads, 0);
        f.updater.checkForUpdates = async () => ({ isUpdateAvailable: false });
        callbacks.periodic();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(f.states.at(-1).status, 'current');
        assert.equal(f.states.at(-1).version, '');
    } finally { f.controller.stop(); }
    assert.deepEqual(cleared, [1, 2]);
});

test('release notification checks the configured feed once without opting into a download', async () => {
    const callbacks = new Map();
    const f = fixture({ noticeDelay: () => 123, timers: {
        setTimeout: (fn, delay) => { callbacks.set(delay, fn); return delay; },
        clearTimeout: id => callbacks.delete(id), setInterval: () => 0, clearInterval() {},
    } });
    try {
        f.controller.notice('https://example.invalid');
        f.controller.notice('0.1.3');
        assert.equal(callbacks.has(123), false);
        f.controller.notice('0.1.4');
        const queued = callbacks.get(123);
        f.controller.notice('0.1.4');
        assert.equal(callbacks.get(123), queued);
        queued();
        f.available();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(f.checks, 1);
        assert.equal(f.downloads, 0);
        assert.equal(f.controller.snapshot().mode, '');
    } finally { f.controller.stop(); }
});

test('only the exit policy installs a verified update on shutdown', async () => {
    let mode = 'download';
    const f = fixture({ preferences: { getUpdateMode: () => mode, setUpdateMode: value => { mode = value; } } });
    try {
        const check = f.controller.check();
        f.available();
        await check;
        assert.equal(f.downloads, 1);
        f.updater.install = (...args) => { f.order.push(args); return true; };
        f.controller.setMode('on-exit');
        f.controller.installOnExit();
        assert.deepEqual(f.order, []);
        f.updater.emit('update-downloaded', { version: '0.1.4' });
        f.download.resolve();
        await new Promise(resolve => setImmediate(resolve));
        f.controller.setMode('manual');
        f.controller.installOnExit();
        assert.deepEqual(f.order, []);
        f.controller.setMode('on-exit');
        f.controller.stop();
        f.controller.installOnExit();
        assert.deepEqual(f.order, [[true, false]]);
    } finally { f.controller.stop(); }
});

test('installer metadata and measured differential total follow a full-download fallback', async () => {
    const f = fixture();
    try {
        const check = f.controller.check();
        f.available({ releaseNotes: '本版更新说明', files: [{ url: 'client.exe', size: 12000000 }] });
        await check;
        assert.equal(f.controller.snapshot().releaseNotes, '本版更新说明');
        assert.equal(f.controller.snapshot().fullSize, 12000000);
        assert.equal(f.controller.snapshot().progress, null);
        const download = f.controller.download();
        f.updater.emit('download-progress', { percent: 50, total: 3000000, transferred: 1500000 });
        assert.equal(f.controller.snapshot().progress.total, 3000000);
        f.updater.logger.error('Cannot download differentially, fallback to full download: fixture');
        assert.equal(f.controller.snapshot().progress.total, 12000000);
        assert.equal(f.controller.snapshot().progress.transferred, 0);
        f.download.resolve();
        await download;
    } finally { f.controller.stop(); }
});
