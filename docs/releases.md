# 构建与发版

唯一版本来源是 Git tag `vX.Y.Z`，构建时注入程序及 manifest。package.json
不维护服务器版本，恢复点的 `recovery_version` 是数据协议，不是程序版本。

将已审阅代码推到主分支，再用 `git tag vX.Y.Z`、`git push origin vX.Y.Z`
创建并推送 tag。**Release 由工作流自动创建。** 页面显示 `on: push` 是指
版本标签的 push，普通分支 push 不触发发版。tag push 触发 Release workflow：

1. 检查 tag 与测试提交相同、工作树干净。
2. Worker 测试、Go 测试/vet、源码审计；构建固定版本运行包。
3. 使用包内 restic 做真实临时仓库恢复测试。
4. 创建草稿，上传并下载比对附件；全部通过后自动发布。

本地发版回归也应以普通用户运行，与 CI 的权限一致。仅用 root 跑通不能替代
普通用户验证，否则可能掩盖只读文件等权限错误。测试只使用临时仓库与数据库。

Checks workflow 运行于 PR 与手动触发；普通分支 push 不重复运行 Checks。
Release 自带完整检查。需要重试发布时重跑失败 job，或手动选择已有 tag。
同 tag 已有附件必须逐字节一致，否则失败；不覆盖附件，不把公开 Release
改回草稿。也支持在 GitHub 网页上创建 tag 并发布 Release：工作流会校验已有
附件，只上传缺失附件，全部验证后生成标题和说明。中断后可重跑失败的 publish
job，无需删除 Release 或重建 tag。若附件内容冲突，修复应使用新 tag。

新正式版包含以下公开附件。

| 附件 | 内容 |
| --- | --- |
| `matrix-admin-linux-amd64.tar.gz` | matrix-admin、restic、manifest.json、AGENT.md、LICENSE、THIRD-PARTY.md |
| `SHA256SUMS` | 压缩包、AGENT.md 与 manifest.json 的 SHA256 |
| `manifest.json` | 与包内逐字节相同的版本、协议与文件清单，供管理端发现可升级版本 |
| `AGENT.md` | 服务器 Agent 的同版本部署/恢复说明 |
| `runtime-catalog.json` | 当前正式版和最多四个较早正式版的原始清单与校验和 |

发布任务用 `scripts/runtime-catalog.mjs` 生成目录。只有发布任务通过已授权的 `gh` 读取历史 Release 并上传附件。管理端查版本时直接读取公开的静态文件，无需调用 GitHub API。目录包含固定标签、原始 `manifest.json` 和 `SHA256SUMS`，发布脚本和 Worker 使用同一套校验。VPS 安装时仍从固定标签下载运行包，核对包的校验和及包内清单的 SHA-256。

`v0.4.6` 及之前的附件保持原样。`worker/legacy-releases.json` 保存了生成器从 `v0.4.6`、`v0.4.5`、`v0.4.4`、`v0.4.2` 和 `v0.4.1` 得到的目录。仅当公开的 latest 跳转命中其中的标签时，才读取该版本及更早的条目。跳转失败或新版本目录异常时，检查会明确报错，不会把旧目录当成最新版本。

GitHub 自动生成的源码下载链接不属于服务器运行依赖。Release 描述由 tag 间
提交记录自动生成，直接提交也会列出，不需要用户写发布说明。

开发者可用 `go run ./tools/release build --tag vX.Y.Z` 本地构建已打 tag 的
干净源码。`--restic /path/to/restic` 可使用本地依赖，但仍验证 lock 中的哈希。
`--dev` 仅用于未提交源码的隔离验证，产物不得发布。

升级读取新包的 manifest 和当前实例身份，原子安装到 `releases/X.Y.Z`。
先 fence，再用新包执行 `upgrade --from <新包> --apply`；完成后检查并 resume。
运行代码只安装一份，数据 generations 不包含程序。详见 [AGENT.md](AGENT.md)。

仓库中的 `tools/release` 和 `scripts/publish-release.sh` 是开发/CI 工具，
不会进入运行包。VPS 不安装 Go、Node、Git 或执行发布脚本。

管理端从上次校验时间起缓存公开 Release 目录一小时。手动「检查版本」会跳过页面和 R2 的缓存，重新校验并更新目录。升级只接受高于当前运行版本的正式版，未完成的安装仍需选择原版本继续。
发现版本不触发安装。缺少独立 manifest.json 的旧 Release 不改写附件；首次升级由
Agent 使用完整新运行包完成，之后可从 UI 升级。
