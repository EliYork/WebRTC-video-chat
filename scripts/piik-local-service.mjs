/* eslint-disable no-await-in-loop -- Readiness checks must be sequential. */
import { spawn } from 'node:child_process';
import { resolve, join } from 'node:path';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { createSocket } from 'node:dgram';
export async function startPiikLocal({ sfuOnly = false, forwarding = sfuOnly } = {}) {
    const listener = createServer();
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening', { signal: AbortSignal.timeout(2000) });
    const port = listener.address().port;
    await new Promise((done) => listener.close(done));
    let mediaPort;
    if (forwarding) {
        const udp = createSocket('udp4');
        udp.bind(0, '127.0.0.1');
        await once(udp, 'listening', { signal: AbortSignal.timeout(2000) });
        mediaPort = udp.address().port;
        await new Promise(resolve => udp.close(resolve));
    }
    const baseURL = `http://127.0.0.1:${port}`;
    const directory = resolve(
        import.meta.dirname,
        '../integrations/piik/.build'
    );
    // Explicit environment prevents the platform's .env/SFU settings leaking
    // into the media subsystem. This development process binds loopback only.
    const processHandle = spawn(
        join(
            directory,
            process.platform === 'win32' ? 'piik-server.exe' : 'piik-server'
        ),
        [],
        {
            cwd: directory,
            windowsHide: true,
            stdio: 'pipe',
            env: {
                SystemRoot: process.env.SystemRoot,
                PATH: process.env.PATH,
                HOME: process.env.HOME,
                PORT: String(port),
                LISTEN_HOST: '127.0.0.1',
                PIIK_ENV: 'development',
                PUBLIC_BASE_URL: baseURL,
                ROOM_DATABASE_PATH: ':memory:',
                ROOM_EMPTY_TIMEOUT_SECONDS: '60',
                MAX_VIEWERS_PER_ROOM: '3',
                ENDPOINT_MEDIA_COPY_CAPACITY: '3',
                ...(forwarding ? { SFU_ONLY: String(sfuOnly), SFU_UDP_PORT: String(mediaPort), SFU_LISTEN_HOST: '127.0.0.1', SFU_PUBLIC_IP: '127.0.0.1', PIIK_DEBUG: 'route' } : {}),
            },
        }
    );
    let log = '';
    const appendLog = (chunk) => { log = (log + chunk).slice(-16 * 1024); };
    processHandle.stdout.on('data', appendLog);
    processHandle.stderr.on('data', appendLog);
    let failure;
    processHandle.on('error', (error) => {
        failure = error;
    });
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
        if (failure || processHandle.exitCode !== null)
            throw failure || new Error(`Piik startup failed: ${log}`);
        try {
            if ((await fetch(`${baseURL}/healthz`, { signal: AbortSignal.timeout(500) })).ok)
                return {
                    baseURL,
                    logs: () => log,
                    close: () => processHandle.kill(),
                    process: processHandle,
                };
        } catch {
            // A refused connection is expected while the child is starting.
        }
        await new Promise((done) => setTimeout(done, 100));
    }
    processHandle.kill();
    throw new Error(`Piik startup timed out: ${log}`);
}
