const { WebContentsView } = require('electron');
const { EventEmitter } = require('node:events');
const { join } = require('node:path');

// Local content stays isolated from the remote room, inside the same native window.
function createRoomPanel(parent, preload, hidden, floating = false) {
    const view = new WebContentsView({ webPreferences: {
        preload: join(__dirname, preload), sandbox: true, contextIsolation: true, nodeIntegration: false,
        backgroundThrottling: !hidden, offscreen: hidden,
    } });
    const contents = view.webContents;
    const panel = new EventEmitter();
    let closed = false;
    let position, dragOrigin;
    const resize = () => {
        const [width, height] = parent.getContentSize();
        const top = parent.isFullScreen() ? 0 : 40;
        const available = Math.max(1, height - top);
        if (!floating) {
            view.setBounds({ x: 0, y: top, width, height: available });
            return;
        }
        const w = Math.min(560, Math.max(1, width - 16));
        const h = Math.min(620, Math.max(1, available - 16));
        const x = Math.min(width - w, Math.max(0, position?.x ?? Math.round((width - w) / 2)));
        const y = Math.min(height - h, Math.max(top, position?.y ?? top + Math.round((available - h) / 2)));
        position = { x, y };
        view.setBounds({ x, y, width: w, height: h });
    };
    const move = ({ phase, dx, dy } = {}) => {
        if (!floating || closed) return;
        if (phase === 'start') dragOrigin = position;
        else if (phase === 'end') dragOrigin = null;
        else if (phase === 'move' && dragOrigin && Number.isSafeInteger(dx) && Number.isSafeInteger(dy)) {
            position = { x: dragOrigin.x + dx, y: dragOrigin.y + dy };
            resize();
        }
    };
    const close = () => {
        if (closed) return;
        closed = true;
        panel.emit('close');
        parent.off('resize', resize);
        parent.off('closed', close);
        if (!parent.isDestroyed()) {
            parent.contentView.removeChildView(view);
            const previous = parent.contentView.children.at(-1)?.webContents || parent.webContents;
            if (!previous.isDestroyed()) previous.focus();
        }
        if (!contents.isDestroyed()) contents.close();
        panel.emit('closed');
    };
    const show = () => {
        if (closed || hidden) return;
        resize();
        parent.show();
        parent.contentView.children.at(-1)?.webContents?.focus();
    };
    parent.contentView.addChildView(view);
    resize();
    parent.once('closed', close);
    parent.on('resize', resize);
    contents.once('destroyed', close);
    contents.on('will-navigate', event => event.preventDefault());
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    return Object.assign(panel, { webContents: contents, loadFile: file => contents.loadFile(file),
        isDestroyed: () => closed, isVisible: () => !closed && !hidden && parent.isVisible(),
        close, destroy: close, show, move });
}
module.exports = { createRoomPanel };
