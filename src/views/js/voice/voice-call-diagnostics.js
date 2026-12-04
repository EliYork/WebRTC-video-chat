(function exposeCallDiagnostics(global) {
    'use strict';
    const STORAGE_KEY = 'voice-call-diagnostics-v1';
    const HISTORY_KEY = 'voice-diagnostic-history-key-v1';
    const limits = { sessions: 5, events: 200, samples: 24 };
    const copyLimits = { events: 40, samples: 10 };
    const peerCopyLimits = { events: 12, samples: 4 };
    const diagnosticConnectionLimit = 16;
    const versionInfo = () => {
        const ua = global.navigator?.userAgent || '';
        const desktop = ua.match(/(?:eliyork-voice-desktop|EliYorkVoice|EliYork Voice)\/([0-9]+\.[0-9]+\.[0-9]+)(?=\s|$)/i);
        const electron = ua.match(/Electron\/([0-9]+\.[0-9]+\.[0-9]+)(?=\s|$)/);
        const build = global.voiceBuildInfo || {};
        return {
            网页版本: /^[0-9]+\.[0-9]+\.[0-9]+$/.test(build.webVersion) ? build.webVersion : null,
            网页构建: /^[a-f0-9]{7,40}$/.test(build.webRevision) ? build.webRevision : null,
            客户端类型: desktop || global.EliYorkDesktop ? 'EliYork Voice' : electron ? 'Electron' : '浏览器',
            客户端版本: desktop?.[1] || null,
            Electron版本: electron?.[1] || null,
            诊断格式: 5,
        };
    };
    const pick = (value, names) => Object.fromEntries(names.filter((key) => value?.[key] !== undefined).map((key) => [key, value[key]]));
    const structuredCopy = (value) => JSON.parse(JSON.stringify(value));
    const records = (value) => Array.isArray(value) ? value.filter(row => row && typeof row === 'object' && !Array.isArray(row)) : [];
    // Full settings belong in the current snapshot. History keeps measurements,
    // not repeated codec probes, send-policy requests and route-history arrays.
    const measurement = (state) => ({
        ...pick(state, ['采样时间', '会话', '连接', '输出播放']),
        本机音频: pick(state?.本机音频, ['实际模式', '静音', '轨道静音', '麦克风存活', '输出静音']),
        共享路径变化: pick(state?.共享路径变化, ['provider', 'route', 'sharing', 'viewing', 'state', 'serverViewers', 'hasUplink', 'uplinkStatus']),
        共享: records(state?.共享).map((share) => ({
            ...pick(share, ['角色', '观看路径', '采样时间', 'SFU服务器统计', '采集轨道设置', '原生采集', '播放画面', '播放指标状态']),
            连接: records(share.连接).map((connection) => pick(connection,
                ['序号', '路径', '实际传输路径', '编码协商', '连接状态', 'ICE状态', '状态', '统计来源', '统计年龄_ms', '视频流', '音频流'])),
        })),
    });
    const eventSummary = (content) => ({
        ...pick(content?.会话, ['state', '失败原因']),
        ...pick(content, ['来源', '阶段', 'reason', 'event', '修订', '状态', 'state', '部件', '路径', '视频序号', '参与者序号']),
    });
    const timelineEvent = (event) => ({
        ...pick(event, ['相对开始_ms', '类型']),
        ...eventSummary(event.内容),
    });
    const compactReport = (report, limits = copyLimits) => {
        const key = report?.当前会话 ? '当前会话' : '最近会话';
        const session = report?.[key];
        if (!session) return report;
        // Old clients or reports that have passed through an exhausted
        // allowlist budget can contain null entries.
        const events = records(session.事件);
        const history = records(session.历史采样);
        const samples = history.length > limits.samples
            ? [...history.slice(0, 2), ...history.slice(-(limits.samples - 2))]
            : history;
        return { ...report, 复制上限: limits, [key]: {
            ...pick(session, ['开始时间', '结束时间', '结束原因', '结束状态', '最后异常', '事件总数', '采样总数']),
            已结束: Boolean(session.结束时间),
            事件: events.slice(-limits.events).map((event) => {
                if (event.类型 === '状态变化') return { ...event, 内容: pick(event.内容, ['会话', '采样时间']) };
                if (event.类型 === 'SFU接收回退诊断' || event.类型 === 'SFU接收异常诊断')
                    return { ...event, 内容: pick(event.内容, ['序号', 'reason', '时间']) };
                return event;
            }),
            精简时间线: Array.isArray(session.精简时间线) ? records(session.精简时间线) : events.map(timelineEvent),
            历史采样: samples.map(measurement),
            记录截断: Boolean(session.记录截断 ?? session.截断),
            复制截断: Boolean(session.复制截断 || history.length > limits.samples || events.length > limits.events),
            脱敏截断: Boolean(session.脱敏截断 || events.length < (session.事件?.length || 0) || history.length < (session.历史采样?.length || 0)),
            截断: Boolean(session.截断 || session.复制截断 || session.记录截断 || session.脱敏截断 ||
                history.length > limits.samples || events.length > limits.events),
        } };
    };
    const finite = (value) => Number.isFinite(value) ? Math.round(value * 100) / 100 : null;
    const audioBitrateKbps = (report, previous) => {
        const key = report.type === 'outbound-rtp' ? 'bytesSent' : 'bytesReceived';
        if (!Number.isFinite(report[key]) || !Number.isFinite(previous?.[key])) return null;
        const interval = report.timestamp - previous.timestamp;
        const bytes = report[key] - previous[key];
        return Number.isFinite(interval) && interval > 0 && bytes >= 0 ? bytes * 8 / interval : null;
    };
    const iceSummary = (pair, previous, reports) => {
        const window = pair.timestamp - previous?.timestamp;
        const delta = (key) => window > 0 && Number.isFinite(previous[key]) && Number.isFinite(pair[key]) &&
            pair[key] >= previous[key] ? pair[key] - previous[key] : null;
        const local = reports.find(row => row.id === pair.localCandidateId);
        const remote = reports.find(row => row.id === pair.remoteCandidateId);
        const protocol = remote?.protocol || local?.protocol;
        const type = (row) => ['host', 'srflx', 'prflx', 'relay'].includes(row?.candidateType) ? row.candidateType : null;
        return {
            传输协议: ['udp', 'tcp'].includes(protocol) ? protocol : null,
            本机ICE类型: type(local),
            对端ICE类型: type(remote),
            采样间隔_ms: window > 0 ? finite(window) : null,
            往返延迟_ms: Number.isFinite(pair.currentRoundTripTime) ? finite(pair.currentRoundTripTime * 1000) : null,
            本端连接估计可用上行_Mbps: Number.isFinite(pair.availableOutgoingBitrate) ? finite(pair.availableOutgoingBitrate / 1e6) : null,
            区间本机发包错误丢弃: delta('packetsDiscardedOnSend'),
        };
    };
    const audioSummary = (reports, report, previous, remoteBaseline) => {
        const sending = report.type === 'outbound-rtp';
        const seconds = previous && report.timestamp > previous.timestamp ? (report.timestamp - previous.timestamp) / 1000 : 0;
        const delta = (key) => seconds && Number.isFinite(report[key]) && Number.isFinite(previous[key]) &&
            report[key] >= previous[key] ? report[key] - previous[key] : null;
        const avg = (total, count, factor = 1) => delta(count) > 0 && delta(total) !== null ? finite(delta(total) * factor / delta(count)) : null;
        const codec = reports.find((row) => row.id === report.codecId);
        const remote = reports.find((row) => row.id === report.remoteId);
        const source = sending ? reports.find((row) => row.id === report.mediaSourceId) : report;
        const duration = source && previous?.source && source.totalSamplesDuration - previous.source.totalSamplesDuration;
        const energy = source && previous?.source && source.totalAudioEnergy - previous.source.totalAudioEnergy;
        const count = delta('totalSamplesReceived');
        const bitrate = audioBitrateKbps(report, previous);
        const received = delta('packetsReceived');
        const lost = delta('packetsLost');
        const freshRemote = remote && remoteBaseline?.id === remote.id && remote.timestamp > remoteBaseline.timestamp;
        return {
            方向: sending ? '发送' : '接收',
            编码: /^audio\/(opus|PCMU|PCMA|G722)$/i.test(codec?.mimeType || '') ? codec.mimeType : null,
            采样间隔_ms: seconds ? finite(seconds * 1000) : null,
            码率_Mbps: bitrate === null ? null : finite(bitrate / 1000),
            累计丢包: finite(sending ? remote?.packetsLost : report.packetsLost),
            '区间丢包率_%': received !== null && lost !== null && received + lost > 0 ? finite(lost * 100 / (received + lost)) : null,
            ...(sending ? {
                区间发包: delta('packetsSent'),
                每包发送等待_ms: avg('totalPacketSendDelay', 'packetsSent', 1000),
                '对端报告丢包率_%': freshRemote && Number.isFinite(remote.fractionLost) && remote.fractionLost >= 0 && remote.fractionLost <= 1
                    ? finite(remote.fractionLost * 100) : null,
                对端报告间隔_ms: freshRemote ? finite(remote.timestamp - remoteBaseline.timestamp) : null,
            } : { 区间收包: received, 区间丢包: lost }),
            抖动_ms: finite((sending ? remote?.jitter : report.jitter) * 1000),
            音量: finite(source?.audioLevel),
            能量均方根: duration > 0 && energy >= 0 ? Math.round(Math.sqrt(energy / duration) * 1000000) / 1000000 : null,
            每样本缓冲平均等待_ms: avg('jitterBufferDelay', 'jitterBufferEmittedCount', 1000),
            每样本目标缓冲等待_ms: avg('jitterBufferTargetDelay', 'jitterBufferEmittedCount', 1000),
            '隐藏样本比例_%': count > 0 && delta('concealedSamples') !== null ? finite(delta('concealedSamples') * 100 / count) : null,
            丢弃包数: delta('packetsDiscarded'),
        };
    };
    const browserInfo = () => {
        const ua = global.navigator?.userAgent || '';
        const match = ua.match(/(EdgA|EdgiOS|Edg)\/([0-9]+)/) || ua.match(/(Firefox|FxiOS)\/([0-9]+)/) ||
            ua.match(/(SamsungBrowser)\/([0-9]+)/) || ua.match(/(Chrome|CriOS)\/([0-9]+)/) ||
            (!/Android/.test(ua) && /Safari\//.test(ua) ? ua.match(/(Version)\/([0-9]+)/) : null);
        return {
            浏览器: match ? ({ Edg: 'Edge', EdgA: 'Edge', EdgiOS: 'Edge', FxiOS: 'Firefox', CriOS: 'Chrome',
                SamsungBrowser: 'Samsung Internet', Version: 'Safari' }[match[1]] ||
                (match[1] === 'Chrome' && /Android/.test(ua) && /; wv\)/.test(ua) ? 'Android WebView' : match[1])) : '其他',
            浏览器主版本: match ? Number(match[2]) : null,
            平台: /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Mac/.test(ua) ? 'macOS' : '其他',
            安全上下文: Boolean(global.isSecureContext),
            输出设备切换支持: typeof global.HTMLMediaElement?.prototype.setSinkId === 'function',
            WebAudio输出切换支持: typeof global.AudioContext?.prototype.setSinkId === 'function',
        };
    };
    const createRuntime = ({ getState, getConnections, getSources, getAudioRole, getReceiverHealth, getAssistDiagnostics, onConnectionQuality, sanitize, history, getSocket, storage } = {}) => {
        let sessions = [];
        let current;
        let socket;
        let timer;
        let saveTimer;
        let copyFeedbackTimer;
        let copyFeedbackButton;
        const resetCopyLabel = () => {
            global.clearTimeout(copyFeedbackTimer);
            if (copyFeedbackButton) copyFeedbackButton.textContent = '复制诊断';
            copyFeedbackTimer = copyFeedbackButton = undefined;
        };
        let disposed = false, copyRevision = 0, copyRequest;
        let pending;
        let pendingOwner;
        let sampleEpoch = 0, cancelSample;
        const invalidateSample = () => {
            sampleEpoch++;
            const cancel = cancelSample;
            cancelSample = pending = pendingOwner = undefined;
            cancel?.();
        };
        let lastObserved;
        let lastCheckpoint = 0;
        let storageState = '可用';
        let baselines = new WeakMap();
        const sessionGenerations = new WeakMap();
        // Observation baselines only; events still use the single bounded call log.
        const shareStates = new Map();
        let shareOrdinal = 0;
        const pendingReceiverIssues = new Set();
        const logListeners = new Set();
        const notifyLogs = () => logListeners.forEach((listener) => {
            try { listener(); } catch { /* A log view must never interrupt media operations. */ }
        });
        try {
            storage ||= global.localStorage;
            if (!storage) throw new Error('storage-unavailable');
            const saved = JSON.parse(storage?.getItem(STORAGE_KEY) || '[]');
            if (Array.isArray(saved)) sessions = saved.slice(-limits.sessions)
                .filter((session) => Number.isFinite(Date.parse(session?.开始时间)))
                .map(({ 事件, 历史采样, 当前状态, ...session }) => ({
                    ...sanitize(session),
                    当前状态: sanitize(当前状态),
                    事件: Array.isArray(事件) ? 事件.slice(-limits.events).filter((event) => typeof event?.类型 === 'string').map(sanitize) : [],
                    历史采样: Array.isArray(历史采样) ? 历史采样.slice(-limits.samples).filter(Boolean).map(sanitize) : [],
                    脱敏截断: Boolean(session.脱敏截断 || 事件?.includes?.(null) || 历史采样?.includes?.(null)),
                }));
            for (const session of sessions) if (!session.结束时间) {
                session.结束时间 = session.当前状态?.采样时间 || session.开始时间;
                session.结束原因 = '页面关闭或中断（结束时间为最后记录）';
            }
        } catch { storageState = '不可用'; }
        // Local observations of active share edges. They are never used as a device-wide limit.
        const uplinkKey = 'voice-share-uplink-observations-v1';
        let lastUplinkObservation = 0;
        const readUplink = () => {
            try {
                const saved = JSON.parse(storage?.getItem(uplinkKey) || '[]');
                const cutoff = Date.now() - 7 * 86400000;
                return Array.isArray(saved) ? saved.filter(row => row?.time >= cutoff && row.time <= Date.now()).slice(-360) : [];
            } catch { return []; }
        };
        const observeUplink = snapshot => {
            const time = Date.now();
            if (time >= lastUplinkObservation && time - lastUplinkObservation < 60000) return;
            const edges = [];
            for (const share of snapshot?.共享 || []) {
                if (share.角色 !== '共享者') continue;
                for (const edge of share.连接 || []) {
                    if (edge.连接状态 !== 'connected' || !['Piik P2P', 'Piik SFU'].includes(edge.路径)) continue;
                    for (const video of edge.视频流 || []) {
                        if (video.方向 !== '发送' || video.统计状态 !== '已采样' || !(video.码率_Mbps > 0)) continue;
                        edges.push({ 路径: edge.路径, ...pick(video, ['码率_Mbps', '码率口径', '原生边缘估计发送预算_kbps',
                            '本端连接估计可用上行_Mbps', '往返延迟_ms', '抖动_ms', '区间丢包率_%', '实际帧率']) });
                    }
                }
            }
            if (!edges.length) return;
            lastUplinkObservation = time;
            try {
                storage?.setItem(uplinkKey, JSON.stringify([...readUplink().slice(-359), { time, edges }]));
            } catch { /* A full or unavailable store must not affect the call. */ }
        };
        let historyKey;
        if (history && global.crypto?.getRandomValues) {
            try { historyKey = storage?.getItem(HISTORY_KEY); } catch { /* Private browser storage may be unavailable. */ }
            if (!/^[a-f0-9]{64}$/.test(historyKey || '')) {
                historyKey = Array.from(global.crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, '0')).join('');
                try { storage?.setItem(HISTORY_KEY, historyKey); } catch { /* History stays accessible for this page. */ }
            }
        }
        const persist = () => {
            saveTimer = null;
            try {
                let encoded = JSON.stringify(sessions);
                while (encoded.length > 1200000 && sessions.length > 1) {
                    sessions.shift();
                    encoded = JSON.stringify(sessions);
                }
                if (encoded.length > 1200000) throw new Error('log-limit');
                storage?.setItem(STORAGE_KEY, encoded);
            } catch { storageState = '保存失败（本页内存仍可导出）'; }
        };
        const saveSoon = () => { if (!saveTimer) saveTimer = global.setTimeout(persist, 1000); };
        const record = (type, content) => {
            if (!current) return;
            if (['SFU接收异常诊断', 'SFU接收回退诊断'].includes(type) && Number.isInteger(content?.序号)) pendingReceiverIssues.add(content.序号);
            if (pendingReceiverIssues.size > limits.events) pendingReceiverIssues.delete(pendingReceiverIssues.values().next().value);
            current.事件总数++;
            const event = { 时间: new Date().toISOString(), 相对开始_ms: Date.now() - Date.parse(current.开始时间), 类型: type, 内容: sanitize(content) };
            current.事件.push(event);
            if (event.内容?.脱敏截断) current.脱敏截断 = true;
            if (type !== '状态变化' && (/failed|timeout|disconnected|失败|异常|卡顿/.test(type) ||
                /^(failed|disconnected)$/.test(content?.state || ''))) current.最后异常 = event;
            if (current.事件.length > limits.events) { current.事件.shift(); current.截断 = true; }
            saveSoon();
            notifyLogs();
            if (historyKey ? history.isDiagnosticHistoryEvent(type, content) :
                ['共享路径事件', 'SFU接收回退诊断', 'SFU接收异常诊断', '通话结束'].includes(type))
                checkpoint(true, type === '通话结束');
        };
        const beginShare = (tile, isLocal) => {
            if (!current || !tile) return;
            let state = shareStates.get(tile);
            if (!state) {
                state = { ordinal: ++shareOrdinal, role: isLocal ? '共享者' : '观看者', config: new Map() };
                shareStates.set(tile, state);
                record('共享开始', { 视频序号: state.ordinal, 角色: state.role });
            }
            return state;
        };
        const endShare = (tile) => {
            const state = shareStates.get(tile);
            if (!state) return;
            record('共享停止', { 视频序号: state.ordinal, 角色: state.role });
            shareStates.delete(tile);
        };
        const observeShare = (tile, snapshot) => {
            const state = beginShare(tile, snapshot?.角色 === '共享者');
            if (!state || !snapshot) return;
            const scopedRecord = (type, content) => record(type, { 视频序号: state.ordinal, 角色: state.role, ...content });
            const changed = (key, value, type, content) => {
                if (!value || state.config.get(key) === value) return;
                state.config.set(key, value);
                scopedRecord(type, content);
            };
            if (snapshot.编码器选择?.reason === 'manual-av1-below-target') changed('av1-experiment', snapshot.编码器选择.reason,
                '共享编码回退', { primary: 'av1', reason: snapshot.编码器选择.reason });
            for (const connection of snapshot.连接 || []) {
                const key = `${connection.路径}:${connection.序号}`;
                changed(`connection:${key}`, connection.连接状态 || connection.状态, '共享连接状态', { 路径: connection.路径, 状态: connection.连接状态 || connection.状态 });
                const uplinkStatus = state.role === '共享者' && connection.路径 === 'SFU' ? snapshot.共享路径变化?.uplinkStatus : undefined;
                changed(`transport:${key}`, `${connection.实际传输路径 || 'unknown'}:${uplinkStatus || ''}`, '观看路径切换',
                    { 路径: connection.实际传输路径, uplinkStatus });
                if (connection.编码协商?.reason) changed(`codec-reason:${key}`, connection.编码协商.reason, '共享编码回退', { 路径: connection.路径, reason: connection.编码协商.reason, primary: connection.编码协商.primary });
                for (const row of connection.视频流 || []) {
                    if (row.统计状态 === '数据过期') continue;
                    changed(`codec:${key}`, row.编码, '共享编码变化', { 路径: connection.路径, 编码: row.编码 });
                    if (row.宽 > 0 && row.高 > 0) changed(`size:${key}`, `${row.宽}x${row.高}`, '共享分辨率变化', { 路径: connection.路径, 宽: row.宽, 高: row.高 });
                    // Browser freeze counters describe a recorded stall; do not
                    // introduce another FPS threshold or route-health state machine.
                    const count = row.累计卡顿次数;
                    if (Number.isFinite(count)) {
                        const before = state.config.get(`freezes:${key}`);
                        state.config.set(`freezes:${key}`, count);
                        if (before !== undefined && count > before) scopedRecord('共享卡顿记录', {
                            路径: connection.路径, 区间卡顿次数: count - before, 区间卡顿时长_ms: row.区间卡顿时长_ms,
                        });
                    }
                }
            }
        };
        const observe = () => {
            if (!current) return;
            const raw = getState();
            if (raw?.会话?.generation > 0) sessionGenerations.set(current, raw.会话.generation);
            const state = sanitize(raw);
            const observed = pick(state, ['会话', '本机音频', '共享路径变化']);
            const signature = JSON.stringify(observed);
            if (signature === lastObserved) return;
            lastObserved = signature;
            record('状态变化', observed);
        };
        const sample = () => {
            if (disposed) return Promise.resolve(null);
            if (pending && pendingOwner === current) return pending;
            const owned = current;
            const epoch = sampleEpoch, timeouts = new Set();
            const isCurrent = () => !disposed && sampleEpoch === epoch && current === owned;
            let cancel;
            const cancelled = new Promise(resolve => { cancel = () => resolve(null); });
            const clearTimeouts = () => { timeouts.forEach(id => global.clearTimeout(id)); timeouts.clear(); };
            cancelSample = () => { clearTimeouts(); cancel(); };
            const sampleBaselines = baselines;
            pendingOwner = owned;
            const task = (async () => {
                const local = sanitize(getState());
                const sources = getSources?.() || [];
                const shares = await Promise.race([
                    Promise.all(sources.slice(0, 8).map(async (source) => {
                        const snapshot = await global.VoiceShareDiagnostics?.sync(source, { force: true });
                        const ordinal = shareStates.get(source.tile)?.ordinal;
                        return snapshot && ordinal ? { ...snapshot, 视频序号: ordinal } : snapshot;
                    })), cancelled,
                ]);
                if (!isCurrent()) return null;
                const seen = new Set();
                const pcs = (getConnections?.() || []).filter((entry) => {
                    const pc = entry?.pc || entry;
                    if (!pc || seen.has(pc)) return false;
                    seen.add(pc);
                    return true;
                }).filter((entry, index) => index < diagnosticConnectionLimit ||
                    (onConnectionQuality && (entry.pc || entry).screenRoute !== 'SFU'));
                const connections = await Promise.all(pcs.map(async (entry, index) => {
                    const pc = entry.pc || entry;
                    let timeout;
                    try {
                        const stats = await Promise.race([
                            Promise.resolve().then(() => isCurrent() ? pc.getStats() : null), cancelled,
                            new Promise((_, reject) => {
                                timeout = global.setTimeout(() => reject(new Error('timeout')), 2500);
                                timeouts.add(timeout);
                            }),
                        ]);
                        if (!isCurrent()) return null;
                        const reports = [...stats.values()];
                        const previous = sampleBaselines.get(pc) || new Map();
                        const next = new Map();
                        const quality = onConnectionQuality && pc.screenRoute !== 'SFU'
                            ? global.VoiceConnectionQuality.readConnection(reports, previous, pc) : null;
                        const ice = (global.VoiceConnectionQuality?.selectedPairs?.(reports) || []).slice(0, 2).map(pair => {
                            next.set(pair.id, pair);
                            return iceSummary(pair, previous.get(pair.id), reports);
                        });
                        reports.filter(row => row.type === 'remote-inbound-rtp').forEach(row => next.set(row.id, { ...row }));
                        const rows = reports.filter((row) => ['outbound-rtp', 'inbound-rtp'].includes(row.type) && (row.kind === 'audio' || row.mediaType === 'audio') && !row.isRemote);
                        const audio = rows.map((row) => {
                            const result = audioSummary(reports, row, previous.get(row.id), previous.get(row.remoteId));
                            result.角色 = getAudioRole?.(pc, row, reports) || '语音或共享音频（浏览器未区分）';
                            if (quality && row.type === 'outbound-rtp' && result.角色 === '麦克风') {
                                const bitrate = audioBitrateKbps(row, previous.get(row.id));
                                if (bitrate !== null) quality.micKbps = Math.max(quality.micKbps ?? 0, bitrate);
                            }
                            next.set(row.id, { ...row, source: row.type === 'outbound-rtp' ? reports.find((item) => item.id === row.mediaSourceId) : row });
                            return result;
                        });
                        sampleBaselines.set(pc, next);
                        return { quality, 序号: index + 1, 参与者序号: entry.ordinal || null, 连接用途: entry.purpose || null,
                            路径: pc.screenRoute === 'SFU' ? 'SFU' : 'P2P', 实际传输路径: global.VoiceScreenCodecs?.describePath?.(pc, reports),
                            连接状态: pc.connectionState || null, ICE状态: pc.iceConnectionState || null,
                            ...(ice.length ? { ICE测量: ice } : {}), 音频流: audio };
                    } catch { return { quality: pc.screenRoute !== 'SFU' ? { state: pc.connectionState || 'unknown' } : null, 序号: index + 1, 状态: '统计读取失败或超时' }; }
                    finally { global.clearTimeout(timeout); timeouts.delete(timeout); }
                }));
                if (!isCurrent()) return null;
                if (onConnectionQuality) {
                    try { onConnectionQuality(connections.map(entry => entry?.quality).filter(Boolean)); } catch { /* UI cannot interrupt diagnostics. */ }
                }
                const snapshot = sanitize({ 采样时间: new Date().toISOString(), 浏览器: browserInfo(), ...local,
                    在线: global.navigator?.onLine, 信令已连接: socket?.connected,
                    共享: shares.filter(Boolean).map((share) => {
                        // These are reported once per sender. The per-share
                        // overlay can still display the same data on its own.
                        const { 共享音频采集, 原生采集, ...details } = share;
                        return { ...details,
                            ...(local?.共享音频采集 ? {} : { 共享音频采集 }),
                            ...(local?.原生采集 ? {} : { 原生采集 }) };
                    }), 连接: connections.slice(0, diagnosticConnectionLimit),
                    未采集连接数: Math.max(0, seen.size - diagnosticConnectionLimit) });
                if (owned && current === owned) {
                    // Reuse the existing SFU health decision and ordinal. No second
                    // low-FPS detector, and no guessed mapping to a video tile.
                    for (const receiver of getReceiverHealth?.()?.活跃接收 || []) {
                        const latest = receiver.健康采样?.at(-1);
                        const age = Date.now() - latest?.采样时间_ms;
                        if (pendingReceiverIssues.has(receiver.序号) && latest?.判定有效 && latest.判定解码帧率 >= 5 && age >= 0 && age < 10000) {
                            pendingReceiverIssues.delete(receiver.序号);
                            record('SFU接收恢复诊断', { 序号: receiver.序号, 时间: latest.采样时间_ms,
                                reason: 'decoded-frames-resumed', 区间解码帧率: latest.判定解码帧率 });
                        }
                    }
                    observeUplink(snapshot);
                    owned.当前状态 = snapshot;
                    if (snapshot?.脱敏截断) owned.脱敏截断 = true;
                    owned.采样总数++;
                    owned.历史采样.push(snapshot);
                    // Keep two startup samples and a longer recent window;
                    // idle join samples must not displace active media evidence.
                    if (owned.历史采样.length > limits.samples) { owned.历史采样.splice(2, 1); owned.截断 = true; }
                    saveSoon();
                }
                return snapshot;
            })().finally(() => {
                clearTimeouts();
                if (pending === task) { pending = null; cancelSample = undefined; }
            });
            pending = task;
            return pending;
        };
        const tick = async () => {
            const owned = current;
            await sample().catch(() => { if (!disposed && current === owned) record('采样失败', {}); });
            if (current !== owned || !owned) return;
            checkpoint();
            timer = global.setTimeout(tick, Date.now() - Date.parse(owned.开始时间) < 15000 && !global.document.hidden ? 1000 : 5000);
        };
        const end = (reason = '离开语音') => {
            invalidateSample();
            if (!current) return;
            const state = getState();
            if (state?.会话?.generation > 0) sessionGenerations.set(current, state.会话.generation);
            current.结束状态 = sanitize({ 会话: state?.会话, 在线: global.navigator?.onLine, 信令已连接: socket?.connected });
            const health = receiverHealth();
            if (health) current.SFU接收健康 = health;
            [...shareStates.keys()].forEach(endShare);
            record('通话结束', { 状态: reason });
            current.结束时间 = new Date().toISOString();
            current.结束原因 = reason;
            current = null;
            notifyLogs();
            global.clearTimeout(timer);
            global.clearTimeout(saveTimer);
            persist();
        };
        const start = () => {
            if (disposed) return;
            end('开始新通话');
            baselines = new WeakMap();
            shareStates.clear();
            pendingReceiverIssues.clear();
            shareOrdinal = 0;
            lastObserved = null;
            lastCheckpoint = 0;
            current = { ...versionInfo(), 开始时间: new Date().toISOString(), 结束时间: null,
                事件总数: 0, 采样总数: 0, 事件: [], 历史采样: [], 截断: false };
            sessions.push(current);
            sessions = sessions.slice(-limits.sessions);
            record('通话开始', {});
            observe();
            void tick();
        };
        const receiverHealth = () => {
            const value = getReceiverHealth?.();
            return value && !Array.isArray(value) ? sanitize(value) : undefined;
        };
        const report = async (selected = current || sessions.at(-1)) => {
            const owned = current, epoch = sampleEpoch;
            const historical = selected && selected !== owned;
            const state = historical ? selected.当前状态 : await sample();
            if (disposed || current !== owned || sampleEpoch !== epoch) throw new Error('session-changed');
            const health = historical ? selected.SFU接收健康 : receiverHealth();
            return {
                ...versionInfo(),
                // Keep failure evidence ahead of large histories in the relay's
                // bounded allowlist traversal; do not duplicate it per snapshot.
                ...(health ? { SFU接收健康: health } : {}),
                当前状态: state,
                当前会话: historical ? null : selected ? structuredCopy(selected) : null,
                ...(historical ? { 最近会话: structuredCopy(selected) } : {}),
                存储状态: storageState,
                记录上限: limits,
                日志覆盖说明: '本机最近5次通话；每次最多200事件，保留前2与最近22次采样；不录音。页面关闭仅能记录最后保存时间。',
            };
        };
        // Save a bounded, sanitized checkpoint while both parties are present.
        // It survives a peer leaving before somebody clicks Copy diagnostics.
        const checkpoint = (critical = false, final = false) => {
            const now = Date.now();
            const interval = historyKey ? (critical ? 500 : 4900) : (critical ? 0 : 10000);
            if (!current?.当前状态 || !socket?.connected || (!final && now - lastCheckpoint < interval)) return;
            const generation = getState()?.会话?.generation;
            if (!generation) return;
            try {
                const health = historyKey ? undefined : receiverHealth();
                const events = historyKey
                    ? history.retainDiagnosticEvents(current.事件.filter(event => history.isDiagnosticHistoryEvent(event.类型, event.内容)))
                    : current.事件.slice(-6).map((event) => ({
                        ...pick(event, ['时间', '相对开始_ms', '类型']),
                        内容: eventSummary(event.内容),
                    }));
                const value = {
                    ...versionInfo(),
                    ...(health ? { SFU接收健康: health } : {}),
                    当前状态: current.当前状态,
                    当前会话: {
                        ...pick(current, ['开始时间', '结束时间', '最后异常', '事件总数', '采样总数']),
                        事件: events,
                        历史采样: [],
                        记录截断: current.截断,
                        脱敏截断: current.脱敏截断,
                        复制截断: current.事件.length > events.length || current.历史采样.length > 0,
                    },
                };
                socket.emit('voice:diagnostics:checkpoint', { voiceSessionGeneration: generation, critical, final,
                    ...(historyKey ? { historyKey, sentAt: now } : {}), report: sanitize(value) });
                lastCheckpoint = now;
            } catch { /* Diagnostic delivery must never interrupt a call. */ }
        };
        const handleRequest = async (payload, ack) => {
            const generation = getState()?.会话?.generation;
            if (typeof ack !== 'function' || !current || !generation || payload?.voiceSessionGeneration !== generation) return;
            const owned = current;
            const value = await report().catch(() => null);
            if (current !== owned || getState()?.会话?.generation !== generation) return ack({ ok: false });
            ack({ ok: Boolean(value), voiceSessionGeneration: generation, report: compactReport(value, peerCopyLimits) });
        };
        const collectCombined = async (sessionStart) => {
            const owned = current;
            const generation = getState()?.会话?.generation;
            const selected = sessionStart ? sessions.find((session) => session.开始时间 === sessionStart) : current || sessions.at(-1);
            if (sessionStart && !selected) throw new Error('session-changed');
            const started = new Date().toISOString();
            const localPromise = report(selected);
            const remotePromise = new Promise((resolve) => {
                if (!owned && !selected) return resolve({ ok: false, reason: 'not-in-voice' });
                if (!socket?.connected) return resolve({ ok: false, reason: 'socket-disconnected' });
                const complete = (error, result) => resolve(error ? { ok: false, reason: 'timeout' } : result);
                if (owned && selected === owned) return socket.timeout(9000).emit('voice:diagnostics:collect', complete);
                const recentGeneration = selected && !owned && selected === sessions.at(-1) && sessionGenerations.get(selected);
                if (recentGeneration) return socket.timeout(9000).emit('voice:diagnostics:recent', recentGeneration, complete);
                resolve({ ok: false, reason: selected ? 'historical-local-only' : 'not-in-voice' });
            });
            const [local, remote] = await Promise.all([localPromise, remotePromise]);
            if (current !== owned || getState()?.会话?.generation !== generation || (selected && !sessions.includes(selected)))
                throw new Error('session-changed');
            const localTime = Date.parse(local.当前状态?.采样时间);
            return { ...versionInfo(), 收集开始时间: remote?.requestedAt || started, 本机: compactReport(local),
                对端: remote?.ok ? remote.results.map((row) => {
                    if (!row.数据) return row;
                    const peerTime = Date.parse(row.数据.当前状态?.采样时间);
                    return { ...row, 采样时间差_ms: finite(Math.abs(localTime - peerTime)), 数据: compactReport(row.数据, peerCopyLimits) };
                }) : [],
                未响应原因: remote?.ok ? null : remote?.reason || 'collection-failed', 未收集人数: remote?.omitted || 0 };
        };
        const localHistory = (session) => {
            const events = history.retainDiagnosticEvents(session.事件.map(history.summarizeDiagnosticEvent));
            const shares = history.recentDiagnosticShares(events);
            return {
                开始时间: session.开始时间,
                ...(session.结束时间 ? { 结束时间: session.结束时间 } : {}),
                状态: session.结束时间 ? '已结束' : '进行中',
                来源: '本机',
                本机: {
                    ...history.summarizeDiagnosticProfile(session),
                    共享记录: shares,
                    采样: history.retainDiagnosticSamples(session.历史采样.map(history.summarizeDiagnosticSample), shares),
                    事件: events,
                },
            };
        };
        const collectHistory = async (sessionStart) => {
            const selected = sessionStart ? sessions.find(session => session.开始时间 === sessionStart) : null;
            if (sessionStart && !selected) throw new Error('session-changed');
            if (current && (!selected || selected === current)) {
                await sample();
                checkpoint(true);
            }
            const remote = await new Promise(resolve => {
                if (!historyKey || global.navigator?.onLine === false) return resolve(null);
                const connection = socket || getSocket?.();
                if (!connection) return resolve(null);
                connection.timeout(2500).emit('voice:diagnostics:history', historyKey, (error, result) =>
                    resolve(!error && result?.ok ? result : null));
            });
            const local = selected ? [selected] : sessions.slice(-2);
            const entries = new Map(local.map(session => [session.开始时间, localHistory(session)]));
            for (const record of records(remote?.records)) {
                if (!sessionStart || sessionStart === record.开始时间)
                    entries.set(record.开始时间, { ...record, 来源: '服务器' });
            }
            const recent = [...entries.values()].sort((a, b) => Date.parse(b.开始时间) - Date.parse(a.开始时间)).slice(0, 2);
            const assist = current && (!selected || selected === current) ? getAssistDiagnostics?.() : null;
            return { ...(assist?.length ? { 本机当前协助预算: assist } : {}), 诊断格式: 6, 收集时间: new Date().toISOString(),
                服务器存储: remote?.persistence || '暂不可用',
                ...(recent.length ? {} : { 状态: '暂无最近通话记录' }),
                通话记录: recent };
        };
        const copyCombined = async (button, onFeedback, sessionStart) => {
            if (disposed || copyRequest || button?.disabled) return;
            const revision = ++copyRevision, owned = current, generation = getState()?.会话?.generation;
            const isCurrent = () => !disposed && revision === copyRevision;
            const sameSession = () => current === owned && getState()?.会话?.generation === generation;
            copyRequest = { button };
            resetCopyLabel();
            if (button) { button.disabled = true; button.setAttribute('aria-busy', 'true'); button.textContent = '正在收集诊断…'; }
            try {
                onFeedback?.('正在收集诊断…');
                const data = await (history ? collectHistory(sessionStart) : collectCombined(sessionStart));
                if (!isCurrent()) return;
                if (!sameSession()) throw new Error('session-changed');
                if (history && !data.通话记录.length) {
                    if (button) button.textContent = '暂无最近通话记录';
                    onFeedback?.('暂无最近通话记录');
                    return;
                }
                const text = history ? JSON.stringify(data) : JSON.stringify(data, null, 2);
                try {
                    if (global.EliYorkDesktop?.writeClipboardText)
                        await global.EliYorkDesktop.writeClipboardText(text);
                    else await global.navigator.clipboard.writeText(text);
                    if (!isCurrent()) return;
                    if (!sameSession()) throw new Error('session-changed');
                    const message = history ? `已复制 ${data.通话记录.length} 份通话诊断` : '诊断已复制';
                    if (button) button.textContent = message;
                    onFeedback?.(message);
                }
                catch {
                    if (!isCurrent()) return;
                    if (!sameSession()) throw new Error('session-changed');
                    showText(text);
                    if (button) button.textContent = '请在日志窗口手动复制';
                    onFeedback?.('请在日志窗口手动复制');
                }
            } catch (error) {
                if (isCurrent()) {
                    const message = error?.message === 'session-changed' ? '会话已变化，请重试' : '诊断收集失败，请重试';
                    if (button) button.textContent = message;
                    onFeedback?.(message);
                }
            }
            finally {
                if (isCurrent()) copyRequest = undefined;
                if (isCurrent() && button) {
                    button.disabled = false;
                    button.setAttribute('aria-busy', 'false');
                    copyFeedbackButton = button;
                    copyFeedbackTimer = global.setTimeout(() => { if (isCurrent()) resetCopyLabel(); }, 2000);
                }
            }
        };
        const showText = (text) => {
            const dialog = global.document.createElement('dialog');
            dialog.className = 'voice-log-dialog no-drag';
            const area = global.document.createElement('textarea');
            area.readOnly = true;
            area.value = text;
            area.setAttribute('aria-label', '脱敏通话日志');
            const close = global.document.createElement('button');
            close.textContent = '关闭';
            close.addEventListener('click', () => dialog.close());
            const download = global.document.createElement('button');
            download.textContent = '下载 JSON 日志';
            download.addEventListener('click', () => {
                const url = global.URL.createObjectURL(new global.Blob([text], { type: 'application/json' }));
                const link = global.document.createElement('a');
                link.href = url;
                link.download = `voice-diagnostics-${Date.now()}.json`;
                link.click();
                global.setTimeout(() => global.URL.revokeObjectURL(url), 1000);
            });
            dialog.append(area, download, close);
            dialog.addEventListener('close', () => dialog.remove());
            (global.document.fullscreenElement || global.document.body).append(dialog);
            dialog.showModal();
        };
        const getLogs = () => ({ sessions: sessions.map(structuredCopy), currentIndex: sessions.indexOf(current), storageState });
        const clearLogs = () => {
            sessions = current ? [current] : [];
            try { storage?.setItem(uplinkKey, '[]'); storage?.setItem('voice-relay-network-history', '[]'); } catch { /* Storage may be unavailable. */ }
            persist(); notifyLogs();
        };
        return {
            start, end, record, observe, sample, report, collectCombined, copyCombined,
            beginShare, endShare, observeShare,
            getShareOrdinal: (tile) => shareStates.get(tile)?.ordinal,
            attachSocket(next) { socket?.off?.('voice:diagnostics:sample', handleRequest); socket = next; socket?.on?.('voice:diagnostics:sample', handleRequest); },
            getLogs,
            showLogs: (options = {}) => global.VoicePlayerEvents?.show({
                getLogs,
                subscribe(listener) { logListeners.add(listener); return () => logListeners.delete(listener); },
                showRaw: () => showText(JSON.stringify({ ...versionInfo(), 存储状态: storageState, 通话: sessions, 共享上行观测: readUplink() }, null, 2)),
                copySession: (button, feedback, selected) => copyCombined(button, feedback, selected),
                clearLogs,
                ...options,
            }),
            clearLogs,
            destroy() {
                if (disposed) return;
                disposed = true; copyRevision++;
                const button = copyRequest?.button;
                if (button) {
                    button.disabled = false; button.setAttribute('aria-busy', 'false'); button.textContent = '复制诊断';
                }
                copyRequest = undefined;
                end('页面关闭'); resetCopyLabel(); socket?.off?.('voice:diagnostics:sample', handleRequest);
            },
        };
    };
    global.VoiceCallDiagnostics = { createRuntime, audioSummary, compactReport, versionInfo };
})(window);
