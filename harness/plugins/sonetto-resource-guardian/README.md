# Sonetto Resource Guardian（`@deepseek-ai/dsh-sonetto-resource-guardian`）

面向 Sonetto DSH 宿主（0.2.2-rc.5 原生 Cordis 插件）的只读资源检查、纯准入判定、有界诊断和仅预览的清理候选列表。没有定时器、数据库或后台服务；不杀进程、不暂停、不删除、不重放、不重新调度。

## 启用

`cordis.patch.yml` 只插入一条宿主级配置且 `disabled: true`。需在隔离的 `DSH_HOME` 中显式启用；未启用时不改变环境。`index.mjs` 导出 `name`、`inject: ['tools']`、`apply(ctx, config)`，通过 `@deepseek-ai/dsh-tools` 的 `defineTool` 注册 `check_resources`、`diagnose_resources`、`cleanup_resources`；工具参数为空 schema，不能指定路径或 PID。

## 设置（由宿主配置，非工具参数）

```yaml
settings:
  mounts:
    - /
  diagnose:
    directories: []
    maxEntries: 2000
    maxDepth: 4
    processLimit: 5
    processScanCap: 1024
    deadlineMs: 3000
  cleanup:
    scratchRoots: []
    protectedRoots: []
    maxCandidates: 20
    maxEntries: 50
```

可信代码（不是 YAML）可传入 `host.tasks()` 返回 `{ active, pendingRecovery }`，以及 `host.leases()` 返回账本记录；也可给出只读 `host.factsFile`（绝对路径，≤1 MiB，由 `team-system/resource_guardian.py facts` 生成，含 `tasks` 与 `leases`）。插件只读该文件，格式不符即按 unavailable/invalid 处理，不会猜测。未接入时报告 `unavailable` / `ledger-not-connected`，任务数不会补零。`cleanup.scratchRoots` 不能是卷根，否则加载即报配置错误。

## 三个工具

- `check_resources`：读取 `/proc/meminfo`、`/proc/self/mountinfo`，对每个配置挂载做 `statfs`，并在文件系统报告 inode 时附带 inode 使用率。路径存在但不是真实挂载点时返回 `not-mounted` 且不调用 `statfs`，不会拿根盘数字冒充该路径健康。非 Linux 返回 `unsupported`；数据缺失或畸形返回 `unknown`。阈值：磁盘与 inode 使用率 80/90/95%；MemAvailable 低于 MemTotal 的 20/10/5%；均按未取整比例比较。Swap 只报告，不参与准入。
- `diagnose_resources`：仅当 `decision.level === 'ok'` 时跳过（`performed: false`）。非 Linux 直接返回 `performed: false, reason: 'unsupported'`，不触碰文件系统。warn、severe、emergency、unknown 都会做有界只读诊断：只遍历操作者配置的目录（条目/深度/总时限上限，目录不得是卷根），用 `fs.opendir` 逐条消费而不是先物化整个目录，并以 `stat.dev` 拒绝跨设备/新挂载内容；目录体积字段是 `apparentBytes`（表观字节），不是可释放磁盘空间。进程榜只读取 `/proc/<pid>/status` 的 `VmRSS` kB，不解析或输出 argv、environ、cmdline、comm 和进程名。诊断开始前、每次文件 I/O 前、每条记录处理前都检查期限与取消；一旦超时或取消，剩余目录和 `/proc` 直接标为 skipped，不再发起后续 I/O。条目上限优先于更早的深度截断（`entry-cap` 覆盖 `depth-cap`）。
- `cleanup_resources`：仅预览。候选只来自可信宿主账本；每条必须显式给出 `active: false`、`recovery: 'none'`、`retained: false`、`shared: false`（`state: 'settled'`），缺失字段按不安全拒绝，而不是当成已结算。候选必须严格位于配置的 scratch 根内、不位于或包含 protected 根，且从卷根到实际路径的 `realpath` 与字面路径一致（防父路径符号链接）；候选进入 lstat 组件链检查。每条候选带稳定正面理由 `settled-private-scratch` 与账本可信尺寸 `sizeBytes`（缺失为 `null`，不递归测量、不声称释放量）。活动租约、待恢复、保留、共享、受保护、符号链接、跨根、根自身、缺失、非目录和未知身份都有稳定拒绝理由；不同记录绑定的路径相同或互相包含时，分别按 `duplicate-path` 或 `overlapping-path` 拒绝；Windows 上路径比较不区分大小写。账本记录数超过 `maxEntries` 时返回 `ledger-exceeds-preview-window` 并拒绝预览，要求宿主提供可信的完整小快照。工具的调用前后都不落盘、不删除。

## 预览契约与状态

账本必须由可信宿主提供，插件不自行推导归属。字段类型：`id`、`state`、`scratchPath` 为字符串，`state` 必须为 `settled`；`active`、`retained`、`shared` 必须是布尔 `false`（`1`、`"false"`、`null`、缺失都拒绝）；`recovery` 必须是字符串 `none`；`sizeBytes` 可选，必须是非负安全整数，否则候选尺寸为 `null`。

`cleanup_resources` 只有三种顶层 status：`preview`（已校验并给出候选/拒绝清单）、`ledger-not-connected`（未接可信账本）、`unconfirmable`（账本无效、无可信 scratch 根、记录数超过 `maxEntries` 的 `ledger-exceeds-preview-window` 等 fail-closed 情况）。候选数超过 `maxCandidates` 时返回 `preview` 且 `truncated: 'candidate-cap'`，只返回前 `maxCandidates` 条；候选数恰好等于上限且没有未返回候选时不报截断。

Windows 上资源采样与诊断明确返回 `unsupported`；预览路径校验是纯读能力，保留给经理在本机用可信夹具验证原生调用；真实 Linux 清场不在本棒范围。

## 准入判定

准入是纯函数，分两个独立维度，必须同时满足：

- 大小维度：`allowLarge` 对大型新任务放行；severe、emergency、unknown 时为 false，warn/ok 为 true。
- 类别维度：必要任务看 `allowNecessary`（始终 true）；普通非必要任务看 `allowNonEssential`（仅 emergency 为 false）。必要类不豁免大型停发：大型且必要的任务仍受 `allowLarge` 限制。

采样报告里的 `status` 只表示采样质量（`ok`/`degraded`/`unsupported`），压力等级看 `decision.level`；两者不混用。

## 已知限制

单个阻塞的内核调用（如挂在无响应文件系统上的 `lstat`、`readdir`、`statfs`）无法被强制中断。这里的“有界”指限制枚举数量、期限检查点以及超时后不再发起后续 I/O，并不宣称能强行打断已经在执行的系统调用。

## 测试

`node --test test/guardian.test.mjs`（Node 24，纯 Node，不安装 peer 依赖）。
