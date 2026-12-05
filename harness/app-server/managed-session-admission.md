# Windows 受管会话准入 v1

受管 Gateway 固定在一对 H Vertin 根及 Windows 工作区绑定上。Native Host 在实际选中的受管连接上协商以下协议。目录选择、目录身份核验、worker 注册及进程凭据由可信 Native Main 或 broker 处理。

## 发现和选项

- `runtime/capabilities` 用既有空参数。只有当前配对及顶层根的 H 能力包含 `version:1`、`receiptVersion:1`，G 才附 `managedSessionAdmissionVersion:1`。没有该标记时，可继续进入旧会话和未选配的旧流程。已有 v1 意图仍保留为待完成。
- `v4/managedSessionAdmission/options` 接收 `{"workspace":{"workspacePath":"D:/work/selected","workspaceKey":"D:/work/selected"}}`。两者绑定当前 Host 的绝对路径。不接受 `workspaceIdentity`、远端会话身份、worker token 或调用方给的 H project/root。
- 选项响应形如 `{"version":1,"defaultPreset":"standard","presets":[{"id":"standard","name":"Standard"},{"id":"minimal","name":"Minimal"}],"templatesAvailable":true,"templates":[{"id":"example","name":"Example","version":"example-1","defaultPreset":"minimal"}]}`。旧 H 或配对失败没有 v1，选项方法返回 `{}`。H 宣布有模板但实际目录不可读时返回 `-32603`。无模板后端时返回空目录。旧模板省略 `defaultPreset`。UI 展示 H 的项目或模板默认，只有用户显式覆盖才写 `preset`。

## 原草稿和首发

通过原 `v4/command` 提交，沿用 Host 原 `commandId`。H 消息请求接受 v1–v8 UUID，包括 Native 生成的 v7。原保留会话 ID 仍是 `sess_` 加 UUIDv4。

| 阶段 | 原方法及目标 | v1 payload 与回执 |
| --- | --- | --- |
| 预热 | `createSession`，外层 `sessionId:null` | 在既有 `workspaceId`、`sessionId?`、`config?` 上加 `managedSessionAdmissionVersion:1`。成功沿原 `result.type:"createSession"`、`result.sessionId`，另带 `result.managedSessionAdmissionVersion:1`。该回执确认原草稿身份。 |
| 首发 | `sendText`，外层 `sessionId` 为原草稿 | 用原文本及附件引用，附 `managedSessionAdmissionVersion:1`、`requestedDelivery:"queue"`、`configuration:{template:null\|{id,expectedVersion},preset?}`。成功为 `result.type:"managedSessionAdmission"`，带同 `sessionId`、真实 H `turnId` 和冻结 `sessionConfiguration`。 |
| 后续普通消息 | 原 `sendText` | 沿既有输入和队列协议。 |

首发的 `requestedDelivery:"queue"` 供旧 G 使用其普通签证校验来拒绝该请求。该标记须与配置一起完整转发。新 G 验证后直接调用 H 专用首发路由，不形成普通队列项。发送 v1 的 Native 须提前确认受管连接的能力，普通 CLI 不得使用这个 payload。禁止把标记意图退回旧 `/messages` 或自动向另一个会话发送。原生 Host 在 managed V1 首发不生成 `managedQueueCommandVersion`、`managedGuideCommandVersion` 或 `expectedForegroundExecutionId`。空 `genUiContext:[]` 可随原生 Composer 传输。实际外部上下文、内联图像与凭据仍属于受管入口拒绝范围，图像沿用 staged attachment refs。引用及计划输入沿当前受管支持范围。模板选择必须显式给 `template:null` 或精确的目录 `id` 和 `expectedVersion`，预设只接受 `standard`、`minimal` 或缺省。

`v4/conversation/frame` 的普通快照在 `snapshot.config.sessionConfiguration` 投影 H 只读结果。预热时为 `{"version":1,"state":"draft"}`。生效后为 `{"version":1,"state":"frozen","template":null,"preset":"standard","presetSource":"project"}`，使用模板时为 `template:{id,version}`，来源也可为 `template` 或 `explicit`。旧会话缺此字段。UI 用 H 的冻结版本进行冷开显示，模板目录随后变化也不会更新原会话。

## 原命令回执

```json
{"commands":[{"sessionId":null,"commandId":"<original create UUID>","managedSessionAdmissionVersion":1}]}
```

```json
{"commands":[{"sessionId":"sess_<original draft UUID>","commandId":"<original sendText UUID>","managedSessionAdmissionVersion":1}]}
```

两项均由 `v4/commands/query` 定向只读。创建查原 project tasks receipt。首发查原配对 `GET /v1/sessions/:session/messages/:requestId`，只有 H 认出同一已落账首发并返回 `admissionVersion:1`、真实 turn 和合法冻结配置，才能返回首发 typed ACK。普通后续项虽然有同一份会话冻结配置，定向首发查询仍为 `unknown`。一个查询 key 只能声明一种托管回执类型。使用原 v1 query key 恢复超时、断线和重启，`unknown` 保留原请求、原草稿和输入。G 不重投，原 H 写入口仍对显式同 ID 同意图重放返回同一 turn。已开始或版本变化作为明确的 stale/rejected 状态返回，未被接受的用户文本由 UI 继续保留。传输失败或缺少已提交证明时 `-32603`，仍须按原 ID 核对。

## 本轮 Windows 证据

测试以 Native 固定 `3517fe50e50744b3836bb24794bc28f80b33836c` 的经过打包的协议解析器驱动实际 G stdio。新 G 接真实 H 与独立 SQLite，覆盖三种冻结配置、实际 H worker claim、同草稿配置并发、配对和工作区拒绝、创建及首发 ACK 丢失后只读恢复和普通后续回执隔离。旧 G `a69aba7043491a51c2894b9cdfc087346097339f`、旧 H `69d525f2a238dcb4b5c09ee6638a224cf8b37e07` 通过本地历史源码快照打包或编译，验证旧端拒绝 v1 且保留普通发送。中间 H `a69aba7043491a51c2894b9cdfc087346097339f` 虽有准入 v1，缺首发回执标记，实测新 G 在写出前拒绝。Native W5 的 Host 和 renderer 发送、Windows picker、可信 broker 及真实模型 overlay 执行属于后续联验。
