import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { createDesktopDownload, watchDesktopReleases } from '../src/utils/DesktopDownload.js';

function request(feed, installed = true) {
    const result = {};
    const handler = createDesktopDownload('downloads/windows', {
        read: () => feed,
        stat: () => ({isFile: () => installed}),
    });
    const res = {
        set(key, value) { result[key] = value; return this; },
        redirect(status, location) { Object.assign(result, {status, location}); },
        status(status) { result.status = status; return this; },
        type() { return this; }, send(message) { result.message = message; },
    };
    handler({query: {version:'999.0.0',path:'https://example.com'}}, res);
    return result;
}
test('browser download follows the published feed, stays same-origin and ignores client versions', () => {
    const result=request('version: 0.1.4\npath: EliYork-Voice-Setup-0.1.4-x64.exe\n');
    assert.equal(result.status,302);
    assert.equal(result.location,'/downloads/windows/EliYork-Voice-Setup-0.1.4-x64.exe');
    assert.equal(result['Cache-Control'],'no-store');
    assert.equal(request('version: 0.1.5\npath: EliYork-Voice-Setup-0.1.5-x64.exe\n').location,'/downloads/windows/EliYork-Voice-Setup-0.1.5-x64.exe');
    const installer = '晓语音-Setup-0.1.12-x64.exe';
    const renamed = request(`version: 0.1.12\npath: ${installer}\n`);
    assert.equal(renamed.status, 302);
    assert.equal(renamed.location, `/downloads/windows/${encodeURIComponent(installer)}`);
});
test('unpublished or malformed feed cannot redirect to foreign or arbitrary files', () => {
    for(const feed of ['', 'version: 0.1.4\npath: https://example.com/installer.exe\n',
        'version: 0.1.4\npath: ../../.env\n', 'version: 0.1.4\npath: EliYork-Voice-Setup-0.1.3-x64.exe\n',
        'version: 0.1.12\npath: 晓语音-Setup-0.1.11-x64.exe\n']) {
        assert.equal(request(feed).status,503);
    }
    assert.equal(request('version: 0.1.4\npath: EliYork-Voice-Setup-0.1.4-x64.exe\n',false).status,503);
});

test('a published version is announced to connected clients after the updater feed is replaced', async (t) => {
    const directory = mkdtempSync(join(tmpdir(), 'voice-release-watch-'));
    const publish = version => {
        const installer = `晓语音-Setup-${version}-x64.exe`;
        writeFileSync(join(directory, installer), 'test fixture');
        writeFileSync(join(directory, 'pending.yml'), `version: ${version}\npath: ${installer}\n`);
        renameSync(join(directory, 'pending.yml'), join(directory, 'latest.yml'));
    };
    publish('0.1.13');
    const versions = [];
    let receive;
    const announced = new Promise(resolve => { receive = resolve; });
    const watch = watchDesktopReleases(directory, version => { versions.push(version); receive(version); }, 15);
    t.after(() => { watch.close(); rmSync(directory, { recursive: true }); });
    assert.equal(watch.version(), '0.1.13');
    publish('0.1.14');
    assert.equal(await Promise.race([announced, delay(1500, 'timeout')]), '0.1.14');
    assert.equal(watch.version(), '0.1.14');
    assert.deepEqual(versions, ['0.1.14']);
});
