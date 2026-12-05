const { contextBridge, ipcRenderer } = require('electron');
// Component errors are passive, dismissible notices, never system sound dialogs.
let notice;
function showNotice() {
    if (!notice || !document.body) return;
    document.querySelector('.desktop-notice')?.remove();
    const element = document.createElement('aside');
    element.className = 'desktop-notice'; element.setAttribute('role', 'status');
    const title = document.createElement('strong'); title.textContent = notice.title;
    const detail = document.createElement('p'); detail.textContent = notice.detail;
    if (notice.recover) {
        const recover = document.createElement('button'); recover.textContent = '恢复共享组件';
        recover.type = 'button';
        recover.addEventListener('click', async () => {
            recover.disabled = true;
            recover.textContent = '正在恢复…';
            try { await ipcRenderer.invoke('voice:native-recover'); }
            catch { recover.disabled = false; recover.textContent = '重试恢复'; }
        });
        element.append(recover);
    }
    const close = document.createElement('button'); close.textContent = '知道了';
    close.addEventListener('click', () => { notice = null; element.remove(); });
    element.prepend(title, detail); element.append(close); document.body.append(element);
}
ipcRenderer.on('voice:notice', (_event, value) => { notice = value; showNotice(); });
ipcRenderer.on('voice:copy-call-diagnostics', () => document.querySelector('[data-copy-call-diagnostics]')?.click());
ipcRenderer.on('voice:show-call-logs', () => document.querySelector('[data-show-call-logs]')?.click());

const windowPaths = {
    minimize: 'M3 8h10',
    maximize: 'M3.5 3.5h9v9h-9z',
    restore: 'M6 3h7v7M3 6h7v7H3z',
    close: 'm4 4 8 8m0-8-8 8',
};
let maximizeButton, maximizeIcon;
function renderWindowState(state) {
    if (!maximizeButton || !state) return;
    const label = state.maximized ? '还原窗口' : '最大化';
    maximizeButton.title = label;
    maximizeButton.setAttribute('aria-label', label);
    maximizeIcon.setAttribute('d', state.maximized ? windowPaths.restore : windowPaths.maximize);
}
ipcRenderer.on('voice:window-state', (_event, state) => renderWindowState(state));
function appendWindowButtons(header) {
    const controls = document.createElement('div');
    controls.className = 'desktop-window-controls';
    controls.setAttribute('role', 'group');
    controls.setAttribute('aria-label', '窗口控制');
    const svgNamespace = 'http://www.w3.org/2000/svg';
    for (const [action, label, glyph] of [
        ['minimize', '最小化', 'minimize'],
        ['toggle-maximize', '最大化', 'maximize'],
        ['close', '关闭窗口', 'close'],
    ]) {
        const button = document.createElement('button');
        button.type = 'button';
        button.dataset.windowControl = action;
        button.title = label;
        button.setAttribute('aria-label', label);
        const svg = document.createElementNS(svgNamespace, 'svg');
        svg.setAttribute('viewBox', '0 0 16 16');
        svg.setAttribute('aria-hidden', 'true');
        const path = document.createElementNS(svgNamespace, 'path');
        path.setAttribute('d', windowPaths[glyph]);
        svg.append(path);
        button.append(svg);
        controls.append(button);
        if (glyph === 'maximize') {
            maximizeButton = button;
            maximizeIcon = path;
        }
        button.addEventListener('click', (event) => {
            if (event.isTrusted) void ipcRenderer.invoke('voice:window-control', action).catch(() => {});
        });
    }
    header.append(controls);
    void ipcRenderer.invoke('voice:window-control', 'state').then(renderWindowState).catch(() => {});
}

let updateButton, updateState, updateAction;
function renderUpdateButton() {
    if (!updateButton) return;
    const state = updateState;
    const downloading = Number.isFinite(state?.percent) ? `下载 ${Math.floor(state.percent)}%` : '正在下载';
    const views = {
        available: ['查看更新'],
        checking: ['正在检查'],
        downloading: [downloading],
        verifying: ['正在校验'],
        downloaded: ['更新已就绪'],
        installing: ['正在准备安装'],
        cancelled: ['重试更新', 'check'],
        error: ['重试更新', 'check'],
    };
    const [label] = views[state?.status] || [];
    updateButton.hidden = !state?.version || !label;
    updateAction = updateButton.hidden ? null : 'about';
    updateButton.disabled = !updateAction;
    if (updateButton.hidden) return;
    updateButton.textContent = label;
    const description = `${label} ${state.version}，打开关于与更新`;
    updateButton.title = state.error || description;
    updateButton.setAttribute('aria-label', description);
}
ipcRenderer.on('voice:update-state', (_event, value) => {
    updateState = value;
    renderUpdateButton();
});
// Write-only bridge: diagnostic collection can outlive Chromium's user gesture.
// Main validates the sender/frame/origin and length for every invocation.
contextBridge.exposeInMainWorld(
    'EliYorkDesktop',
    Object.freeze({
        getMediaNetwork: () => ipcRenderer.invoke('voice:media-network'),
        waitForNativeShare: () => ipcRenderer.invoke('voice:native-share-ready'),
        refreshPage: () => ipcRenderer.invoke('voice:refresh'),
        noticeAvailableUpdate: (version) => ipcRenderer.invoke('voice:release-notice', version),
        writeClipboardText: (text) =>
            ipcRenderer.invoke('voice:clipboard-write', text),
    })
);

// DOM only: no privileged Node API or native capability enters the page.
// Reuse the actual page header/actions rather than adding another toolbar.
window.addEventListener('DOMContentLoaded', () => {
    showNotice();
    document.documentElement.dataset.desktopChrome = 'windows';
    if (document.querySelector('[data-call-log-actions]')?.showPopover)
        document.documentElement.dataset.desktopCallTools = '';
    let header = document.querySelector('.workspace-topbar');
    if (!header) {
        header = document.createElement('header');
        header.className = 'workspace-topbar';
        document.body.prepend(header);
    }
    let brand = header.querySelector('.workspace-brand');
    if (!brand) {
        brand = document.createElement('div');
        brand.className = 'workspace-brand';
        header.prepend(brand);
    }
    if (!brand.querySelector('.workspace-mark') || !brand.querySelector('strong')) {
        const icon = document.createElement('img');
        icon.className = 'workspace-mark';
        icon.src = '/assets/brand/voice.svg?v=brand-20261022';
        icon.alt = '';
        const title = document.createElement('strong');
        title.textContent = '语音据点';
        brand.replaceChildren(icon, title);
    }
    const menu = document.createElement('button');
    menu.type = 'button';
    menu.className = 'desktop-menu';
    menu.title = '客户端设置（右键打开应用菜单）';
    menu.setAttribute('aria-label', '客户端设置');
    menu.textContent = '⚙ 设置';
    menu.addEventListener('click', () => ipcRenderer.invoke('voice:menu').catch(() => {}));
    menu.addEventListener('contextmenu', event => {
        event.preventDefault();
        void ipcRenderer.invoke('voice:menu').catch(() => {});
    });
    const actions = header.querySelector('.workspace-actions');
    if (actions) actions.append(menu);
    else header.append(menu);
    updateButton = document.createElement('button');
    updateButton.type = 'button';
    updateButton.className = 'desktop-update';
    updateButton.addEventListener('click', (event) => {
        if (event.isTrusted && updateAction)
            ipcRenderer.invoke('voice:update-toolbar-action', updateAction).catch(() => {});
    });
    const chat = actions?.querySelector('#stageChatToggle');
    if (chat) chat.before(updateButton);
    else menu.before(updateButton);
    renderUpdateButton();
    const refresh = document.createElement('button');
    refresh.type = 'button';
    refresh.className = 'desktop-refresh';
    refresh.title = '刷新（Ctrl+R）';
    refresh.setAttribute('aria-label', '刷新页面');
    refresh.textContent = '↻';
    refresh.addEventListener('click', () => {
        ipcRenderer.invoke('voice:refresh').catch(() => {});
    });
    header.append(refresh);
    appendWindowButtons(header);
    // The boot recovery action must use the same confirmation as Ctrl+R.
    document.addEventListener('click', (event) => {
        if (!event.target.closest('[data-room-reload]')) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        ipcRenderer.invoke('voice:refresh').catch(() => {});
    }, true);
}, { once: true });
