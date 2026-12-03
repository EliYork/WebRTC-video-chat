# 晓语音部署指南

普通的「部署晓语音的新版本」使用统一入口的 `deploy`，比较生产读回与目标 Git 提交，再发布需要更新的组件。只有涉及不可逆数据迁移、重大兼容性破坏或晓语音以外的生产变更时，需另行确认并制定切换方案。

## 入口

在 Windows 项目根目录运行。准备 Node、Python 3.11+、Git、OpenSSH、仓库既有浏览器测试环境。只有选中原生 Windows 客户端才需要 MSVC/WGC 构建工具；媒体场景需要 Go。若 Go 未加入 PATH，可用 `PIIK_GO` 指向本机的 `go.exe`。

```powershell
$env:XIAOYUYIN_SSH_HOST = 'xiaoyuyin-production'
npm run release -- plan
npm run release -- deploy
npm run release -- deploy --scope web
npm run release -- deploy --scope node
npm run release -- deploy --scope server
npm run release -- deploy --scope windows
npm run release -- build --baseline C:/private/production-status.json
npm run release -- inspect --journal xiaoyuyin-release-YYYYMMDDTHHMMSS-xxxxxxxx
npm run release -- rollback --journal xiaoyuyin-release-YYYYMMDDTHHMMSS-xxxxxxxx
```

SSH 别名由运维人员通过本机 OpenSSH 配置，使用管理现有 PM2 的账户，预先校验服务器主机密钥。统一入口将工具和待发布文件上传到 `/www/backup/voice-deploy` 的独立私有目录。本地构建用 `plan` 输出中的 `production` 对象作为离线基线，`build` 也可直接读生产基线。线上部署始终重新读回生产。

常规入口要求待发布 Git 提交已经审阅、工作区干净。需要随部署提交时，使用 `deploy --commit-message <说明> --commit-path <文件>`，按文件重复传入 `--commit-path`，显式路径必须覆盖当前全部改动。Windows 版本低于或等于线上版本且确需更新时，`deploy` 自动提交客户端版本及锁文件；独立 `build` 可用 `--commit-windows-version` 显式授权该提交。构建使用目标提交的独立工作树。输出用 `--output` 指定，默认使用本机临时目录并保留产物。

开发及发布沿用 `master`。本地 `master` 必须跟踪发布仓库的 `master`。正式构建及测试通过后，`deploy` 为准确的已构建提交创建注解 Tag，Tag 名与发布目录同名，随后用一次非强制的原子推送发布 `master` 和该 Tag。只有远端 `master` 与解引用后的 Tag 都指向构建提交，才发起生产切换。推送失败时生产保持原状态。若生产随后回滚，Git 提交和 Tag 保留。并行发布时其他提交仍可能推进远端 master，生产状态以已切换的 Tag 和回执为准。代码撤回通过 `master` 上的新 revert 或修复提交处理。

## 范围与版本

| 组件 | 常见改动 | 路径与验证 |
| --- | --- | --- |
| 网页 | 页面、样式、浏览器集成、启动资源 | `deploy-web-update.py`，网页场景、启动缓存与文件读回；Piik 浏览器集成变更增加媒体验证 |
| Node | HTTP、Socket.IO、聊天及网关 | `deploy-web-update.py`，Node 回归、候选健康及生产媒体就绪 |
| 原生媒体服务 | Go、媒体进程配置、服务依赖 | `deploy-server.py`，完整服务端 TAR，隔离 Go/Node 和网关验证 |
| Windows | Electron、内嵌采集、Windows 安装器 | `deploy-desktop-update.py`，更新器、原生场景、打包后启动、安装包与更新源验证 |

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
