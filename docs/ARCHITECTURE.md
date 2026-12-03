# 晓语音生产架构

- Node `voice-room`：`127.0.0.1:3000`，Nginx 现有 HTTPS/WSS 代理不变。
- Go `voice-piik`：HTTP `127.0.0.1:17887`，内部控制不加入 Nginx 公网路由；内置 STUN 仅监听 loopback UDP 3478。
- 公网连接只经过 Node 校验频道/owner/generation 的 Socket.IO 网关。App 通过站点领取授权，不信任客户端自报的 Piik 房间/token。
- Windows 客户端启动 Piik 时创建发现凭据。主进程只为受信房间主 frame 发往本次 Piik 回环端口的发现请求附加凭据，原生桥接校验后才返回控制所需信息。
- Piik 固定来源与 MIT/依赖声明见 `integrations/piik/source.json`、LICENSE-Piik.txt、分发 notices。无来源 SDK/生成二进制不提交 Git。
- 共享时默认采用「仅 P2P」。Go 进程启用 Piik SFU 后，共享者也可在开始前选择「直连优先，异常时转发」。服务器转发经 Piik 自身的 UDP 媒体监听器进行，仍使用现有的频道信令授权。
- 自建验收环境可在 Go 进程设置 `SFU_UDP_PORT`、`SFU_LISTEN_HOST`，需要时设置与端口可达性一致的 `SFU_PUBLIC_IP`。线上开启前需单独验证端口、出口和资源预算。Piik SFU 使用自身的容量限制，旧共享服务的 20 Mbps 配置仅用于旧 SFU。
- Piik 开启时旧屏幕 SFU 不启动；语音仍为原 PeerJS，聊天/成员仍由原 Node 管理。Go 崩溃不应关闭 Node，`/healthz` 保持 Node 存活并报告 `mediaReady=false`。
- PM2 监控两个进程并自动重启；Go `GOMEMLIMIT=64MiB` 是软目标，`max_memory_restart=120M` 是重启阈值，不是硬内存限制。
