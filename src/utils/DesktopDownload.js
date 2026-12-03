import { readFileSync, statSync, unwatchFile, watchFile } from 'node:fs';
import { join } from 'node:path';

// Resolve the same immutable installer named by the published updater feed.
// Never accept a path/version from the request or redirect outside this site.
function publishedDesktopRelease(directory, read = readFileSync, stat = statSync) {
    try {
        const feed = read(join(directory, 'latest.yml'), 'utf8');
        const version = /^version:[ \t]*([0-9]+\.[0-9]+\.[0-9]+)[ \t]*\r?$/m.exec(feed)?.[1];
        const path = /^path:[ \t]*(\S+)[ \t]*\r?$/m.exec(feed)?.[1];
        const installers = [`晓语音-Setup-${version}-x64.exe`, `EliYork-Voice-Setup-${version}-x64.exe`];
        if (version && installers.includes(path) && stat(join(directory, path)).isFile()) return { version, path };
    } catch { /* The updater feed is optional in development and during rollback. */ }
    return null;
}

export function createDesktopDownload(directory, { read, stat } = {}) {
    return (_req, res) => {
        res.set('Cache-Control', 'no-store');
        const release = publishedDesktopRelease(directory, read, stat);
        return release ? res.redirect(302, `/downloads/windows/${encodeURIComponent(release.path)}`) :
            res.status(503).type('text/plain').send('客户端暂时无法下载，请稍后重试。');
    };
}

export function watchDesktopReleases(directory, announce, interval = 5000) {
    const feed = join(directory, 'latest.yml');
    let version = publishedDesktopRelease(directory)?.version;
    const refresh = () => {
        const previous = version;
        version = publishedDesktopRelease(directory)?.version;
        if (version && version !== previous) announce(version);
    };
    // Stat polling follows the atomic feed replacement even when it didn't exist at startup.
    watchFile(feed, { persistent: false, interval }, refresh);
    refresh();
    return { version: () => version, close: () => unwatchFile(feed, refresh) };
}
