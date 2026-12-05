(function exposeVoiceCursorShareUI(global) {
    'use strict';

    const { setText, toggleClass } = global.VoiceViewUtils;
    const doc = global.document;
    const controls = '#stageChannelsToggle,#stageStageToggle,#stageChatToggle,#chooseAvatar,#copyRoomLink,' +
        '#destroyPeer,#shareScreen,#toggleVideo,#toggleAudio,#toggleOutput,#stageJoinVoice,#chatJumpToLatest,#chatInput';
    const anchors = [
        ['screen', '#video-grid .is-stage-focus .tile-body video', el => el.closest('.video-tile').id],
        ['member', '.channel-member[data-peer-id]', el => el.dataset.peerId],
        ['card', '#member-cards .member-card', el => el.dataset.sourceId || el.id],
        ['channel', '.tree-channel-link', el => el.closest('[data-channel-room]').dataset.channelRoom],
        ['message', '.chat-message[data-message-id]', el => el.dataset.messageId],
        ['control', controls, el => el.id],
    ];
    const keyFor = ([kind, , id], el, localPeerId) => {
        const value = id(el);
        return kind + ':' + (value === 'local-video' ? localPeerId || '' : value);
    };
    const bounds = (el, kind) => {
        const rect = el.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        if (kind !== 'screen') return rect;
        if (!el.videoWidth || !el.videoHeight) return;
        const scale = Math.min(rect.width / el.videoWidth, rect.height / el.videoHeight);
        const width = el.videoWidth * scale, height = el.videoHeight * scale;
        return { width, height, left: rect.left + (rect.width-width)/2, top: rect.top + (rect.height-height)/2 };
    };
    const locate = (event, localPeerId) => {
        for (const spec of anchors) {
            const el = event.target.closest?.(spec[1]);
            if (!el) continue;
            const rect = bounds(el, spec[0]);
            if (!rect) return;
            const u = (event.clientX - rect.left) / rect.width, v = (event.clientY - rect.top) / rect.height;
            if (u >= 0 && u <= 1 && v >= 0 && v <= 1) return { anchor: keyFor(spec, el, localPeerId), u, v };
            return;
        }
    };
    const tracked = new Map();
    const project = ({ cursor, anchor, u, v, localPeerId }) => {
        const spec = anchors.find(([kind]) => anchor?.startsWith(kind + ':'));
        const el = spec && Array.from(doc.querySelectorAll(spec[1])).find(node => keyFor(spec, node, localPeerId) === anchor);
        const rect = el && bounds(el, spec[0]);
        const x = rect && rect.left + rect.width * u, y = rect && rect.top + rect.height * v;
        const visible = rect && Number.isFinite(x) && Number.isFinite(y) && el.contains(doc.elementFromPoint(x, y));
        cursor.style.display = visible ? '' : 'none';
        if (visible) {
            cursor.style.left = x + 'px';
            cursor.style.top = y + 'px';
        }
    };
    const refresh = () => tracked.forEach(project);
    global.addEventListener('resize', refresh);
    doc.addEventListener('scroll', refresh, true);
    doc.addEventListener('fullscreenchange', () => { if (tracked.size) getCursorOverlay(); refresh(); });

    const getCursorSelector = (socketId) =>
        `.shared-cursor[data-socket-id="${socketId}"]`;

    const getCursorOverlay = () => {
        let overlay = global.document.getElementById('cursorOverlay');

        if (!overlay) {
            overlay = global.document.createElement('div');
            overlay.id = 'cursorOverlay';
            overlay.className = 'cursor-overlay';
        }
        const parent = doc.fullscreenElement || doc.querySelector('.video-tile.is-web-fullscreen') || doc.body;
        if (overlay.parentElement !== parent) parent.append(overlay);

        return overlay;
    };

    const createCursor = (socketId) => {
        const cursor = global.document.createElement('div');
        const pointer = global.document.createElement('div');
        const label = global.document.createElement('div');

        cursor.className = 'shared-cursor';
        cursor.dataset.socketId = socketId;
        pointer.className = 'shared-cursor-pointer';
        label.className = 'shared-cursor-label';
        cursor.append(pointer, label);

        return cursor;
    };

    const renderRemoteCursor = ({
        color,
        senderName = 'Guest',
        socketId,
        anchor, u, v, localPeerId,
    } = {}) => {
        if (!socketId) {
            return;
        }

        const overlay = getCursorOverlay();
        let cursor = overlay.querySelector(getCursorSelector(socketId));

        if (!cursor) {
            cursor = createCursor(socketId);
            overlay.append(cursor);
        }

        const state = { cursor, anchor, u, v, localPeerId };
        tracked.set(socketId, state);
        project(state);
        cursor.style.setProperty('--cursor-color', color);
        setText(cursor.querySelector('.shared-cursor-label'), senderName);
        toggleClass(cursor, 'is-idle', false);
    };

    const setCursorIdle = (socketId) => {
        const cursor = global.document.querySelector(
            getCursorSelector(socketId)
        );
        toggleClass(cursor, 'is-idle', true);
    };

    const removeRemoteCursor = (socketId) => {
        tracked.delete(socketId);
        global.document
            .querySelectorAll(getCursorSelector(socketId))
            .forEach((cursor) => cursor.remove());
    };

    const clearRemoteCursors = () => {
        tracked.clear();
        global.document.querySelectorAll('.shared-cursor').forEach((cursor) => {
            cursor.remove();
        });
    };

    const removeCursorOverlay = () => {
        clearRemoteCursors();
        global.document.getElementById('cursorOverlay')?.remove();
    };

    global.VoiceCursorShareUI = {
        locate,
        clearRemoteCursors,
        getCursorOverlay,
        removeCursorOverlay,
        removeRemoteCursor,
        renderRemoteCursor,
        setCursorIdle,
    };
})(window);
