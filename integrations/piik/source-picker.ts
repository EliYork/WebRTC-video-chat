import type { NativeClient } from './.deps/upstream/src/client/native/client';
import { nativeCaptureTargetKey } from './.deps/upstream/src/client/native/capture-selection';
import type { NativeCaptureTarget } from './.deps/upstream/src/client/native/wire';

export const sourceLabel = (source: NativeCaptureTarget, index: number) =>
    source.kind === 'display' &&
    /^(?:\\\\\.\\)?DISPLAY\s*\d+$/i.test(source.title)
        ? `显示器 ${source.title.match(/\d+$/)?.[0] || index + 1}`
        : source.title;

// One short-lived, authorized control connection belongs to the selector.
// Closing it cancels pending upstream preview work without stopping an active
// share, which owns a separate control connection. No video capture loop here.
export function createNativeSourcePicker(
    authorize: () => Promise<unknown>,
    connectDesktop: (signal: AbortSignal) => Promise<NativeClient | null>,
    audioPicker?: {load(client: NativeClient): Promise<void>; close(): void},
) {
    const gallery = document.querySelector<HTMLElement>(
        '[data-piik-native-gallery]'
    );
    const select = document.querySelector<HTMLSelectElement>(
        '[data-piik-native-source]'
    );
    const status = document.querySelector<HTMLElement>(
        '[data-piik-native-status]'
    );
    const refresh = document.querySelector<HTMLButtonElement>(
        '[data-piik-native-refresh]'
    );
    let client: NativeClient | null = null,
        generation = 0,
        visible = false,
        selected = '';
    let lifetime: AbortController | null = null;
    let sources: NativeCaptureTarget[] = [];
    const pages = { display: 0, window: 0 };
    let queue: (() => Promise<void>)[] = [],
        inFlight = false;
    const notify = () =>
        select?.dispatchEvent(new Event('change', { bubbles: true }));
    const pump = async () => {
        if (inFlight || !visible || !queue.length) return;
        inFlight = true;
        try {
            await queue.shift()!();
        } finally {
            inFlight = false;
            void pump();
        }
    };
    const render = (focusPager?: 'display' | 'window') => {
        if (!gallery || !select || !client || !visible) return;
        const token = generation,
            owner = client;
        queue = [];
        gallery.replaceChildren();
        select.replaceChildren(
            new Option('请选择来源', ''),
            ...sources.map(
                (s, i) =>
                    new Option(sourceLabel(s, i), nativeCaptureTargetKey(s))
            )
        );
        select.value = selected;
        for (const kind of ['display', 'window'] as const) {
            const group = sources.filter((s) => s.kind === kind);
            const section = document.createElement('section');
            section.dataset.sourceGroup = kind;
            const heading = document.createElement('div');
            heading.className = 'share-source-group-heading';
            const title = document.createElement('h3');
            title.textContent = `${kind === 'display' ? '屏幕' : '窗口'} · ${group.length}`;
            heading.append(title);
            const pageCount = Math.max(1, Math.ceil(group.length / 3));
            pages[kind] = Math.min(pages[kind], pageCount - 1);
            if (pageCount > 1) {
                const pager = document.createElement('button');
                pager.type = 'button';
                pager.textContent = `${pages[kind] + 1} / ${pageCount} · 下一页`;
                pager.addEventListener('click', () => {
                    pages[kind] = (pages[kind] + 1) % pageCount;
                    render(document.activeElement === pager ? kind : undefined);
                });
                heading.append(pager);
            }
            section.append(heading);
            const grid = document.createElement('div');
            grid.className = 'share-source-grid';
            for (const source of group.slice(
                pages[kind] * 3,
                (pages[kind] + 1) * 3
            )) {
                const key = nativeCaptureTargetKey(source);
                const card = document.createElement('button');
                card.type = 'button';
                card.className = 'share-source-card';
                card.dataset.nativeSourceKey = key;
                card.setAttribute('aria-pressed', String(key === selected));
                const image = document.createElement('img');
                image.hidden = true;
                image.alt = `${sourceLabel(source, 0)}预览`;
                const hint = document.createElement('span');
                hint.className = 'share-source-preview-status';
                hint.textContent = '正在获取预览…';
                image.addEventListener('load', () => {
                    image.hidden = false;
                    hint.hidden = true;
                });
                image.addEventListener('error', () => {
                    image.hidden = true;
                    hint.hidden = false;
                    hint.textContent = '无预览';
                });
                const name = document.createElement('span');
                name.className = 'share-source-name';
                name.textContent = sourceLabel(source, sources.indexOf(source));
                card.title = name.textContent;
                card.append(image, hint, name);
                card.addEventListener('click', () => {
                    selected = key;
                    select.value = key;
                    gallery
                        .querySelectorAll<HTMLElement>(
                            '[data-native-source-key]'
                        )
                        .forEach((el) =>
                            el.setAttribute(
                                'aria-pressed',
                                String(el.dataset.nativeSourceKey === key)
                            )
                        );
                    notify();
                });
                grid.append(card);
                queue.push(async () => {
                    try {
                        const data = await owner.sourcePreview(source);
                        if (
                            !visible ||
                            generation !== token ||
                            client !== owner ||
                            !card.isConnected
                        )
                            return;
                        if (data) image.src = data;
                        else
                            hint.textContent = '无预览';
                    } catch {
                        if (visible && generation === token && card.isConnected)
                            hint.textContent =
                                '无预览';
                    }
                });
            }
            if (!group.length) {
                const empty = document.createElement('p');
                empty.className = 'media-device-hint';
                empty.textContent =
                    kind === 'window'
                        ? '没有可共享的窗口；打开窗口后刷新。'
                        : '未发现显示器。';
                grid.append(empty);
            }
            section.append(grid);
            gallery.append(section);
            if (focusPager === kind) heading.querySelector('button')?.focus({ preventScroll: true });
        }
        notify();
        void pump();
    };
    const close = () => {
        visible = false;
        audioPicker?.close();
        generation++;
        queue = [];
        lifetime?.abort();
        lifetime = null;
        client?.close();
        client = null;
        sources = [];
        gallery?.replaceChildren();
        if (select) {
            select.value = '';
            notify();
        }
        if (refresh) refresh.disabled = false;
    };
    const open = async ({ reuseConnection = false } = {}) => {
        if (!reuseConnection || !client || !lifetime || !visible) {
            close();
            lifetime = new AbortController();
        } else {
            // An active share owns the other native control slot. Keep this
            // picker session while asking it for a fresh source list.
            generation++;
            queue = [];
            audioPicker?.close();
            gallery?.replaceChildren();
            if (select) {
                select.value = '';
                notify();
            }
        }
        visible = true;
        const controller = lifetime;
        const token = generation;
        if (refresh) refresh.disabled = true;
        if (status) status.textContent = '正在读取画面来源…';
        try {
            await authorize();
            if (!visible || token !== generation) return;
            const next = client ?? await connectDesktop(controller.signal);
            if (!next) return;
            if (!visible || token !== generation) {
                next.close();
                return;
            }
            client = next;
            const listed = await next.sources();
            if (!visible || token !== generation) return;
            sources = listed.filter((s) => s.kind !== 'picker');
            const missing =
                selected &&
                !sources.some((s) => nativeCaptureTargetKey(s) === selected);
            if (missing) selected = '';
            const restored = sources.find(source => nativeCaptureTargetKey(source) === selected);
            if (restored && (restored.kind === 'display' || restored.kind === 'window')) {
                pages[restored.kind] = Math.floor(sources.filter(source => source.kind === restored.kind).indexOf(restored) / 3);
            }
            if (status)
                status.textContent = !sources.length ? '未找到可共享的画面。' : missing
                    ? '之前选择的窗口或屏幕已不可用，请重新选择。'
                    : '';
            render();
            void audioPicker?.load(next);
        } catch (error: any) {
            if (visible && token === generation) {
                if (status) status.textContent = error.message;
                client?.close();
                client = null;
            }
        } finally {
            if (visible && token === generation && refresh)
                refresh.disabled = false;
        }
    };
    return {
        open,
        close,
        setSelected: (key: string) => {
            selected = key;
        },
    };
}
