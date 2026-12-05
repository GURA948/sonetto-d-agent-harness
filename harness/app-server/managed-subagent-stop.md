# 受管会话内的普通子代理停止 v1

Native 沿用运行中的子代理行 `stopControl: {taskId,executionId}`、原会话 v4 `stopSubagent` 命令和原 `commandId`。同一子代理重新被唤醒时，`taskId` 保持为原 DSH 子会话 ID，`executionId` 随当前实际子轮更换。Native 可用同一 `{sessionId, commandId}` 查询丢失的回执。若子代理不在当前可操作范围，H 不发停止控制，G 退回原只读投影。子代理按钮只沿这一条命令接线。

H 提供配对用户的 `POST /v1/sessions/{session}/workbench/subagent-stop/v1/{commandId}`，正文是精确的两个 ID。同一路径的 GET 只读。原 UUID 保留其第一次决定，换目标重放返回冲突，换父会话无法取原回执。另一 UUID 对已经受理的同一执行返回过期。经典项目的镜像只读，原执行对应的会话才能发本命令。

配对 H、Windows Vertin 常驻 worker 和实际 SDK 通过 v1 领租、私有工作目录及 heartbeat 交换证据。H 根据原 job、共享租约、权限版本和近期活动签发一次提议。SDK 对当前父 turn、实际父对象、同进程子会话、原驻留 runId、当前子 turn 与 `turn/start.seq` 核对后报告 ready。H 再检查租约与权限，签发短时且单次 permit。SDK 执行前再次核对同一作用域和本机暂停标记，调用 `subagents.interrupt(child, {kind:'user', parentSessionId})`。没有许可、回执丢失或命令老化时不会重新发许可。独立角色任务、远端驻留子代理、模型工具调用和父任务整体停止各沿原权限路径。

G 的命令 ACK 表示 H 是否受理原请求。H 单独记录运行结果 `pending`、`signalIssued`、`stopped`、`stale` 或 `unknown`。只有对应子轮的 `aborted/user` 以及同一驻留的 `aborted` 一起读回，H 才给受理且已发信号的原命令记 `stopped`。Native 终态来自真实子代理投影。丢失响应可以读取原决定，无法以 GET 产生或重放 SDK 信号。

三张停止表由本地 SQLite 保存。备用机导出沿原私有运行状态规则排除整组表，避免把本机活跃 lease、SDK 身份及本机停止请求带进另一运行环境。同一 SQLite 原地重开保留回执。
