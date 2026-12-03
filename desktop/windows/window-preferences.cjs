const {
    readFileSync,
    writeFileSync,
    renameSync,
    mkdirSync,
} = require('node:fs');
const { dirname } = require('node:path');
const behaviors = new Set(['ask', 'tray', 'quit']);
const updateModes = new Set(['', 'manual', 'download', 'on-exit']);
function createWindowPreferences(file, log = () => {}) {
    let closeBehavior = 'ask', updateMode = '', geometry;
    try {
        const saved = JSON.parse(readFileSync(file, 'utf8'));
        geometry = saved.geometry;
        if (behaviors.has(saved.closeBehavior))
            closeBehavior = saved.closeBehavior;
        if (updateModes.has(saved.updateMode)) updateMode = saved.updateMode;
    } catch (error) {
        if (error.code !== 'ENOENT') log('window-preferences-read-failed');
    }
    const save = (nextClose, nextUpdate, nextGeometry = geometry) => {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(`${file}.tmp`, JSON.stringify({ closeBehavior: nextClose, updateMode: nextUpdate, geometry: nextGeometry }), { mode: 0o600 });
        renameSync(`${file}.tmp`, file);
        closeBehavior = nextClose;
        updateMode = nextUpdate;
        geometry = nextGeometry;
    };
    return {
        snapshot: () => ({ closeBehavior }),
        getGeometry: () => geometry,
        rememberWindow(win) {
            if (win.isMinimized() || win.isFullScreen()) return;
            const next = { ...win.getNormalBounds(), maximized: win.isMaximized() };
            if (JSON.stringify(next) === JSON.stringify(geometry)) return;
            try { save(closeBehavior, updateMode, next); } catch { log('window-geometry-write-failed'); }
        },
        getUpdateMode: () => updateMode,
        setUpdateMode(value) {
            if (!updateModes.has(value)) throw Error('Invalid update preference');
            save(closeBehavior, value);
        },
        setCloseBehavior(value) {
            if (!behaviors.has(value)) throw Error('Invalid close behavior');
            // Persist before changing memory; a failed write must not claim success.
            save(value, updateMode);
            return this.snapshot();
        },
    };
}
function visibleBounds(saved, screen) {
    const valid = saved && ['x', 'y', 'width', 'height'].every(key => Number.isSafeInteger(saved[key])) &&
        saved.width > 0 && saved.height > 0;
    const area = (valid ? screen.getDisplayMatching(saved) : screen.getPrimaryDisplay()).workArea;
    const width = Math.min(area.width, Math.max(800, valid ? saved.width : 1440));
    const height = Math.min(area.height, Math.max(600, valid ? saved.height : 940));
    const x = valid ? saved.x : area.x + Math.floor((area.width - width) / 2);
    const y = valid ? saved.y : area.y + Math.floor((area.height - height) / 2);
    return { x: Math.max(area.x, Math.min(x, area.x + area.width - width)),
        y: Math.max(area.y, Math.min(y, area.y + area.height - height)), width, height };
}
module.exports = { createWindowPreferences, visibleBounds };
