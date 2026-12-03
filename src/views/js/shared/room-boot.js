(function exposeRoomBoot(global) {
    'use strict';
    const root = global.document.documentElement;
    let ready = false;
    let failed = false;
    let applicationReady = false;
    let stylesheetLoaded = false;
    const loaded = new Set();
    const timers = [];
    const paintProgress = () => {
        const progress = global.document.querySelector('[data-room-load-progress]');
        if (progress) {
            progress.value = ready ? progress.max : loaded.size;
            progress.hidden = failed;
        }
    };
    const render = (state) => {
        root.dataset.roomBoot = state;
        global.document.querySelectorAll('#main, .workspace-topbar').forEach((node) => {
            node.inert = state !== 'ready';
            node.setAttribute('aria-busy', String(state !== 'ready'));
        });
        const message = global.document.querySelector('[data-room-load-message]');
        if (message) message.textContent = {
            pending: '正在加载界面…',
            loading: loaded.size > 0 ? '正在准备房间…' : '正在加载界面…',
            slow: '加载比平时慢，仍在继续，请稍候…',
            stalled: '加载仍未完成，可以继续等待或重新加载。',
            fallback: '部分界面未能加载，可以重新加载试试。',
        }[state] || '';
        paintProgress();
    };
    const finish = (state = 'ready') => {
        if (ready) return;
        if (state === 'ready') {
            applicationReady = true;
            if (!stylesheetLoaded) return;
        }
        ready = state === 'ready';
        failed = state === 'fallback';
        if (ready) global.performance?.mark?.('voice-room-ready');
        timers.forEach((timer) => global.clearTimeout(timer));
        render(state);
    };
    global.VoiceRoomBoot = { finish, paint: () => render(root.dataset.roomBoot) };
    const waiting = (state) => {
        if (!ready && !failed) render(state);
    };
    timers.push(global.setTimeout(() => waiting('loading'), 1200));
    timers.push(global.setTimeout(() => waiting('slow'), 8000));
    timers.push(global.setTimeout(() => waiting('stalled'), 30000));
    // Deferred downloads can hold DOMContentLoaded indefinitely. The recovery
    // button must already work while those downloads are still pending.
    global.document.addEventListener('click', (event) => {
        if (event.target?.closest?.('[data-room-reload]')) global.location.reload();
    });
    const isStartupStylesheet = (target) => target?.matches?.('link[data-room-startup-style]');
    global.document.addEventListener('load', (event) => {
        if (event.target?.matches?.('link[data-room-nonblocking-style]')) event.target.media = 'all';
        const asset = event.target?.dataset?.roomStartup;
        if (asset) {
            loaded.add(asset);
            paintProgress();
        }
        if (!isStartupStylesheet(event.target)) return;
        stylesheetLoaded = true;
        root.dataset.roomStyle = 'loaded';
        if (applicationReady) finish();
    }, true);
    global.addEventListener('error', (event) => {
        if (isStartupStylesheet(event.target)) {
            finish('fallback');
            return;
        }
        const source = event.filename || (event.target?.tagName === 'SCRIPT' ? event.target.src : '');
        if (!source) return;
        try {
            const url = new URL(source, global.location.href);
            if (url.origin === global.location.origin &&
                (url.pathname === '/script.js' || url.pathname.startsWith('/js/') ||
                 url.pathname.startsWith('/vendor/') || url.pathname === '/socket.io/socket.io.js'))
                finish('fallback');
        } catch { /* An unrelated invalid resource URL is not a boot failure. */ }
    }, true);
    global.document.addEventListener('DOMContentLoaded', () => {
        render(root.dataset.roomBoot);
    }, { once: true });
})(window);
