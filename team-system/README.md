# Sonetto 开发小组实验系统

## 真实网关验收

本轮使用 Focus Summary CLI。用户输入由操作员用合成学习数据和三条自然语言要求模拟。真实模型通过原配置的香港网关分别运行 Sonetto、gura、helper、developer、reviewer。Paperclip 使用固定角色和本地 Process 身份，工程范围由沙箱和可用工具约束到 `focus_summary.py`。Reviewer 对候选文件做黑盒验收，集成器在目标仓再次检查后发布 Git 标签。

- Windows 任务分支 `codex/sonetto-project-management-20261125` 独立于各产品分支。用私有 `GURA948/sonetto-runtime` 同步冻结提交。
- 香港工作树 `/home/user/Codex/Sonetto/dev-github/worktrees/project-management-real-20261125`。既有 `upstream` 源码和依赖按连接复用。Paperclip 端口 33120，独立嵌入数据库端口 54331。真实模型入口从服务器原文件读取网关配置与凭据。项目、员工会话和试验记录位于 `environments/teams/project-real`。
- DSH 0.2.2-rc.3、Paperclip 0.3.1、Python 3.10+、Node 24 与已有 Bubblewrap 二进制。DSH 不提供任意执行工具。模型编写的 CLI 仅由 Bubblewrap 在隔离的 PID、网络与挂载命名空间执行。检查使用合成输入并限制进程时间、内存和文件输出。

```sh
export TEAM_GROUP=project-real TEAM_PORT=33120 TEAM_PG_PORT=54331
umask 077
python3 -B team-system/live_project.py launch
# 使用上一命令输出的 PROJECT_KEY。首版交付完成后开始后续验收。
python3 -B team-system/live_verify.py PROJECT_KEY --restart
python3 -B team-system/live_project.py advance PROJECT_KEY day
python3 -B team-system/live_project.py archive-session PROJECT_KEY
python3 -B team-system/live_project.py advance PROJECT_KEY topic
python3 -B team-system/live_verify.py PROJECT_KEY
```

`--restart` 先核对本组没有活跃尝试，再重启 `sonetto-project-management-real-20261125.service` 并比较状态。新建同名隔离单元时，从冻结工作树以 `systemd-run --user` 启动 `team-system/start.sh`，设置三个 `TEAM_*` 变量。端口或组名占用时保留现场，先协调运行者。

```sh
systemd-run --user --unit=sonetto-project-management-real-20261125 \
  --property=WorkingDirectory="$PWD" --setenv=TEAM_GROUP=project-real \
  --setenv=TEAM_PORT=33120 --setenv=TEAM_PG_PORT=54331 ./team-system/start.sh
```

`advance` 可回读已完成的发布。工作项失败时先用 Paperclip 查当次 run ID、会话日志和工作树，核对原尝试已停止再切换冻结候选。普通失败从工作项 Retry 恢复。Legacy Process 有结果待核对的恢复保护时，先通过原恢复记录提交停止、已有文件和 Git 状态的证据。本次日期筛选的 Reviewer 在工具执行前收到已知 cwd 错误，`retry-review PROJECT_KEY day` 保留原待审记录，通过独立复核项重新核对冻结 SHA。工具日志和会话留在服务器组目录。原会话缺失演练将目录移入 `session-archives`，`events.jsonl` 记录原路径和留档路径。只在组静默且重新启用该员工的明确恢复流程中移回。已发布后员工接手用独立工作树，旧发布与旧会话可继续审计。

回退时停止本组单元，保持 `environments/teams/project-real` 和合成项目 Git 不动。重新验证选定的私有分支 SHA 时使用新实验状态，除非明确要在原路径恢复这一组。产品如何接入见 [接入计划](../RESEARCH-PROJECT-MANAGEMENT-20261125.md)。历史门户实验继续沿以下流程。

### 原生审查退回复验

使用独立试验工作树和 `project-rework` 数据组。Paperclip 使用 33121，数据库使用 54332。沿用原网关和同一套 Sonetto、gura、helper、developer、reviewer 接口。复验脚本在首个已通过本地检查的开发者草稿中注入一个 CSV BOM 解码缺陷。注入后由独立 Reviewer 执行模型检查并提交决定。正常工作组使用原启动入口。

```sh
export TEAM_GROUP=project-rework TEAM_PORT=33121 TEAM_PG_PORT=54332
umask 077
systemd-run --user --unit=sonetto-project-management-rework-20261125 \
  --property=WorkingDirectory="$PWD" --setenv=TEAM_GROUP=project-rework \
  --setenv=TEAM_PORT=33121 --setenv=TEAM_PG_PORT=54332 ./team-system/start.sh
# 在该实例健康后运行
python3 -B team-system/rework_trial.py launch
python3 -B team-system/rework_trial.py verify PROJECT_KEY
```

若等待过程超时，先从 Paperclip 和原运行回执核对执行状态，再用 `live_project.py advance PROJECT_KEY initial` 等候同一项目完成。发布前对冻结候选验证，并再次核对目标分支基线。验证失败时应保持主引用和发布标签。

### 自定义 gura 子智能体

使用独立工作树和 `project-roles` 数据组，Paperclip 33122、角色设置 33123、嵌入 PostgreSQL 54333。角色限定在建好 gura 的项目内。配置包括显示名称、稳定代号、使用场景、角色指令、工具模板和网关模型。工具模板沿用项目原权限。只读分析可读取和检查项目文件并发同伴消息。实现只能修改已授权的单个源码文件。独立验收只操作冻结候选并提交决定。

```sh
export TEAM_GROUP=project-roles TEAM_PORT=33122 TEAM_PG_PORT=54333
umask 077
systemd-run --user --unit=sonetto-project-management-roles-20261125 \
  --property=WorkingDirectory="$PWD" --setenv=TEAM_GROUP=project-roles \
  --setenv=TEAM_PORT=33122 --setenv=TEAM_PG_PORT=54333 ./team-system/start.sh
systemd-run --user --unit=sonetto-project-role-settings-20261125 \
  --property=WorkingDirectory="$PWD" --setenv=TEAM_GROUP=project-roles \
  --setenv=TEAM_PORT=33122 /usr/bin/python3 -uB ./team-system/roles_web.py
# 初次嵌入数据库迁移完且 Paperclip /api/health 已就绪后建立一个实验项目。
python3 -B team-system/live_project.py prepare
```

Windows 用 `ssh -N -L 127.0.0.1:33123:127.0.0.1:33123 hk` 后访问 `http://127.0.0.1:33123/`。选项目、填写配置并点「创建角色」。新角色出现于同一 Paperclip 公司的 gura 下属。相同代号和配置重复提交读回原员工。首次派工在香港用 `python3 -B team-system/live_project.py advance PROJECT_KEY initial`。已有项目的追加需求沿用 `advance PROJECT_KEY day` 等原入口，优先保留可继续工作的原实现者。停用实验时停止本段两个独立用户单元，保留 `environments/teams/project-roles` 以恢复角色、任务和会话。

### 正式后端接入联验

H 可调用独立 `project-product` 的服务端 JSON 适配。接口、身份映射、批准与发布条件、香港配置及运行证据见 [Sonetto 与 Paperclip 联验接口](PRODUCT-INTEGRATION.md)。

## 历史门户演示

这是附件门户的可重复端到端运行。Sonetto 把项目路由到配置的小组。gura 请求装配 helper、developer、reviewer，再用自己的 Paperclip 运行身份创建依赖工作项。Paperclip 原生 Process 启动组内员工。员工入口装配本机 DSH 0.2.2-rc.3 和实验化的 `worker.yml`。工作项、认领、审查决定和对话回写均进入 Paperclip。代码和发布证据在 Git。

## 启动

当前实验目录已包含依赖。启动需 Python 3.10+ 和 PyYAML、Node 24、pnpm、Git、OpenSSL、DSH 0.2.2-rc.3、指定的本机 Harness 与两份交接配置。Paperclip 基线是 `0731cd3afc8b00790a987b666b22090c47c9550f`。新机器先复用该版本依赖锁，在 `upstream/paperclip` 内安装冻结依赖，构建内部 SDK 和 UI。首轮记录了当前机复用缓存以及跳过缺失可选 CLI 安装脚本的过程。内置 PostgreSQL 需保留包的原生二进制和链接。

```sh
# 前台启动，默认独立状态在 environments/teams/portal
./team-system/start.sh

# 等 /api/health 可用后，在另一终端执行
./team-system/run-demo.sh
```

默认 Paperclip UI 和 API 在 `http://127.0.0.1:33117`。演示打印项目键和证据路径。若需要分别验收或排障，可以运行：

```sh
python3 team-system/team.py launch
python3 team-system/team.py finish PROJECT_KEY
python3 team-system/team.py repair PROJECT_KEY
python3 team-system/verify.py PROJECT_KEY
python3 -B team-system/portal_app.py environments/teams/portal/projects/PROJECT_KEY/repository
```

最后一个命令展示当前发布的门户，使用本地演示账户。查询 `report` 与 `STRASSE`。Paperclip 是本机受信实验实例，服务只绑定回环。演示提供隔离 fixture 和固定本地模型响应。工具执行、代码变更、状态流转和审查均实际运行。自然语言自主开发、真实模型和生产沙箱尚待验证。

### 再部署一组

使用唯一 `TEAM_GROUP` 和 `TEAM_PORT`。优先为每组在同一 PostgreSQL 服务上创建独立数据库和普通账号，启动时传入该组的 `TEAM_DATABASE_URL`。不要把多个组指向同一个数据库。需要完全独立的单机实验，可以用独立的 `TEAM_PG_PORT` 启动嵌入数据库。每组的 JWT、日志、数据库、工作区和员工会话分别落盘，Paperclip 源码和 Node 依赖共用。启动演示与验证命令也要带上相同的组名和端口。

```sh
TEAM_GROUP=second TEAM_PORT=33118 TEAM_PG_PORT=54330 ./team-system/start.sh
TEAM_GROUP=second TEAM_PORT=33118 ./team-system/run-demo.sh
```

### 备份迁移

完成当前组执行并保持静默后执行 `python3 team-system/export.py PROJECT_KEY`。它调用 Paperclip 的数据库备份 API，生成带 SHA-256 的私有归档，内有 SQL、运行回执、Git 工作树、员工会话和恢复所需的本组密钥。归档写在被 Git 忽略的 `environments/teams/<组>/exports/`。只通过组操作员可访问的通道传送。恢复应使用空数据库、同一 Paperclip 版本和相同的绝对工作区路径，DSH 会话恢复依赖原 cwd。对照归档清单、任务状态、发布 SHA 与会话，核对后再切换服务。

### 已验收项目

最终主场景的项目键为 `9f2204bc-522e-42d5-a4f4-a8ee0fb06058`。查询工作台时使用 Paperclip 项目 ID `390cd0dd-c5a6-41f5-baf5-292952076914`。修复版 Git 标签为 `v1.0.1`。若再次运行演示，会创建新的隔离项目和会话。

本轮还单独演练了原会话文件不可用。gura 保留原发布和负责人记录，安排本组另一名员工接手，经相同审查和发布规则交付。当前缺失检测依据是本地会话文件是否存在。文件损坏与跨机器自动接管仍需验证。
