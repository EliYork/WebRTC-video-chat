import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';

process.env.CI = 'true';
const directory = new URL('../tests/', import.meta.url);
const scope = process.argv[2];
const runtimeBoundary = /^(chat_|deploy_readiness|desktop_download|piik_|presence_|project_audit|realtime_trust_boundary|room_|screen_sfu_|server_|socket_|turn_|voice_diagnostic)/;
const nodeSupport = /^(rotating_file_log|peer_connection_config|sfu_slot|startup_)/;
const nodeOnly = /^(chat_(history_store|persistence_integration|rate_limit)|rotating_file_log|server_|socket_|turn_)/;
if (scope && !['--web', '--node'].includes(scope)) throw Error('Use --web, --node or no scope');
const files = readdirSync(directory).filter(name => {
    if (!name.endsWith('.mjs')) return false;
    if (scope === '--node') return runtimeBoundary.test(name) || nodeSupport.test(name);
    if (scope === '--web') return !nodeOnly.test(name);
    return true;
}).sort()
    .map(name => fileURLToPath(new URL(name, directory)));
const tests = run({ files, concurrency: 2, timeout: 30000 });
tests.on('test:summary', ({ file, counts, success }) => {
    if (file) return;
    if (!success || !counts.tests || counts.skipped || counts.todo) {
        process.exitCode = 1;
        process.stderr.write(`Strict test summary: ${JSON.stringify(counts)}\n`);
    }
});
tests.on('error', (error) => {
    process.exitCode = 1;
    process.stderr.write(`${error.message}\n`);
});
tests.compose(spec).pipe(process.stdout);
