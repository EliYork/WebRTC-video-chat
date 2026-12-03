import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import vm from 'node:vm';
import { build } from 'esbuild';
import { piikClientOverlay } from '../scripts/piik-client-overlay.mjs';

const entry = 'integrations/piik/.deps/upstream/src/client/media/candidate-quality-probe.ts';

test('Piik compares sustained delivery and rejects a route that merely decodes in bursts', {
    skip: !existsSync(entry) && process.env.CI !== 'true' && 'Piik upstream must be prepared by build:piik',
}, async () => {
    assert.ok(existsSync(entry), 'Run npm run build:piik -- --web-only before the CI suite');
    const bundle = await build({ entryPoints: [entry], bundle: true, write: false,
        format: 'iife', globalName: 'Quality', platform: 'browser', plugins: [piikClientOverlay] });
    const context = vm.createContext({});
    vm.runInContext(bundle.outputFiles[0].text, context);
    const { SfuQualityProbe, P2pQualityProbe, sfuCandidateDoesNotRegress, p2pCandidateDoesNotRegress } = context.Quality;
    const sample = (timestamp, overrides = {}) => ({
        sampleTimestampMs: timestamp, sampleWindowMs: 2000,
        frameWidth: 960, frameHeight: 540, bitrateKbps: 580,
        framesPerSecond: 60, intervalFramesDecoded: 120,
        intervalFreezeCount: 0, intervalFreezeDurationMs: 0,
        intervalPauseCount: 0, intervalPauseDurationMs: 0,
        ...overrides,
    });
    // The December 2 Chrome sample decoded about 55 fps across its window,
    // but froze for roughly half the window and only presented about 12 fps.
    const incumbent = sample(2000, { sampleWindowMs: 1994.17, intervalFramesDecoded: 109,
        intervalFreezeCount: 1, intervalFreezeDurationMs: 1034 });
    const stable = sample(2100, { framesPerSecond: 30, intervalFramesDecoded: 60, bitrateKbps: 900 });

    for (const compare of [sfuCandidateDoesNotRegress, p2pCandidateDoesNotRegress]) {
        assert.equal(compare(incumbent, stable), true, 'clean delivery can beat the frozen incumbent');
        assert.equal(compare(sample(2000), stable), false, 'healthy 60 fps holds');
        assert.equal(compare(sample(2000), { ...stable, framesPerSecond: 60 }), false, 'a last-second burst is insufficient');
        assert.equal(compare(incumbent, { ...stable, frameWidth: 640, frameHeight: 360 }), false, 'no spatial downgrade');
        assert.equal(compare(incumbent, { ...stable, intervalFreezeCount: 1 }), false, 'no new freezes');
        assert.equal(compare(incumbent, { ...stable, intervalFreezeDurationMs: null }), null, 'missing data is unknown');
        assert.equal(compare(incumbent, { ...stable, framesPerSecond: null }), true, 'window counters suffice');
        assert.equal(compare({ ...incumbent, intervalFreezeDurationMs: 4500 },
            { ...stable, framesPerSecond: 5, intervalFramesDecoded: 10 }), false, 'a cross-window freeze cannot make a live route look empty');
    }

    // Without enough distinct windows, neither route type can commit.
    for (const Probe of [SfuQualityProbe, P2pQualityProbe]) {
        const probe = new Probe();
        assert.equal(probe.observe(incumbent, stable), 'pending');
        assert.equal(probe.observe({ ...incumbent, sampleTimestampMs: 4000 }, { ...stable, sampleTimestampMs: 4100 }), 'pending');
        assert.equal(probe.observe({ ...incumbent, sampleTimestampMs: 6000 }, { ...stable, sampleTimestampMs: 6100 }), 'approved');
    }
});
