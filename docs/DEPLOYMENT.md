# 晓语音部署指南

普通的「部署晓语音的新版本」使用统一入口的 `deploy`，比较生产读回与目标 Git 提交，再发布需要更新的组件。只有涉及不可逆数据迁移、重大兼容性破坏或晓语音以外的生产变更时，需另行确认并制定切换方案。

## 日常发布

在 Windows 项目根目录、干净的 `master` 上执行：

```powershell
npm run release -- deploy
```

入口通过本机 OpenSSH 别名 `eliyork-site-admin` 读取线上组件版本、提交、更新源及健康状态。其他发布机可一次配置 SSH 别名或覆盖 `XIAOYUYIN_SSH_HOST`。工作区应提交本次实际改动。客户端有更新时，先在 `desktop/windows/release-history.json` 顶部填写与目标版本对应的真实说明。入口核对版本和说明，必要时同步 Windows 包版本及锁文件。服务端组件版本按线上记录递增。

无组件变化即结束。需要发布时，入口使用本地短路径工作树构建，校验文件清单与摘要，通过 SSH 上传。沿用已构建提交的注解 Tag、原子推送与远端读回。站点锁内再次核对基线，再替换文件、重启受影响服务并读回健康与下载源。结果包含组件版本、提交和事务回执。线上恢复沿用原备份和回滚入口。

普通 Node 差分直接打包改动文件。网页按需生成静态资源。Piik、Electron 和原生工具链只在相应构建需要时准备。相同安装或构建输入可以复用本机产物，命中前核对已记录的输出摘要。默认本地位置为 `C:\xyrel`，其中 `w` 是工具专用工作树，`runs` 保存日志、制品和基线。可一次配置 `XIAOYUYIN_RELEASE_HOME` 指向可写短路径。固定 Piik 优先使用项目已有的 `integrations/piik/.deps/upstream`；首次安装缺少的依赖需要联网。Windows SDK 通过磁盘上的头文件、库和编译器探测。过期 30 天的阶段缓存、差分缓存和托管临时目录在后续构建时清理，正式发布记录单独保存。

本地失败后修复报错并重跑同一命令。SSH 在生产切换期间中断时，先按输出的事务名检查回执；锁被占用时等待原进程结束。需要撤回时使用同一事务的回滚入口。

```powershell
npm run release -- plan
npm run release -- inspect --journal <事务名>
npm run release -- rollback --journal <事务名>
```

离线本地构建可用 `npm run release -- build --baseline <生产状态.json>`。全量测试、浏览器回归、网关场景和故障模拟均为独立开发命令，按具体改动或排查需要运行。功能、UI 和使用体验由维护者日常使用验收。

## 范围与版本

| 组件 | 常见改动 | 路径与验证 |
| --- | --- | --- |
| 网页 | 页面、样式、浏览器集成、启动资源 | 网页差分、静态资源摘要 |
| Node | HTTP、Socket.IO、聊天及网关 | Node 差分、进程健康与构建号 |
| 原生媒体服务 | Go、媒体进程配置、服务依赖 | Linux 服务端 TAR、文件摘要与服务健康 |
| Windows | Electron、内嵌采集、Windows 安装器 | 安装器、blockmap、更新清单及公网下载读回 |

依赖变化或首次建立服务端基线时选择完整服务端。共享构建或上游协议来源变化时扩展到受影响的组件。网页差分可能需重启 Node 来重新装载模板和资源。Node 进程的健康检查 build ID 记录运行切换，独立组件字段记录实际产物来源。默认范围以各组件部署提交分别计算 Git 差异。来源不明时优先使用线上文件摘要或重新构建受影响组件；历史安装包的下载源提供已发布版本下限。版本号为每组件独立递增的发布元数据，Windows 同时写入安装包。候选进入切换前在站点锁内保留版本号。已保留的版本即使撤回也不得复用，已安装客户端通过更高版本接收修复。根包版本的显式上调进入完整服务端发布。修改 SFU、RNNoise 或品牌图标构建输入时，随源代码提交对应的生成产物。旧版本仍使用原有 PM2 名称、应用 ID、Windows 配置目录及 `https://voice.eliyork.com/downloads/windows/` 更新源。新包装 ZIP/TAR 使用 `xiaoyuyin`，安装器仍使用既有下载文件名。

修改握手、数据格式、网关、更新源或持久化模型时，应审查与仍在使用的网页和 Windows 版本的双向兼容性，并补足相关测试。向后不兼容的协议变更必须提高 `scripts/release-compatibility.json` 的 `protocolEpoch`；统一常规入口会拒绝不一致的 epoch。不可逆数据迁移需要单独安排。旧客户端是否能继续访问同一网站，不能以安装器已上传代替验证。

## 切换、回执与回滚

生产侧在站点锁内复核生产快照，先完成所有候选预检，再依次切换服务端和 Windows 下载源。服务端检查本地和公网健康及媒体就绪。Windows 先发布安装器和 blockmap、验证公网 Range 下载，再切换 `latest.yml`。差分和完整服务端使用现有备份机制。整体失败按相反顺序回滚已开始切换的组件。

生产 `voice-build-manifest.json` 记录实际文件 SHA256、各组件版本及来源提交、关联产物摘要。主日志为私有发布目录中的 `result.json` 和 `operations.log`，各候选和切换回执保存在对应备份目录。若 SSH 中断，先执行 `inspect --journal`。切换子进程持有同一站点锁，锁释放前不能启动另一次切换或回滚。回执为 `activating`、`rolling-back` 或 `rollback-failed` 时，用同目录的 `rollback` 恢复或续跑，完成回滚后读回原清单、更新源和 Node 构建。仅在预检阶段中断时，`rollback` 会记录未发生切换。已成功的发布只在仍是当前生产版本且清单、更新源未漂移时可整体回滚。

撤回 Windows 更新会恢复公开 feed，保留已写入的版本化安装文件。已经安装新版本的客户端不会自动降级。保持协议向后兼容，并通过更高版本发布客户端修复。回滚不恢复生产聊天数据或覆盖 `.env`。

备份可能包含 PM2 环境、Nginx/TLS 快照和聊天数据。备份、日志及凭据留在授权环境，运维汇报只记录版本、时间、状态、备份位置和健康结果。候选只使用回环监听和独立数据路径。正式激活要求干净来源和通过预检的同一候选摘要。依赖变化时在候选目录独立安装，再于同一文件系统交换依赖目录。

## 底层入口与基础 ZIP

底层部署工具仅用于独立维护或历史恢复。新版本底层工具使用与统一发布相同的站点锁，单独上传需连同 `xiaoyuyin_release.py`。历史备份继续使用其自带的回滚脚本。旧脚本若没有锁，须在统一发布窗口之外按同一个锁文件串行执行，并先检查是否存在中断待恢复的统一发布。日常发布和回滚均使用统一入口。

基础服务 ZIP 仍可在根目录先运行 `npm test`，再运行 `npm run package:release`。该 ZIP 接受当前工作区，作为基础服务测试或历史恢复候选，产物位于 `release/`。宝塔基础脚本兼容新旧 ZIP 文件名。正式服务端包使用 `npm run package:server -- --release`，旧 npm 命令保留别名。

```sh
export PATH=/www/server/nodejs/v24.15.0/bin:$PATH
pm2 status
curl -fsS https://voice.eliyork.com/healthz
curl -fsS https://voice.eliyork.com/readyz
ss -lntup
```

## TURN 配置

TURN 默认关闭。配置使用生产 `.env` 及当前 `.env.example` 中的 `TURN_*` 设置。启用前验证短期凭据、容量配额和带宽，并通过独立实机验证受限网络。既有操作记录见 [历史发布记录](../rubbish/docs/RELEASE.md#可选-turn-中继)。

相关文档包括 [生产架构](ARCHITECTURE.md)、[Windows 客户端](WINDOWS-CLIENT.md)、[实机验收](RELEASE-ACCEPTANCE.md) 和 [版本记录](RELEASE.md)。

Windows 客户端打包前，在 `desktop/windows/release-history.json` 顶部填写与新客户端版本对应的实际改进。核对用户文案后走既有发布入口。打包会校验版本，并将本版说明写入更新源。
