# 同步官方 Telegram 镜像到 GHCR

当 VPS 不能从 `dock.mau.dev` 拉取镜像时，可以让 GitHub Actions 复制官方镜像到本项目账号的 GHCR。源地址固定为 `dock.mau.dev/mautrix/telegram`；目标为 `ghcr.io/<仓库所有者>/matrix-telegram`。不构建桥程序、不修改官方镜像，也不读取 VPS 的镜像、配置或登录数据。

默认分支的工作流每天 03:21 UTC（北京时间 11:21）查询 `mautrix/telegram` 最新稳定 Release，将对应的官方镜像同步到 GHCR。已有相同摘要时跳过上传，仍验证匿名访问。普通 push、PR 和发布 Matrix Admin Release 都不会触发镜像同步。

同步只更新可选版本。安装需要管理员在[版本与配置](operations.md#升级-telegram-bridge)中确认。Worker 和实例使用固定公开仓库 `ghcr.io/xiao0yy/matrix-telegram`，只接受 `v主版本.次版本.修订号-sha256-完整摘要` 标签。目录忽略预发布版和同版本对应多个摘要的标签，已识别当前版本时只列出更新版本。

## 手动同步指定版本

1. 将代码 push 到 Gitea，等待镜像同步到 GitHub 的默认分支。
2. GitHub → Actions → **Mirror Telegram image** → **Run workflow**。
3. `version` 默认 `v0.2610.0`，是官方 Git tag。`expected_digest` 首次发现可以留空；已知道上游 digest 时填写完整 `sha256:...`，不匹配就停止。镜像版本以官方实际发布的 tag 为准，脚本不会猜其他 tag 或退到 latest。
4. 运行结果显示官方来源 digest、GHCR 固定下载地址、匿名访问验证结果。完整记录也保存在 `telegram-mirror-<run>-<attempt>` artifact 的 `mirror.json` 中。

工作流使用 GitHub 自带的 `GITHUB_TOKEN`，权限为 `contents: read`、`packages: write`。不需要创建 PAT，也不需要在 VPS 放置发布凭据。

GHCR 新 package 默认可能是 Private。若摘要提示匿名访问未验证，进入账号的 Packages → matrix-telegram → Package settings → Change visibility，设为 **Public**；然后使用报告中的 digest 重跑工作流。只有匿名验证通过，才满足新 VPS 不填写镜像仓库凭据的要求。源码仓库的公开状态不代表 package 已公开。

## 固定内容与重试

工作流先读取版本 manifest，计算 SHA-256 并核对可选的预期摘要，检查 Linux amd64 配置，然后只使用这个固定 digest 复制。使用 `skopeo copy --all --preserve-digests` 保留所有源平台及原始 manifest；不转换格式或修改标签元数据。

目标 tag 包含版本和完整 SHA-256，例如 `v0.2610.0-sha256-<64位摘要>`，不写入可移动的 latest 或短版本 tag。同版本上游内容变化时会得到另一个目标 tag；旧副本保留。部署与恢复使用报告里的 `ghcr.io/...@sha256:...`，不按版本 tag 猜测。

复制完成后分别检查认证访问的 manifest、匿名访问的 manifest 和 Linux amd64 config。匿名检查不完整下载镜像层；首次 VPS 接入仍需真实拉取并验证镜像运行。源站权限/地区限制、网络错误、摘要不符均会停止，不会改用本地自制镜像作为隐式回退。

GitHub 执行机器能否访问源站需要实际运行确认。若源站认证入口也返回 HTTP 451，报告任务失败，保留日志；不把 workflow 代码检查通过当作镜像发布成功。

## 接入生产

管理端支持 Linux amd64、单个 `telegram` 服务、`telegram-bridge` 容器、`restart: "no"` 和 `./data:/data` 绑定。Compose 需直接且唯一地引用当前镜像的完整摘要。任务会对比 Compose 解析结果，只允许镜像引用变化。

隔离试运行通过 Docker 日志识别 Matrix 连接器、状态表检查或迁移，以及 HTTP 监听。请保留标准输出的 INFO 日志，支持 JSON 和官方默认的彩色文本。迁移后会用新容器再次打开同一份副本，反复迁移或容器意外退出都会阻止停机。试运行不验证真实消息投递。

自制镜像可能有不同的入口、用户和权限。切换到官方镜像前，请另外核对媒体转换、导入工具和自定义配置的兼容性。

参考：[官方 Docker 部署](https://docs.mau.fi/bridges/general/docker-setup.html?bridge=telegram)、[GHCR 发布与权限](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry)、[Skopeo copy](https://github.com/containers/skopeo/blob/main/docs/skopeo-copy.1.md)。
