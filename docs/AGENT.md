# Matrix Admin：实例部署与管理

这是服务器 Agent 的执行说明。使用与本文件同一 Release 的 Linux amd64
运行包，不克隆源码，不执行仓库中的脚本。服务器端所有工作由
`matrix-admin` 完成；同目录 `restic` 是校验过的备份依赖。

## 先检查，再安装

1. 默认根目录 `/opt/matrix`。先查看 `agent/pending-prepare.json`、`agent/runtime.json`、
   `deploy/control/local.json`、`deploy/control/state/journal.json`。
   有实例记录就保留其身份、epoch、数据和未完成操作；不得重新初始化。
2. Agent 自行检查 Linux amd64、systemd、Docker Engine 与 Compose 插件、
   nginx（含 auth_request 模块）、SQLite CLI，以及足够的磁盘空间。
   缺什么安装什么；不要因为找不到默认路径而重复安装。
   程序不安装系统包，也不需要 Go、Node、Git、Python、jq 或运行时 Shell 脚本。
3. 从固定的 GitHub Release 下载 `matrix-admin-linux-amd64.tar.gz` 和
   `SHA256SUMS`。首次可先解析 latest 得到固定 tag，随后全部从该 tag 下载。
   用系统 SHA256 工具校验附件，解压至私密临时目录，执行
   `./matrix-admin verify --from <解压目录>` 和 `./matrix-admin version`。
   后续已有程序可用 `matrix-admin download --version X.Y.Z --output <新目录>`。
   必须保留整个运行包；不能只复制程序而丢失 manifest 或 restic。
4. 唯一用户输入是 `/opt/matrix/config/s3.env`，权限 600。由
   `./matrix-admin config-example` 获取模板，用户填写 R2 endpoint、region
   (`auto`)、bucket、访问凭据和已有 `CLUSTER_ID`。不要新造 cluster ID，
   不索取 B2 凭据或 RESTIC_PASSWORD，它们从私密 R2 配置记录取得。

## 本机路径记录

默认 nginx 主配置 `/etc/nginx/nginx.conf`、HTTP include 目录
`/etc/nginx/conf.d`、systemd unit 目录 `/etc/systemd/system`。
如本机不同，Agent 先写 `/opt/matrix/agent/host.json`（权限 600），例如：

```json
{
  "schema": 1,
  "root": "/opt/matrix",
  "docker": "/usr/bin/docker",
  "sqlite": "/usr/bin/sqlite3",
  "nginx": "/usr/sbin/nginx",
  "systemctl": "/usr/bin/systemctl",
  "nginx_config": "/etc/nginx/nginx.conf",
  "nginx_directory": "/etc/nginx/conf.d",
  "nginx_service": "nginx",
  "systemd_directory": "/etc/systemd/system",
  "runtime_directory": "/run/matrix-control"
}
```

可以只写需要覆盖的字段；root 必须与 `--root` 相同。Controller runtime
固定为 `/run/matrix-control`。nginx_directory 必须已被主配置在 http 层引用。
程序用 argv 调用依赖，配置值不能写命令或 Shell 表达式。

## 新实例只准备 standby

在解压目录，以 root 运行：

```text
./matrix-admin doctor
./matrix-admin prepare --preflight
./matrix-admin prepare
./matrix-admin status
```

默认 `--root /opt/matrix`。prepare 只读取 R2 控制信息与配置胶囊，安装本版本
到 `releases/X.Y.Z`，保存随机实例 ID，准备 nginx 守卫、controller 和轮询任务。
**不会下载 B2 数据、启动业务容器或开启备份任务。** 不需要用户提供 SSH。

若 `agent/pending-prepare.json` 存在，说明首次准备尚未完成：使用其中记录的同一
运行包和本机路径重跑 `prepare`，续完原实例，不运行第二次身份初始化。
`doctor` 会显示 PREPARING。修复报告的依赖问题后重试，不删除 journal 或 pending 文件。
配置内容被改动、实例已有数据绑定时会停止并指出原因，不能通过清空目录强行绕过。

把实例 ID、主机显示名与管理界面中的实例对应起来。常规切换由用户在管理界面
显式发起；旧实例冻结写入并完成最终备份后，新实例才恢复、验证、接管。
`matrix-admin handover` 与 systemd 定时器使用相同逻辑。

## 日常操作

所有命令来自 `agent/runtime.json` 指向的同一个版本目录：

| 命令 | 行为 |
| --- | --- |
| `preflight` | 检查最新恢复点可读性、磁盘容量、固定镜像及备用 nginx，写入有效期 10 分钟的预检报告 |
| `handover-pause --instance <ID>` / `handover-continue --instance <ID>` | 暂停/继续原有切换，保留已完成步骤 |
| `status` / `doctor` | 查询实例状态 / 检查依赖 |
| `backup` / `backup --full` | 当前授权 owner 备份；后者完整回读校验 |
| `restore` | 恢复最新已提交恢复点到隔离 generation，不上线 |
| `restore --point <完整快照ID> --sha256 <恢复点哈希>` | 恢复明确指定的不可变恢复点 |
| `fence --instance <ID>` | 关闭入口并停止写者 |
| `resume --instance <ID> --epoch <N>` | 在当前授权仍有效时显式恢复并开启备份 |
| `source-resume --operation <ID> --instance <ID> --epoch <N>` | 归属未释放时先暂停并停止交接任务，再恢复旧 owner；不删除数据 |
| `upgrade --from <新运行包目录>` | 检查代码升级条件 |
| `upgrade --from <新运行包目录> --apply` | 更新本机运行程序与 units，保留身份、日志与数据 |

CLI 的 `control`、`mailbox`、`tasks` 是同一个程序的内部 systemd 入口。
不要从源码目录执行替代脚本。故障日志在 `agent/logs` 和
`deploy/control/state/{final,handover}`，可能包含敏感信息，只摘录必要错误。

## 代码升级

先验证完整新运行包。显式 fence，确认 blocked、不再 serving，且无进行中的
交接/最终备份，再用**新包里的程序**执行 upgrade --apply。
成功后读取 status，确认原实例 ID、epoch 与目录保留。只有当前 owner 才显式 resume；
standby 和 RETIRED 旧机升级后保持停用，等待用户发起新的交接，不执行 resume。
中断时保留 `agent/pending-update.json`，用同一新版本重试；不要重建身份、
手改 journal 或回滚已经可能写入的数据。旧运行目录保留供诊断，units 只引用
一个生效版本。0.1.x 的旧脚本不再被新 units 调用。

## 数据与安全边界

- R2：控制状态、实例报告、配置胶囊、恢复点索引、B2 仓库凭据与密码。
- B2：restic 数据库快照；媒体仍由 Tuwunel 原生 S3 保存，不重复备份。
- 新程序直接读取明确支持的 recovery v2，不下载/执行快照生产者的旧程序。
- 日常是两个数据库各自一致的在线快照；切换先停止全部写者。备份程序完成
  增量备份并返回 `backup_ready`；恢复程序准备好目标数据后返回 `restore_ready`。
  集群只核对就绪凭据的操作、恢复点、目录与归属，不额外下载、扫描或验证数据库。
  完整回读是显式维护任务，不是交接前置条件。
- STARTING 后的数据可能已写入，失败时只修复当前 generation，不能再次覆盖恢复。
- 强制接管须人工确认所有可能写入的旧实例已在 VPS 平台关机或完全隔离，
  选择固定恢复点并接受后续数据损失。控制器 CAS 获取新 epoch 后才恢复；
  心跳过期、改 DNS 均不能替代隔离，不要手改 owner。
- 清理必须先生成计划再确认执行；保护 latest、交接恢复点和运行中演练的恢复点。
  远端回收须停用当前 owner，本地旧数据仅在替代实例确已上线后清理。
- 读 R2 私密命名空间即有恢复数据的能力，凭据不能写入日志或公开仓库。

若失败，请报告命令、退出码、操作 ID、阶段和脱敏错误；原样保留实例、
恢复点及工作目录，先定位原因再继续。不要以“重新跑全部恢复”代替故障修复。

## 管理端与新版本

`prepare` 同时安装 mailbox、handover、tasks 定时器。standby 不自动下载数据库、
接管或安装新版本。mailbox 报告 `management_protocol: 1` 和支持的 actions 后，
管理端才开放新增维护功能。已安装旧版本时，由 Agent 用新包完成一次升级即可。
公网 IPv4 优先探测本机唯一公网接口，否则查询 Cloudflare trace；多个候选时要求
人工选择。该地址只用于识别和 DNS 建议，不证明入站可达；界面人工填写优先。

远程任务通过 R2 提交，实例独立执行，关闭网页不影响任务。任务为 INTERRUPTED
时不会自动重放；先查看记录再重试同一任务。取消只终止后续步骤，不撤销已写入的
owner、已停用服务或已删除数据。安装运行程序的关键阶段不可中途取消。

`upgrade-bridge` 和 `upgrade-tuwunel` 由管理端发起，仅在线归属实例可执行。
Tuwunel 升级需要 Docker CLI 和守护进程能访问 GHCR，备份分区需额外容纳
完整 RocksDB 检查点副本和 1 GiB 余量。控制状态为 `MAINTENANCE` 时，
按 `operation.mode` 保留本机记录，排查后从任务记录重试同一任务。

| 模式 | 本机记录 |
| --- | --- |
| `bridge-upgrade` | `state/bridge/<任务 ID>.json` |
| `tuwunel-upgrade` | `state/tuwunel/<任务 ID>.json` |

不要用存储维护恢复、手动启动容器或直接降级镜像。上线后检查新恢复点及
Telegram 与 Matrix 的双向投递。

详细 UI 操作、失败恢复与安全边界见同仓库 docs/operations.md。故障时 Agent 可
从此固定 Release 的公开源码页读取文档，**无需克隆仓库或执行源码脚本**。

## 大库交接与中断处理

计划切换要求两端上报 `handover_receipt_schema: 2`，升级后重新执行目标预检。
源机只做冻结增量备份与远端清单核对；目标用 restic 恢复，收到恢复就绪凭据后启动服务。
常规切换不执行完整回读、重复哈希、SQLite 全库检查或隔离启动演练。
`backup --full` 显式完整回读及检查内容；`restore`/UI 恢复演练还会隔离试启动数据库。
源机工作目录须和数据库在同一文件系统，硬链接失败时不自动复制整库。

交接错误会持久暂停；先检查错误，再显式 `handover-continue`。相同操作继续时复用
固定恢复目录与已下载内容，不手动删除缓存重跑。已经绑定或开始写入的 generation
禁止重放恢复覆盖。旧版留下的全量副本或未识别目录须人工审阅，不自动采用或删除。
完整回读/恢复演练有实际下载与磁盘成本，不能把它们当作交接的隐含前置任务。

## 备份临时空间

`matrix-tasks.timer` 同时负责回收已登记的备份临时副本，升级后使用同一程序自动生效。
普通备份首次失败后保留 24 小时供续跑，重复失败不延长时间。普通校验与完整回读可各暂存一份，任一发布成功或到期后一起回收。
本次若为续传，总览会标明并沿用先前打包的配置。更改 Telegram Compose 后核对配置打包时间，必要时等续传完成再发起一次备份。
交接副本在交接仍有效时保留，撤销生效或原 epoch 失效后回收；成功备份立即回收。
强杀后靠 `workspace.json` 补做清理；备份子进程继承 `readers.lock`，退出前阻止回收和新备份。
该锁只通过关闭文件描述符释放，不可手动 unlink 或强制解锁；异步检查点未结束也会阻止删除并上报。
检查 `agent/backup-cleanup.json` 或 UI 的「空间回收 → 备份临时文件」查看具体原因。
生产数据库、恢复 generation、远端备份仍使用原有的审阅清理流程；未登记目录不得按名字猜测删除。
