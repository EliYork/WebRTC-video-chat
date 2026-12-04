const pick = (value, keys) => Object.fromEntries(keys.split(' ').flatMap(key => {
    const item = value?.[key];
    if (typeof item === 'string' || typeof item === 'boolean') return [[key, item]];
    return Number.isFinite(item) ? [[key, Number(item.toFixed(2))]] : [];
}));
const rows = (value, limit = Infinity) => Array.isArray(value)
    ? value.filter(row => row && typeof row === 'object' && !Array.isArray(row)).slice(0, limit) : [];
const add = (target, key, value) => {
    if (value && Object.keys(value).length) target[key] = value;
};

const audioFields = '方向 角色 编码 采样间隔_ms 码率_Mbps 累计丢包 区间丢包率_% 抖动_ms 隐藏样本比例_% 丢弃包数 每样本缓冲平均等待_ms 区间发包 区间收包 区间丢包 每包发送等待_ms 对端报告丢包率_% 对端报告间隔_ms';
const videoFields = '方向 统计状态 编码 宽 高 采样间隔_ms 实际帧率 帧率口径 区间采集帧率 采集实际帧率 区间编码帧率 区间发送帧率 区间完整接收帧率 区间解码帧率 码率_Mbps 码率口径 区间重传码率_Mbps 本端连接估计可用上行_Mbps 往返延迟_ms 抖动_ms 区间丢包率_% 累计丢包 区间解码丢帧 区间卡顿次数 区间卡顿时长_ms 区间NACK次数 区间PLI次数 每帧编解码_ms 每帧抖动缓冲等待_ms 编码受限原因 区间发包 区间收包 区间丢包 区间重传包 每包发送等待_ms 原生边缘状态 原生边缘限速原因 原生边缘估计发送预算_kbps';
const connection = (value) => {
    const result = pick(value, '序号 参与者序号 连接用途 路径 实际传输路径 连接状态 ICE状态 状态 统计来源 统计年龄_ms 传输协议 本机ICE类型 对端ICE类型');
    const audio = rows(value.音频流, 4).map(stream => pick(stream, audioFields));
    const video = rows(value.视频流, 2).map(stream => pick(stream, videoFields));
    add(result, '链路', pick(value.quality, 'rttMs lossPercent jitterMs'));
    add(result, 'ICE测量', rows(value.ICE测量, 2).map(pair => pick(pair,
        '传输协议 本机ICE类型 对端ICE类型 采样间隔_ms 往返延迟_ms 本端连接估计可用上行_Mbps 区间本机发包错误丢弃')));
    add(result, '音频流', audio);
    add(result, '视频流', video);
    return result;
};

export function summarizeDiagnosticSample(state) {
    if (typeof state?.采样时间 !== 'string' || !Number.isFinite(Date.parse(state.采样时间))) return null;
    const result = pick(state, '采样时间 在线 信令已连接 未采集连接数');
    if (!result.未采集连接数) delete result.未采集连接数;
    add(result, '会话', pick(state.会话, 'state 失败原因'));
    add(result, '本机音频', pick(state.本机音频, '静音 轨道静音 麦克风存活 输出静音'));
    add(result, '连接', rows(state.连接, 10).map(connection));
    add(result, '共享', rows(state.共享, 4).map(share => {
        const result = pick(share, '视频序号 角色 观看路径 播放指标状态');
        add(result, '目标', pick(share.共享目标, 'maxBitrate frameRate resolutionPreset routeMode'));
        add(result, '播放', pick(share.播放画面, '提交合成器帧率 区间播放丢帧 最近帧收齐到提交_ms 最近换流前后帧间隔_ms 换流首帧时间 暂停 页面后台 预览隐藏'));
        add(result, '连接', rows(share.连接, 4).map(connection));
        return result;
    }));
    return result;
}

export function summarizeDiagnosticProfile(report) {
    const state = report.当前状态;
    const version = pick(report, '网页版本 网页构建 客户端类型 客户端版本 Electron版本');
    add(version, '浏览器', pick(state?.浏览器, '浏览器 浏览器主版本 平台'));
    add(version, '音频处理', pick(state?.本机音频, '实际模式 降噪模型 模型回退 AEC AEC回退 处理器回退 最近切换失败'));
    add(version, '原生采集', pick(state?.原生采集, '状态 编码 硬件编码 编码器 显卡'));
    return version;
}

const eventTypes = new Set([
    '通话开始', '通话结束', '共享开始', '共享停止', '共享连接状态', '观看路径切换',
    '共享编码变化', '共享编码回退', '共享分辨率变化', '共享卡顿记录',
    '音频设置切换', 'SFU接收异常诊断', 'SFU接收回退诊断', 'SFU接收恢复诊断',
]);
export function isDiagnosticHistoryEvent(type, content) {
    if (type === '共享路径事件')
        return /fallback|recover|retry|switch|fail|stall|disconnect|error/i.test(content?.event || '') ||
            (content?.event !== 'signal' && Boolean(content?.reason));
    if (type === '状态变化') return Boolean(content?.会话?.失败原因);
    return eventTypes.has(type) || /failed|timeout|disconnected|失败|异常/.test(type) ||
        /^(failed|disconnected)$/.test(content?.state || '');
}

export function summarizeDiagnosticEvent(row) {
    if (typeof row?.类型 !== 'string' || !isDiagnosticHistoryEvent(row.类型, row.内容)) return null;
    if (typeof row.时间 !== 'string' || !Number.isFinite(Date.parse(row.时间))) return null;
    const result = {
        ...pick(row, '时间 类型'),
        ...pick(row.内容?.会话, 'state 失败原因'),
        ...pick(row.内容, '视频序号 参与者序号 序号 角色 路径 状态 state reason event 来源 阶段 下游数量 编码 宽 高 区间卡顿次数 区间卡顿时长_ms 区间解码帧率'),
    };
    if (row.类型 === 'SFU接收异常诊断' || row.类型 === 'SFU接收回退诊断') {
        add(result, '健康采样', rows(row.内容?.健康采样).slice(-4).map(sample =>
            pick(sample, '采样时间_ms 判定有效 判定解码帧率 来源活跃 服务器出站字节增长 接收字节增长 完整接收帧增长 解码帧增长 丢包增长 NACK增长 PLI增长 卡顿次数增长 停滞线索')));
    }
    return result;
}

const max = (values) => Math.max(0, ...values.filter(Number.isFinite));
const worst = (items, score) => items.reduce((result, item) =>
    score(item) > (result ? score(result) : 0) ? item : result, undefined);
const streams = (sample) => [...(sample.连接 || []), ...(sample.共享 || []).flatMap(share => share.连接 || [])];
const audioLoss = (sample) => max(streams(sample).flatMap(row => [
    row.链路?.lossPercent, ...(row.音频流 || []).flatMap(audio => [audio['区间丢包率_%'], audio['对端报告丢包率_%']]),
]));
const sendErrors = (sample) => max(streams(sample).flatMap(row => (row.ICE测量 || []).map(pair => pair.区间本机发包错误丢弃)));
const nativeBandwidthLimit = (sample) => max(streams(sample).flatMap(row => (row.视频流 || [])
    .filter(video => video.统计状态 !== '数据过期' && video.原生边缘状态 === 'degraded' && video.原生边缘限速原因 === 'bandwidth')
    .map(video => 1 + 1 / (Math.max(0, video.原生边缘估计发送预算_kbps ?? Infinity) + 1))));
const videoLoss = (sample) => max(streams(sample).flatMap(row => (row.视频流 || []).map(video => video['区间丢包率_%'])));
const freeze = (sample) => max(streams(sample).flatMap(row => (row.视频流 || []).map(video =>
    video.区间卡顿时长_ms || video.区间卡顿次数)));
const lowFps = (sample) => max(streams(sample).flatMap(row => (row.视频流 || [])
    .filter(video => video.统计状态 !== '数据过期' && video.宽 > 0 && video.高 > 0)
    .map(video => {
        const fps = video.区间解码帧率 ?? video.区间发送帧率 ?? video.实际帧率;
        return Number.isFinite(fps) && fps >= 0 ? 100 / (fps + 1) : 0;
    })));

export function retainDiagnosticSamples(samples, shares = []) {
    const ordered = [...new Map(samples.filter(Boolean).map(sample => [sample.采样时间, sample])).values()]
        .sort((a, b) => a.采样时间.localeCompare(b.采样时间));
    // Pin peaks even if they occurred long before the most recent samples.
    const kept = new Set([ordered[0], worst(ordered, audioLoss), worst(ordered, videoLoss),
        worst(ordered, freeze), worst(ordered, lowFps), worst(ordered, sendErrors),
        worst(ordered, nativeBandwidthLimit), ...ordered.slice(-3)]);
    for (const share of shares) {
        const matching = ordered.filter(sample => sample.共享?.some(row => row.视频序号 === share.视频序号));
        kept.add(worst(matching, freeze) || worst(matching, videoLoss) || matching.at(-1));
    }
    return ordered.filter(sample => kept.has(sample));
}

export function retainDiagnosticEvents(events) {
    const ordered = [...new Map(events.filter(Boolean).map(event => [JSON.stringify(event), event])).values()]
        .sort((a, b) => a.时间.localeCompare(b.时间));
    const boundaries = ordered.filter(event => event.类型 === '共享开始' || event.类型 === '共享停止').slice(-8);
    const incidents = ordered.filter(event => /failed|timeout|失败|异常|卡顿|回退/.test(event.类型)).slice(-5);
    const routeChanges = ordered.filter(event => event.类型 === '观看路径切换');
    const lastByRoute = new Map(routeChanges.map(event => {
        const { 路径, 视频序号, 参与者序号, 状态 } = event.内容 || event;
        return [JSON.stringify([路径, 视频序号, 参与者序号, 状态]), event];
    }));
    const routes = [...lastByRoute.values()].sort((a, b) => a.时间.localeCompare(b.时间)).slice(-6);
    const kept = new Set([...boundaries, ...incidents, ...routes, ...ordered.slice(-10)]);
    return ordered.filter(event => kept.has(event));
}

export function recentDiagnosticShares(events) {
    const changes = new Map();
    for (const event of events) {
        if (!Number.isSafeInteger(event.视频序号) || event.视频序号 < 1) continue;
        if (event.类型 === '共享开始') changes.set(event.视频序号, {
            视频序号: event.视频序号, 角色: event.角色, 开始时间: event.时间,
        });
        if (event.类型 === '共享停止' && changes.has(event.视频序号))
            changes.get(event.视频序号).结束时间 = event.时间;
    }
    return [...changes.values()].slice(-2).reverse();
}
