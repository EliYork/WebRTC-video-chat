// Synthetic audio only. Validates reporting/playout/UI behavior, not AEC or noise quality.
/* eslint-disable no-await-in-loop -- Two joined clients and ordered lifecycle checks. */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const evidence = mkdtempSync(join(tmpdir(), 'webrtc-call-diagnostics-'));
const joinVoice = async (page) => {
    await page.locator('#destroyPeer').click();
    if (await page.locator('#voiceJoinConfirm').isVisible()) await page.locator('#voiceJoinConfirm').click();
    await page.waitForFunction(() => document.getElementById('main').dataset.voiceState === 'joined');
    await page.waitForFunction(() => document.getElementById('toggleAudio').getAttribute('aria-pressed') === 'true');
};
const copyDiagnostics = async (page) => {
    await page.evaluate(() => { delete window.copiedDiagnostics; });
    await page.locator('[popovertarget="call-tools"]').click();
    await page.locator('[data-copy-call-diagnostics]').click();
    await page.waitForFunction(() => Boolean(window.copiedDiagnostics), undefined, { timeout: 8000 });
    return page.evaluate(() => JSON.parse(window.copiedDiagnostics));
};
let app, browser, output = '';
try {
    const reservation = createServer();
    reservation.listen(0, '127.0.0.1');
    await once(reservation, 'listening');
    const port = reservation.address().port;
    await new Promise((done) => reservation.close(done));
    const url = `http://127.0.0.1:${port}/room/lobby`;
    app = spawn(process.execPath, [resolve('src/server.js')], {
        cwd: evidence, windowsHide: true,
        env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), USE_HTTPS: 'false', ENV: 'production', SFU_ENABLED: 'false',
            PIIK_ENABLED: 'false', CHAT_HISTORY_FILE: join(evidence, 'history.json'),
            VOICE_DIAGNOSTICS_HISTORY_FILE: join(evidence, 'diagnostics-history.json') },
    });
    app.stdout.on('data', (value) => { output += value; });
    app.stderr.on('data', (value) => { output += value; });
    let ready = false;
    for (let i = 0; i < 100 && !ready; i++) {
        try { ready = (await fetch(url)).ok; } catch { /* startup */ }
        if (app.exitCode !== null) throw new Error(output);
        if (!ready) await new Promise((done) => setTimeout(done, 100));
    }
    assert.ok(ready);
    browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
    const pages = [await browser.newPage(), await browser.newPage()];
    const errors = [];
    for (const page of pages) {
        page.on('pageerror', (error) => errors.push(error.message));
        await page.addInitScript(() => {
            Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text) => { window.copiedDiagnostics = text; } } });
        });
        await page.goto(url);
        await page.evaluate(() => {
            const noise = document.querySelector('[data-audio-noise-mode]');
            noise.value = 'browser';
            noise.dispatchEvent(new Event('change', { bubbles: true }));
        });
        await joinVoice(page);
    }
    const remotePlayer = '#member-cards .member-card:not(#local-video) :is(video, audio)';
    await pages[1].waitForSelector(remotePlayer, { state: 'attached' });
    await pages[1].locator('.channel-member.has-member-volume').first().click({ button: 'right' });
    const voiceSlider = pages[1].locator('.peer-volume-popover input').first();
    await voiceSlider.fill('200');
    await voiceSlider.dispatchEvent('input');
    await pages[1].waitForFunction(selector => document.querySelector(selector)?.muted === true, remotePlayer);
    await pages[1].keyboard.press('Escape');
    // Each endpoint must have an interval after its first RTP baseline.
    for (const page of pages) {
        await page.waitForFunction(() => {
            const sessions = JSON.parse(localStorage.getItem('voice-call-diagnostics-v1') || '[]');
            return sessions.at(-1)?.历史采样.some(sample => sample.连接?.some(pc =>
                pc.音频流?.some(audio => audio.区间收包 > 0 && Number.isFinite(audio.区间丢包))));
        });
    }
    await copyDiagnostics(pages[1]); // Publish the receiver's fresh checkpoint before reading it from the other side.
    const combined = await copyDiagnostics(pages[0]);
    assert.equal(combined.诊断格式, 6);
    const [firstCall] = combined.通话记录;
    assert.equal(firstCall.来源, '服务器');
    assert.equal(firstCall.对端.length, 1);
    assert.equal(firstCall.本机.浏览器.浏览器, 'Edge');
    assert.ok(firstCall.对端[0].采样.some(sample => sample.连接?.some(pc => pc.音频流?.length > 0)));
    assert.ok(firstCall.本机.采样.some(sample => sample.连接?.some(pc => pc.音频流?.length > 0)));
    assert.ok(firstCall.本机.采样.some(sample => sample.连接?.some(pc =>
        pc.ICE测量?.some(pair => pair.传输协议 === 'udp' && pair.采样间隔_ms > 0))));
    assert.ok(firstCall.对端[0].采样.some(sample => sample.连接?.some(pc =>
        pc.音频流?.some(audio => audio.区间收包 > 0 && Number.isFinite(audio.区间丢包)))));
    assert.doesNotMatch(JSON.stringify(combined), /deviceId|peerId|trackIdentifier|candidate-pair|192\.168\./);
    const support = await pages[0].evaluate(() => {
        const supported = navigator.mediaDevices.getSupportedConstraints();
        return { supported: supported.restrictOwnAudio === true,
            audio: window.VoiceMediaLifecycle.buildScreenCaptureConstraints({ shareAudio: true }, supported).audio };
    });
    assert.deepEqual(support.audio, support.supported ? { restrictOwnAudio: true } : true);
    // Measure real browser gain output with a synthetic tone and AnalyserNodes.
    const gain = await pages[1].evaluate(async () => {
        const sourceContext = new AudioContext();
        const oscillator = sourceContext.createOscillator();
        const inputGain = sourceContext.createGain();
        inputGain.gain.value = 0.08;
        const destination = sourceContext.createMediaStreamDestination();
        oscillator.connect(inputGain).connect(destination);
        oscillator.start();
        await sourceContext.resume();
        const nodes = [];
        let gainContext;
        const runtime = window.VoiceRemoteAudioGain.createRuntime({ createContext: () => {
            const context = gainContext = new AudioContext();
            const original = context.createGain.bind(context);
            context.createGain = () => { const node = original(); nodes.push(node); return node; };
            return context;
        } });
        const voice = document.createElement('audio'), screen = document.createElement('audio');
        voice.srcObject = screen.srcObject = destination.stream;
        runtime.setVolume(voice, { volume: 2 });
        runtime.setVolume(screen, { volume: 1.5 });
        const analysers = nodes.map((node) => { const analyser = gainContext.createAnalyser(); analyser.fftSize = 2048; node.connect(analyser); return analyser; });
        await new Promise((done) => setTimeout(done, 400));
        const rms = analysers.map((analyser) => { const values = new Float32Array(analyser.fftSize); analyser.getFloatTimeDomainData(values); return Math.sqrt(values.reduce((sum, value) => sum + value * value, 0) / values.length); });
        runtime.destroy();
        oscillator.stop();
        destination.stream.getTracks().forEach((track) => track.stop());
        await sourceContext.close();
        return rms;
    });
    assert.ok(gain[0] > 0.1 && gain[0] < 0.13, `200% RMS=${gain[0]}`);
    assert.ok(Math.abs(gain[0] / gain[1] - 4 / 3) < 0.08, 'independent voice/shared gains');
    // True fullscreen places both controls in the visible fullscreen subtree.
    await pages[1].evaluate(() => {
        const root = document.createElement('div');
        root.id = 'test-fullscreen';
        const button = document.createElement('button');
        button.textContent = 'full';
        button.onclick = () => root.requestFullscreen();
        root.append(button);
        document.body.append(root);
    });
    await pages[1].locator('#test-fullscreen button').click();
    await pages[1].waitForFunction(() => Boolean(document.fullscreenElement));
    await pages[1].evaluate(() => window.VoiceRemoteVolumeUI.openPopover({ event: { clientX: 100, clientY: 100 }, controls: [{ titleText: '语音音量', currentVolume: 200 }, { titleText: '共享音量', currentVolume: 50 }] }));
    assert.equal(await pages[1].locator('#test-fullscreen .peer-volume-popover input').count(), 2);
    await pages[1].locator('#test-fullscreen .peer-volume-popover input').nth(1).fill('40');
    await pages[1].evaluate(() => document.exitFullscreen());
    await pages[1].waitForFunction(() => !document.querySelector('.peer-volume-popover'));
    assert.equal(await pages[1].locator('.peer-volume-popover').count(), 0);
    await pages[0].keyboard.press('Escape');
    await pages[0].locator('#destroyPeer').click();
    await pages[0].waitForFunction(() => JSON.parse(localStorage.getItem('voice-call-diagnostics-v1'))?.at(-1)?.结束时间);
    await pages[0].reload();
    const saved = await pages[0].evaluate(() => JSON.parse(localStorage.getItem('voice-call-diagnostics-v1')));
    assert.ok(saved.at(-1).结束时间);
    assert.ok(saved.at(-1).事件.length);
    await joinVoice(pages[0]);
    const latest = await copyDiagnostics(pages[0]);
    assert.equal(latest.通话记录.length, 2);
    const [secondCall] = latest.通话记录;
    assert.notEqual(secondCall.开始时间, firstCall.开始时间);
    assert.equal(latest.通话记录[1].开始时间, firstCall.开始时间);
    await pages[0].locator('#destroyPeer').click();
    await pages[0].waitForFunction(() => document.getElementById('destroyPeer').dataset.sessionAction === 'join');
    await pages[0].evaluate(() => localStorage.removeItem('voice-call-diagnostics-v1'));
    await pages[0].reload();
    const afterReload = await copyDiagnostics(pages[0]);
    assert.deepEqual(afterReload.通话记录.map(call => call.开始时间), [secondCall.开始时间, firstCall.开始时间]);
    assert.ok(afterReload.通话记录.every(call => call.来源 === '服务器' && call.状态 === '已离开'));
    assert.equal(afterReload.通话记录[1].对端.length, 1);
    assert.deepEqual(errors, []);
    writeFileSync(join(evidence, 'result.json'), JSON.stringify({ combined, afterReload, gain, errors }, null, 2));
    process.stdout.write(`PASS: paired Socket.IO/RTC diagnostics, server recovery after reload, 200% tone measurement, independent gains and fullscreen controls. Evidence: ${evidence}\n`);
} finally {
    await browser?.close();
    if (app?.exitCode === null) { app.kill(); await once(app, 'exit'); }
    writeFileSync(join(evidence, 'server.log'), output);
}
