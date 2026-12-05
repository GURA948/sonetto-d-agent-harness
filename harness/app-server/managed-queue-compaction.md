# Windows 受管队列压缩 V1

原生工作台从 `v4/conversation/frame` 读取 `snapshot.control.managedQueueCompactionVersion === 1` 和 `control.queueCompaction`。`queue.items` 已按 H 的有效顺位合并普通行和 `kind: "compact"`。压缩行的 `sourceCommandId` 与 `queueItemId` 都是入队动作 UUID。`selected` 行投影为已暂停且 `dispatch.state: "reserved"`。冻结的模型和档位沿 `item.modelSelection` 读回。已有 `queueDelete`、`queueReorder` 和 `queuePolicy` 分别提供单项删除、签名段重排和 Continue。暂停段的拖拽使用同一批次内的 H 签名段。压缩行使用专用提升签证和已有删除或重排入口。

## 命令和冷开

使用现有工作区和会话绑定的 `v4/command` 信封，以及原快照 `baseLogEpoch`、`baseRevision`。配对普通任务才接受受管操作。

| 入口 | 信封操作 | Payload |
| --- | --- | --- |
| 忙时或暂停后输入 `/compact` 或 `/compress` | `compact` | `{"managedQueueCompactionVersion":1,"operation":"enqueue","admissionTargetId":"<enqueue.admissionTargetId>","observation":"<enqueue.observation>"}` |
| 已暂停压缩行「立即」 | `sendQueuedNow` | `{"managedQueueCompactionVersion":1,"operation":"promote","queueItemId":"<原入队动作 UUID>","admissionTargetId":"<item.promote.admissionTargetId>","observation":"<item.promote.observation>"}` |

入队读取 `control.queueCompaction.enqueue`，单行提升读取对应 `control.queueCompaction.items[].promote`。签证有效期由 `expiresAt` 给出。空闲入口继续使用原 `managedCompactionVersion:1` 和 `control.managedCompaction`。普通行「立即发送」继续使用原 `managedQueueSendNowVersion:1`。两个 `sendQueuedNow` 标记互斥。缺少目标操作签证时保留草稿和原队列，等待更新快照。

Native 在提交前持久化配对、原 `sessionId`、动作 `commandId` 与原签证。入队 UUID 同时是新维护行的身份。单项提升生成独立动作 UUID，`queueItemId` 继续引用原维护行。两种动作都通过 `v4/commands/query` 读回：

```json
{"commands":[{"sessionId":"sess_<原任务 UUID>","commandId":"<原动作 UUID>","managedQueueCompaction":{"operation":"promote","queueItemId":"<原维护行 UUID>","admissionTargetId":"<原签证的目标 UUID>","observation":"<原签证>"}}]}
```

对于 enqueue，`operation` 为 `enqueue`，省略 `queueItemId`。G 只用原动作 UUID 和原 `X-Sonetto-Queue-Compact-Observation` 向 H 查询。初次响应不明确、冷开以及 30/90 秒仍待确认时继续读同一动作。原 POST 的回包丢失后，G 同样只查询原动作。旧 H 没有该能力时读取返回 `unknown`，写入明确拒绝。

## 阶段和结果

`result.type` 为 `managedQueueCompaction`。外层 `commandId` 标识原动作。已记录结果包含原 `sessionId`、`operation`、`queueItemId`、入队或提升时的 `admissionTargetId` 和 `state`。实际领取后才能获得 `sourceTurnId`，结算时可获得 `completedAt`。

| H 阶段 | G 外层状态 | Native 行为 |
| --- | --- | --- |
| `queued` / `held` | `accepted` | 原行已入队。保留待查记录。 |
| `selected` / `running` / `stopping` | `accepted` | 原动作仍在推进。按阶段展示并保留待查。 |
| `applied` / `noop` | `accepted` / `noop` | 核对 `sourceTurnId` 和 `completedAt` 后收口。 |
| `notDispatched` / `deleted` | `rejected` | 原动作明确终止。 |
| `notApplied` | `rejected` | 结果带 `reason:"observationExpired"`，原动作无已决记录。 |
| typed `unknown` | `failed` | H 保留原执行的不确定结果。继续读原动作。 |
| 查询 `unknown` / `fault.command.queryUnavailable` | 待确认 | 保留待查记录。 |

活跃维护沿原 `control.activeWorks` 投影为 `kind:"compact"`。其 `foregroundExecutionId` 是维护行 UUID，`startedAt` 记录 G 首次观察该活动的时间。允许停止时用原 `stop` 命令和 `managedStopCommandVersion:1` 指向该 UUID。Stop 回执确认停止请求，终态读维护动作。允许追加普通尾项时用原 `sendText` 的 `managedQueueCommandVersion:1`、`requestedDelivery:"queue"` 和维护行 UUID。Continue 仍由 `queuePolicy` 决定，单项提升不改变暂停策略。 [H 的队列与 Worker 合同](../../docs/planning/managed-queue-compaction-v1.md)
