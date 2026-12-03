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
    let closeBehavior = 'ask', updateMode = '';
    try {
        const saved = JSON.parse(readFileSync(file, 'utf8'));
        if (behaviors.has(saved.closeBehavior))
            closeBehavior = saved.closeBehavior;
        if (updateModes.has(saved.updateMode)) updateMode = saved.updateMode;
    } catch (error) {
        if (error.code !== 'ENOENT') log('window-preferences-read-failed');
    }
    const save = (nextClose, nextUpdate) => {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(`${file}.tmp`, JSON.stringify({ closeBehavior: nextClose, updateMode: nextUpdate }), { mode: 0o600 });
        renameSync(`${file}.tmp`, file);
        closeBehavior = nextClose;
        updateMode = nextUpdate;
    };
    return {
        snapshot: () => ({ closeBehavior }),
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
module.exports = { createWindowPreferences };
