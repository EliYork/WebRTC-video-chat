(function exposePlayerMenu(global) {
    'use strict';
    const entries = new WeakMap();
    let actions = {};
    const movePictureButtons = (tile, target) => {
        for (const selector of ['.voice-route-toggle', '.web-fullscreen-btn', '.fullscreen-btn']) {
            const button = tile.querySelector(selector);
            if (button && button.parentElement !== target) target.append(button);
        }
    };
    const remove = (tile) => {
        const entry = entries.get(tile);
        if (!entry) return;
        entry.dispose();
        const header = tile.querySelector('.tile-header-actions');
        if (header && entry.toolbar.parentElement) {
            for (const selector of ['.web-fullscreen-btn', '.fullscreen-btn']) {
                const button = entry.toolbar.querySelector(selector);
                if (button) header.append(button);
            }
        }
        entry.toolbar.remove();
        entry.stats.remove();
        entries.delete(tile);
    };
    const sync = (source) => {
        const { tile, video, isLocal } = source || {};
        const body = tile?.querySelector('.tile-body');
        if (!body || !video || !source.isScreenSharing) return;
        const previous = entries.get(tile);
        if (previous?.video === video && previous.toolbar.parentElement === body) {
            movePictureButtons(tile, previous.toolbar);
            return;
        }
        remove(tile);

        const doc = global.document;
        const node = (tag, className, label) => {
            const element = doc.createElement(tag);
            element.className = className;
            if (label) element.textContent = label;
            return element;
        };
        const stats = node('button', 'voice-player-stats no-drag', '视频统计');
        stats.type = 'button';
        stats.setAttribute('aria-pressed', String(Boolean(global.VoiceShareDiagnostics?.isVisible(tile))));
        stats.addEventListener('click', (event) => {
            event.stopPropagation();
            global.VoiceShareDiagnostics?.toggle(tile);
            stats.setAttribute('aria-pressed', String(Boolean(global.VoiceShareDiagnostics?.isVisible(tile))));
        });
        (tile.querySelector('.tile-header-actions') || tile).append(stats);

        const toolbar = node('div', 'share-picture-controls no-drag');
        toolbar.setAttribute('role', 'group');
        toolbar.setAttribute('aria-label', '共享画面操作');
        body.append(toolbar);
        const touch = (event) => {
            if (event.pointerType === 'touch') toolbar.dataset.touchOpen = toolbar.dataset.touchOpen === 'true' ? 'false' : 'true';
        };
        video.addEventListener('pointerup', touch);

        let closeVolume = () => {};
        if (actions.shareVolume) {
            const volume = node('div', 'player-share-volume no-drag');
            const toggle = node('button', '');
            toggle.type = 'button';
            toggle.title = isLocal ? '共享发送音量' : '屏幕共享音量';
            toggle.setAttribute('aria-label', toggle.title);
            const icon = node('i', 'fas fa-volume-up');
            icon.setAttribute('aria-hidden', 'true');
            toggle.append(icon);

            const panel = node('div', 'player-share-volume-panel');
            const range = node('input', '');
            range.type = 'range'; range.min = '0'; range.max = '200'; range.step = '5';
            range.setAttribute('aria-label', toggle.title);
            const noAudio = node('span', 'share-volume-unavailable', '未共享声音');
            panel.append(range, noAudio);
            volume.append(toggle, panel);
            toolbar.append(volume);
            let generation;
            const hide = () => {
                panel.hidden = true;
                toggle.setAttribute('aria-expanded', 'false');
            };
            const outside = (event) => {
                if (!volume.contains(event.target)) hide();
            };
            hide();
            toggle.addEventListener('click', () => {
                if (!panel.hidden) { hide(); return; }
                actions.beforeOpen?.();
                const state = actions.shareVolume(tile);
                generation = state.generation;
                range.value = String(state.muted ? 0 : Math.round(state.volume * 100));
                const canAdjust = Boolean(state.hasAudio && state.canAdjust !== false);
                range.hidden = !canAdjust;
                range.disabled = !canAdjust;
                noAudio.hidden = canAdjust;
                noAudio.textContent = state.hasAudio ? '声音正在共享，当前模式不支持调节音量' : '未共享声音';
                panel.hidden = false;
                toggle.setAttribute('aria-expanded', 'true');
                if (!range.disabled) range.focus();
            });
            volume.addEventListener('focusout', event => { if (!volume.contains(event.relatedTarget)) hide(); });
            volume.addEventListener('keydown', event => {
                if (event.key !== 'Escape' || panel.hidden) return;
                event.preventDefault(); event.stopPropagation(); hide(); toggle.focus();
            });
            doc.addEventListener('pointerdown', outside, true);
            closeVolume = () => doc.removeEventListener('pointerdown', outside, true);
            range.addEventListener('input', () => actions.setShareVolume?.(tile, Number(range.value), generation));
        }
        movePictureButtons(tile, toolbar);
        entries.set(tile, { video, stats, toolbar, dispose() {
            closeVolume();
            video.removeEventListener('pointerup', touch);
        } });
    };
    global.VoicePlayerMenu = { sync, remove, configure: (next) => { actions = next; } };
})(window);
