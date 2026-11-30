/* eslint-disable no-await-in-loop -- One isolated desktop lifecycle. */
import { spawn } from 'node:child_process';
import {
    mkdtempSync,
    readFileSync,
    existsSync,
    mkdirSync,
    copyFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { once } from 'node:events';
import { createServer } from 'node:net';
import assert from 'node:assert/strict';
import { startPiikLocal } from './piik-local-service.mjs';
const work = mkdtempSync(join(tmpdir(), 'eliyork-desktop-'));
const profile = join(work, 'profile');
const realClipboard = process.argv.includes('--real-clipboard');
const listener = createServer().listen(0, '127.0.0.1');
await once(listener, 'listening');
const port = listener.address().port;
await new Promise((done) => listener.close(done));
const origin = `http://127.0.0.1:${port}`;
const piik = await startPiikLocal();
let desktop;
const node = spawn(process.execPath, [resolve('src/server.js')], {
    cwd: work,
    windowsHide: true,
    stdio: 'pipe',
    env: {
        ...process.env,
        HOST: '127.0.0.1',
        PORT: String(port),
        USE_HTTPS: 'false',
        SFU_ENABLED: 'false',
        PIIK_ENABLED: 'true',
        PIIK_INTERNAL_URL: piik.baseURL,
        CHAT_HISTORY_FILE: join(work, 'chat-history.json'),
        VOICE_DIAGNOSTICS_HISTORY_FILE: join(work, 'diagnostics-history.json'),
    },
});
let output = '';
node.stdout.on('data', (b) => (output += b));
node.stderr.on('data', (b) => (output += b));
try {
    let ready = false;
    for (let i = 0; i < 100; i++) {
        try {
            ready = (await fetch(`${origin}/room/lobby`)).ok;
        } catch {
            /* Node may still be binding its listener. */
        }
        if (ready) break;
        await new Promise((done) => setTimeout(done, 100));
    }
    assert.ok(ready, output);
    const report = join(work, 'report.json');
    const packaged = process.argv.slice(2).find(arg => arg !== '--real-clipboard');
    desktop = spawn(
        packaged ||
            resolve('desktop/windows/node_modules/electron/dist/electron.exe'),
        [...(packaged ? [] : [resolve('desktop/windows')]), '--smoke-test',
            ...(realClipboard ? ['--smoke-real-clipboard'] : [])],
        {
            windowsHide: true,
            stdio: 'pipe',
            env: {
                ...process.env,
                ELIYORK_TEST_ORIGIN: origin,
                ELIYORK_TEST_USER_DATA: profile,
                ELIYORK_TEST_CAPTURE: resolve(
                    'integrations/piik/.build/synthetic-capture.exe'
                ),
                ELIYORK_TEST_REPORT: report,
            },
        }
    );
    desktop.stdout.on('data', (b) => (output += b));
    desktop.stderr.on('data', (b) => (output += b));
    const timeout = setTimeout(() => desktop.kill(), 60000);
    const [code] = await once(desktop, 'exit');
    clearTimeout(timeout);
    assert.ok(
        existsSync(report),
        `${output}\n${existsSync(join(profile, 'desktop.log')) ? readFileSync(join(profile, 'desktop.log'), 'utf8') : ''}`
    );
    const data = JSON.parse(readFileSync(report));
    assert.equal(code, 0, output);
    assert.equal(data.audioMuted, true);
    assert.equal(data.roomReady, true);
    assert.equal(data.nativeHealth, 200);
    assert.equal(data.nativeDiscoveryWithoutProof, 403);
    assert.equal(data.microphone, 1);
    assert.equal(data.camera, 1);
    assert.equal(data.embedded, true);
    assert.equal(data.display, 1);
    assert.ok(data.nativePicker.cards > 0);
    assert.deepEqual({ ...data.nativePicker, cards: undefined }, {
        provider: 'native', providerHidden: true, audio: 'system', label: '系统声音',
        cards: undefined, approvalVisible: false, backdropBelowTitlebar: true,
    });
    assert.equal(data.clipboardWrite, true);
    assert.equal(data.clipboardMode, realClipboard ? 'system' : 'memory');
    assert.equal(data.diagnosticsCopied, true);
    assert.equal(data.callDiagnosticsInSettings, true);
    assert.equal(data.diagnosticVersions.web, JSON.parse(readFileSync('package.json', 'utf8')).version);
    assert.equal(data.diagnosticVersions.desktop, JSON.parse(readFileSync('desktop/windows/package.json', 'utf8')).version);
    assert.equal(data.diagnosticVersions.schema, 6);
    assert.equal(data.clipboardReadDenied, true);
    assert.equal(data.updaterLoaded, true);
    assert.equal(data.qualityLabelFits, true);
    assert.equal(data.windowTitle, JSON.parse(readFileSync('desktop/windows/package.json', 'utf8')).productName);
    assert.equal(data.menuHidden, true);
    assert.equal(data.settingsEntry, true);
    assert.deepEqual(data.settingsItems, ['关于与更新…', '复制诊断', '查看通话日志…', '诊断工具', '退出']);
    assert.equal(data.aboutDialog, true);
    assert.equal(data.aboutMuted, true);
    assert.equal(data.refreshCancelled, true);
    assert.equal(data.refreshKeptNative, true);
    assert.equal(data.nativeRecovery, true);
    assert.equal(data.recoveredNativeHealth, 200);
    assert.equal(data.healthyNativeKept, true);
    assert.equal(data.chromeCases.length, 5);
    assert.throws(
        () => process.kill(data.nativePid, 0),
        'native App must exit with client'
    );
    const artifacts = resolve('integrations/piik/artifacts');
    mkdirSync(artifacts, { recursive: true });
    copyFileSync(report, join(artifacts, 'desktop-smoke.json'));
    copyFileSync(join(profile, 'desktop-chrome.png'), join(artifacts, 'desktop-chrome.png'));
    copyFileSync(join(profile, 'desktop-native-recovery.png'), join(artifacts, 'desktop-native-recovery.png'));
    process.stdout.write(
        `PASS hidden Electron: single overlay title bar, guarded refresh/Ctrl+R, retained native PID, sandbox, diagnostics clipboard, updater, fake media, muted output and App cleanup. Logs ${work}\n`
    );
} finally {
    desktop?.kill();
    node.kill();
    piik.close();
}
