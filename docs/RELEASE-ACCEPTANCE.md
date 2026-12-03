# 晓语音实机验收

1. Windows 客户端与 Android Edge/Chrome 进入同一频道，确认双向语音、成员、聊天、独立音量、媒体 Dock 和舞台。
2. 客户端原生共享，关闭源声音后先测持续滚动网页/运动内容。分别选择 1920×1080/60、2560×1440/60、3840×2160/60；确认源本身支持相应分辨率。每档至少 60 秒，记录目标与实际值，不能用静止画面证明 FPS。
3. 原生日志 `native/logs/client.log` 中对应 capture-state 应显示 `hardware=true`、`codec=h264`，适配器/编码器应明确是 NVIDIA。MF 硬件编码自动选择可用适配器，当前无强制 NVIDIA 选择器；选择 Intel/AMD 时不能称 NVIDIA。任务管理器对应 GPU 的 Video Encode 负载作为辅助证据。
4. 页面“复制诊断”记录发送/接收实际分辨率、FPS、码率；浏览器 `edge://webrtc-internals` 或 `chrome://webrtc-internals` 对照 H264 codec、framesEncoded/framesDecoded/framesDropped、bytesSent/Received、candidate-pair。按两次采样差值计算 FPS/码率，区分源、编码、网络、解码及播放瓶颈。原生发送在 App/Pion，不在 Electron 的视频 outbound-rtp 中。
5. 加入第二、第三观看者，比较 capture worker/source 和 output group 数量、GPU 编码占用。兼容观看者应复用编码输出；不同分辨率/码率/恢复需求可能派生输出，不能承诺任何条件下都只有一个编码器。P2P 上传随观看人数增加，例如三路 15 Mbps 需要发送者约 45 Mbps 上行。
6. 测试切频道、停止/重启共享、观看者离开后立即重新加入、客户端退出、页面刷新。离开/切频道应立即释放观看容量，意外传输断线的短暂宽限用于重连。频道外观看请求应被拒绝。
7. 单独测试网页共享，确认网页仍能发起，浏览器和客户端观看同一舞台；系统声音是可听实机测试，由用户主动开启。

自动化使用隐藏隔离浏览器、假麦克风、合成图像并静音。测试通过不代表真实 WGC/NVIDIA、手机、跨 NAT 或 4K60 通过。当前原生 H.264，不是 AV1；独立 AV1 实验不变。
