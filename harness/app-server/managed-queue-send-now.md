# Windows 工作台受管队列「立即发送」V1

适用于可信配对绑定的普通 Vertin 项目任务。Native 通过当前任务的 `v4/conversation/frame` 查看 `snapshot.control.managedQueueSendNowVersion === 1`，并用 `control.queueSendNow.items` 按 `queueItemId` 定位原队列行。选中行必须有签证且尚未过期。每条签证带 `itemVersion`、`pausedBatchVersion`、`foregroundExecutionId`、`observation` 和 `expiresAt`（毫秒时间戳）。共用 `queueVersion` 在 `control.queueSendNow` 外层。旧 H 或不适用会话省略专用能力。受管路径的通用 `availability.sendQueuedNow` 保持禁用。

## 提交和查询

用现有 `v4/command` 信封发送 `type: "sendQueuedNow"`。使用原普通任务 `sessionId`、可信绑定的工作区键和路径，以及点击时的 `baseLogEpoch` 与 `baseRevision`。为这次选择生成独立于队列行 ID 的动作 UUID，并在发送前与原会话、配对身份和下列签证字段一并持久化。

| 信封 `payload` | 赋值 |
| --- | --- |
| `managedQueueSendNowVersion` | `1` |
| `queueItemId` | 所选原队列行 `queueItemId` |
| `expectedQueueVersion` | 投影外层 `queueVersion` |
| `expectedItemVersion` | 行的 `itemVersion` |
| `expectedPausedBatchVersion` | 行的 `pausedBatchVersion`，运行中为 `null` |
| `expectedForegroundExecutionId` | 行的 `foregroundExecutionId` |
| `observation` | 行的原始签证 |

G 把标记变为 H 的 `version: 1`，将原动作 UUID 用于 `POST /v1/sessions/{session}/workbench/queue-send-now-commands/{commandId}`。同一 G 会话中的重复在途请求共用提交结果。G 在写入前检查原回执，写入回包不确定时只读取同一路径。

首次回包不明确、等待退出、等待领取或窗口冷开时，由 `v4/commands/query` 查询 `{commands:[{sessionId,commandId,managedQueueSendNow}]}`。其中 `managedQueueSendNow` 是原提交 payload 去掉 `managedQueueSendNowVersion` 后的完整内容。查询只发同一路径的 GET，携带原 `X-Sonetto-Queue-Send-Now-Observation`。保留同一 UUID 和签证，不用新快照的签证替换它。G 的旧 H 检测无须试发写入。接线时 Native 的共享协议需要允许以上 payload、command key、snapshot control 及下表的 typed result。

## 返回与恢复

确认回执的 `result.type` 为 `managedQueueSendNow`。它带原 Native `sessionId`、所选 `queueItemId`、四个 `expected*` 字段（队列版本、行版本、暂停批次、前台执行）及以下处置。外层 `commandId` 为原动作 UUID。

| 处置或查询结果 | 外层状态 | 调用端处理 |
| --- | --- | --- |
| `waitingForExit` | `noop` | H 已保留原行，等待原执行的可信退出证明。保留待查记录。 |
| `ready` | `noop` | H 已确认可安全领取。保留待查记录。 |
| `promoted` | `accepted` | 仅以回执中的原行 `turnId` 确认已启动。 |
| `held` | `rejected` | `reason` 为 `exitUnverified` 或 `scopeChanged`，队列保留。 |
| `notApplied` | `rejected` | `reason` 为 `observationExpired`，H 已确认无这次动作。 |
| `unknown` 或 `fault.command.queryUnavailable` | 查询未决 | 保留原待查记录，从同一动作继续读取。 |

在确知未提交时，G 返回 `stale` 或 `rejected`，没有上述 typed result。遇到写入不确定，JSON-RPC 可能返回 `-32603`。状态更新以原动作回执为准，回合仍沿原队列 admission 关联。运行中只从可信旧执行退出后优先领取选中行，其他行保留原相对顺位和有效编辑锁。已暂停场景只领取所选行，其他行继续暂停。独立 Stop 和 Continue 各自照常调用。
