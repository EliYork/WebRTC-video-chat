(function exposeVoiceTileStatusUI(global) {
    'use strict';

    const { setText, toggleClass } = global.VoiceViewUtils;

    const clearChildren = (element) => {
        element?.replaceChildren();
    };

    const createStatusBadge = ({ key = '', label = '', icon = '' } = {}) => {
        const badge = global.document.createElement('span');
        const badgeIcon = global.document.createElement('i');

        badge.className = `tile-header-status tile-header-status-${key}`;
        badge.title = label;
        badge.setAttribute('role', 'img');
        badge.setAttribute('aria-label', label);
        badgeIcon.className = icon;
        badgeIcon.setAttribute('aria-hidden', 'true');
        badge.append(badgeIcon);
        global.VoicePresenceViewModel?.renderMicIcon?.(badge, key);

        return badge;
    };

    const updateTileStatusClasses = (
        tile,
        { hasVideo = false, isScreenShare = false } = {}
    ) => {
        toggleClass(tile, 'has-video', hasVideo);
        toggleClass(tile, 'is-audio-only', !hasVideo);
        toggleClass(tile, 'is-screen-share', isScreenShare);
    };

    const renderTileHeader = (
        tile,
        { avatarImage, avatarText = '', titleText = '', showNameLabel = true } = {}
    ) => {
        const avatar = tile?.querySelector('.tile-avatar');
        const title = tile?.querySelector('.tile-title');
        const display = showNameLabel ? '' : 'none';

        if (avatarImage) global.VoicePresenceViewModel.renderAvatar(avatar, avatarImage, avatarText);
        else setText(avatar, avatarText);
        setText(title, titleText);

        if (avatar) {
            avatar.style.display = display;
        }

        if (title) {
            title.title = titleText;
            title.style.display = display;
        }
    };

    const renderTileBadges = (tile, statuses = []) => {
        const overlay = tile?.querySelector('.tile-overlay');
        const badges = tile?.querySelector('.tile-badges');

        clearChildren(overlay);
        clearChildren(badges);

        statuses.forEach((status) => badges?.append(createStatusBadge(status)));
    };

    const renderTilePlaceholder = (
        tile,
        {
            avatarText = '',
            hasVideo = false,
            titleText = '',
        } = {}
    ) => {
        const placeholder = tile?.querySelector('.voice-placeholder');

        if (!placeholder || hasVideo) {
            return;
        }

        setText(
            placeholder.querySelector('.voice-placeholder-avatar'),
            avatarText
        );
        setText(
            placeholder.querySelector('.voice-placeholder-title'),
            titleText
        );
        setText(
            placeholder.querySelector('.voice-placeholder-status'),
            ''
        );
    };

    const renderTileFooter = (tile, text = '', { hidden = false } = {}) => {
        const footer = tile?.querySelector('.tile-footer');
        setText(footer, hidden ? '' : text);
        toggleClass(footer, 'is-hidden', hidden);
    };

    const renderTileStatus = (tile, state = {}) => {
        if (!tile) {
            return;
        }

        updateTileStatusClasses(tile, state);
        renderTileHeader(tile, state);
        renderTileBadges(tile, state.statuses || []);
        renderTilePlaceholder(tile, state);
        renderTileFooter(tile, '', { hidden: true });
    };

    global.VoiceTileStatusUI = {
        renderTileBadges,
        renderTileFooter,
        renderTileHeader,
        renderTilePlaceholder,
        renderTileStatus,
        updateTileStatusClasses,
    };
})(window);
