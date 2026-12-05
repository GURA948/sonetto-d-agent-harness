# Sonetto 与 Paperclip 联验接口

适配源码和验收脚本位于项目管理线私有分支 `codex/sonetto-project-management-20261125`。H 合流现场开始核对的提交为 `codex/sonetto-h-merge-candidate@755087a6feca9551bb6e402fc4f88fea72988b7e`。共享后端和正式用户入口由 H 在合流工作树实现。这里提供 H 服务端可调用的隔离接口。

## 接入配置

从香港同机回环调用 `http://127.0.0.1:33125`。配置项见 [连接样例](product-connection.example.json)。H 从受保护文件读取 32 字节随机值的十六进制文本，用 `Authorization: Bearer <文件值>` 传给适配器。JSON 写请求使用 `Content-Type: application/json`。所有接口要求服务端凭据。产品的用户、设备、工作区访问控制和授权判断进 H，客户端通过既有产品接口调用 H。

适配器使用独立的 `project-product` Paperclip 组，Paperclip 33124，嵌入 PostgreSQL 54334。香港工作树在 `/home/user/Codex/Sonetto/dev-github/worktrees/project-management-product-20261125`。继续复用原上游代码、依赖、真实网关、DSH rc.3 和 Bubblewrap，该组有独立任务、数据库和员工会话。当前受限工作流只接 Focus Summary 的首阶段。H 的 SDK 会话与这里的 DSH CLI 原生会话分别保留，角色和任务凭证用于关联这两层。

## 调用顺序

`projectId` 和 `requestId` 用 `encodeURIComponent` 编码后放进路径。下表的 `P` 表示 `/v1/projects/{projectId}`，`T` 表示 `P/tasks/{requestId}`。

| 方法与路径 | 请求与含义 |
| --- | --- |
| `GET /healthz` | 适配进程就绪并报告 `sonetto-paperclip-v1`。任务登记还要求 33124 上游就绪。 |
| `PUT P` | `{sessionId,guraSessionId,workspaceId}`。登记 H 已授权的正式项目和原会话，返回 `sonetto` 及 `paperclip.companyId/projectId/guraAgentId`。 |
| `GET P` | 读回已持久化的同一项目关联。 |
| `POST P/roles` | `{requestId,slug,name,description,instructions,model,mode}`。`model` 空字符串沿用默认。`mode` 为 `advise`、`implement` 或 `review`。返回带稳定版本和 Paperclip `agentId` 的角色。 |
| `GET P/roles` | 返回当前项目的已登记自定义角色 `{roles:[...]}`。原生内置角色由适配器装配。 |
| `GET P/role-settings` | 返回 `{defaultModel,models:[{id,reasoningLevels,defaultReasoningLevel}],roles:[...]}`。角色含顾问、实现员工、审查员和当前项目的自定义角色。 |
| `PUT P/role-settings/{code}` | `{expectedVersion,instructions,modelStrategy,model,reasoningLevel}`。`modelStrategy` 取 `inherit`、`fixed` 或 `gura`，仅 `fixed` 提交模型 ID，其余用 `null`。`reasoningLevel:null` 使用实际模型默认档位。 |
| `POST P/tasks` | `{requestId,taskId,sourceTurnId,generation,brief}`。`taskId` 使用 H 的原项目 Job，`sourceTurnId` 使用原会话中触发派发的回合。`generation` 为 H 提供的正整数代次。`brief` 是受限场景内的任务补充。返回 `202` 和原生 gura 计划工作项。 |
| `GET T` | 读回 `sonetto`、`status`、`paperclip`、`turns`、`candidate`、`reviews`、`delivery`。`changes_requested` 表示退回，`approved` 表示可集成，`delivered` 表示已验 SHA 和制品已落 Git。 |
| `POST T/finalize` | `{generation,issueId,sha,runId}`。`issueId` 和 `sha` 使用当前状态的工作项和已批准候选，`runId` 使用 **`reviews.approval.runId`**。适配器核对原生决定、候选和 Reviewer，再运行独立检查及发布。成功返回完整任务状态和稳定 `delivery.receiptId`。 |
| `GET T/artifact` | 发布后读回 `{name,sha,sha256,bytes,content}`，内容从已验 Git SHA 读取。H 可核对摘要后沿现有制品关联保存。 |
| `POST T/invalidate` | `{generation}`。H 撤回当前代次后调用。停止接受新的申请和发布，已运行的员工进程可能完成受限工作。H 仍负责执行租约撤回和正式送达前的原子复核。 |

角色保留原 Paperclip 身份、工作范围和工具模板。保存立即可读，相同设置的重试返回现有版本。过时修改返回 `409 role_version_conflict`，实际目录不支持所选组合时返回 `409 role_model_unavailable`。gura 只能在支持该档位的模型中为工作项选择。计划触发时冻结角色配置、可用目录和版本，员工续作沿用原计划。任务的 `turns` 回执带实际 `model`、`reasoningLevel`、`roleVersion`。

逐员挂载沿用角色设置。受配对保护的 `GET /v1/sessions/{sessionId}/workbench/team/role-settings` 在适配器支持时返回 `availableSkills`，`roles[].skills` 为该组员挂载的版本。两者均为 `{name,description,scope,version}`。同路径加 `/{code}` 的 `PUT` 可传可选 `skillVersions` 数组。省略保留现有选择，空数组清空。H 按当前项目验证批准版本，拒绝他项目及助手体系条目，保存时只在受保护的适配器连接提交正文快照。新建、模板生成和历史组员的默认挂载均为空。每个工作项按派工时冻结的角色配置暴露 `read_team_skill`，只允许读取该组员的选择，`turns[].skillVersions` 记录挂载版本。新工作项读取新设置。

候选联验适配器可用 `TEAM_PRODUCT_PORT=33126` 单独启动。团队目录读取运行时的 `providers.gateway.models`，也可通过隔离团队状态下的 `product-models.json` 配置该网关已验可用的额外模型及档位。rc.3 启动使用 `agent-default-model.reasoningEffort`，候选执行器核对真实模型请求的摘要。

### 全局小组模板

模板由适配器全局维护，H 通过服务端凭据访问 /v1/team/templates。同一配置状态目录中的项目共用模板目录。GET 返回 {templates}。POST 创建模板，POST /{templateId}/roles 创建模板角色，PUT /{templateId}/roles/{code} 按当前模板版本保存提示词及模型配置。POST 使用持久化幂等回执，PUT 的版本检查和写入由同一锁保护。模板匹配实际配置的网关模型和档位。

H 在创建项目时调用受保护的 GET /v1/team/templates/{templateId} 取得模板，并在 H 的项目创建事务内冻结快照。首次 PUT P 可额外附 templateRoles，包含原模板的角色定义数组。适配器在登记前写入项目的 product-role-seed.json，完成后持久记录结果。重试按原定义查找已登记的原生员工。模板写请求只写全局模板文件。原项目角色、角色设置及任务仍使用原项目路径。旧项目模板状态仅用于历史可见范围的兼容读取。


### 身份与按 SHA 的验收

- `sonetto.projectId/sessionId/guraSessionId/workspaceId` 是 H 提供并持续使用的绑定。`sonetto.taskId/sourceTurnId/requestId/generation` 绑定这次派工。H 从产品授权账本取这些值，再把相同原任务和原会话传给交付入口。Paperclip 项目 ID 和 gura agent ID 不替代 Sonetto 项目标识。
- `paperclip.planIssueId` 是 gura 接到的工作项，`paperclip.issueId` 是其实现子项。`paperclip.activeRunId` 只是当前正在执行的尝试。审核和退回可在 `turns` 中按 `issue/agentId/runId/sessionId` 对照实际工具调用。
- `reviews.returns` 保存退回 SHA、原生决定、Reviewer 及其 run、接班 run、原实现者及原员工会话。`reviews.approval` 只在原生同一工作项已批准、候选一致且 Reviewer 独立时返回。发布使用指定审核 run 和 SHA，保留被退回的版本。
- `delivery.receiptId` 标识某次原请求、代次和已验 SHA 的 Git 发布。H 需要在同一事务检查原任务、来源回合、会话、项目绑定和活跃代次，再调用现有交付／原会话 outbox，并以该回执 ID 去重。适配器的 `delivered` 表示 Git 交付，H 的聊天／通知送达状态由 H 记录。

### 重复请求、重启和晚到事件

- 原样重复绑定、创建角色和派单读回原资源。原请求键改了正文或身份返回 `409`。窄验收每个绑定只接受一条正式派工请求。更换代次后的新任务、跨项目角色和多模块任务需另定契约。
- 返回超时按同一个元组重试或 `GET`，凭已保存项目、原生工作项、角色和回执继续。Paperclip 事务是否完成以原生状态为准。终态查询与重复 finalize 返回同一交付回执，不重复合并或贴标签。
- 审查前期和退回时提供进度与证据。提前 finalize、旧代次、旧 SHA、旧 Reviewer run 或已取消任务都返回 `409`。H 拉取当前状态，旧工作进度和晚到回包只供核对，不能覆盖 H 的新代次与终态。真实模型在途租约回收、被杀进程复原和并行写入是独立联验项。

### 作废后的世代替换

已确认作废的任务允许 H 用新的 `requestId` 和 `generation = 上一代 + 1` 重派。适配器在 `POST P/tasks` 时把旧代文件移入 `generations/<项目键>-g<代次>`，新代使用独立目录；`repository`、`route.json`、角色定义与配对绑定继续共享。旧代的 DSH 身份、工作树、阶段文件、候选、审核回执和发布文件都不再被新代读取。新代沿用原项目角色配置和授权，只有路由本身变化时才重新冻结角色计划。

新代的任务标题带 ` - g<代次>` 后缀，避免 Paperclip 按同一项目标题复用旧工作项。发布标签也按代次隔离：首代为 `v1.0.0`，后续为 `v1.0.0-g2`、`v1.0.0-g3` 等。旧代迟到入口的行为固定为：`GET T` 仍返回已作废旧代的只读状态和旧回执；`finalize`、`invalidate`、`artifact` 返回 `409 stale_generation`；旧代的 worker 在领到旧代工作项时直接退出。新代 `turns`、`candidate`、`reviews`、`delivery` 只来自新代目录，旧代已交付的 `receiptId` 不会成为新代回执。

## 香港复验和 H 联验交接

复建时先从私有分支的适配候选准备独立工作树，接既有 `upstream` 后执行下列启动命令。已有联验服务可直接在 33125 复用。

```sh
umask 077
state="$PWD/environments/teams/project-product"
mkdir -p "$state"
test -s "$state/.adapter-token" || (set -C; openssl rand -hex 32 > "$state/.adapter-token")
systemd-run --user --unit=sonetto-project-management-product-20261125 \
  --property=WorkingDirectory="$PWD" --setenv=TEAM_GROUP=project-product \
  --setenv=TEAM_PORT=33124 --setenv=TEAM_PG_PORT=54334 ./team-system/start.sh
# 在 Paperclip 33124 的 /api/health 就绪后启动适配。
systemd-run --user --unit=sonetto-project-product-adapter-20261125 \
  --property=WorkingDirectory="$PWD" --setenv=TEAM_GROUP=project-product \
  --setenv=TEAM_PORT=33124 --setenv=TEAM_PRODUCT_TOKEN_FILE="$state/.adapter-token" \
  /usr/bin/python3 -uB ./team-system/product_adapter.py
```

对适配器的完整复验可用 [HTTP 验收器](product_verify.py)。用 `start` 登记试用角色并创建原生工作项，用 `verify` 等待真实 Reviewer 退回和复验，验证拒绝晚到数据，落 Git 后校验制品。命令里的产品身份以 `trial-` 标记，这些值是适配器验收用的输入。真实 Paperclip、DSH 和 Git 身份由香港隔离任务产生。独立验收组启动适配时额外使用 `--setenv=TEAM_PRODUCT_REWORK_PROBE=1`，给新项目故意注入一个已知 CSV BOM 缺陷来覆盖退回路径。

```sh
config=environments/teams/project-product/.adapter-token
python3 -B team-system/product_verify.py start --token-file "$config" --output /tmp/sonetto-product-start.json
python3 -B team-system/product_verify.py verify --token-file "$config" --output /tmp/sonetto-product-verify.json
```

需要 H 补齐的联合取证是从正式 Sonetto 项目开角色，拿到真实原项目、gura、原会话、原 Job 和触发回合 ID，再使用这些 ID 传入上表。保留 H 客户端响应、Paperclip 原工作项与两个审核 run、退回前后 SHA 和原实现者会话。H 使用现有投递后，从原会话或工作台读回同一个 SHA、同一个稳定回执，重放一次确认只有一份送达。不在原日用服务进行试验。

### 实际验收结果

[运行回执](../evidence/project-management/product-acceptance.json) 包含真实的角色创建与列表响应、任务状态、退回与批准、重复和晚到请求结果、Git 发布及制品读回。Sonetto 绑定字段全是合成联验标识，Paperclip、DSH、Git 和工具记录来自香港真实执行。

| 对象 | 已核对的身份和结果 |
| --- | --- |
| Paperclip 小组和角色 | 项目 `7edcc11f-76ba-4004-913a-ca72dc133efa`，gura `bc6719d8-876f-4d2c-8265-c2d9611d0fc5`，新角色 `6d907b5e-24bf-49db-ad87-03cf498b3006` 被实际派工。 |
| 任务与退回 | 同一实现项 `9a456b78-1d27-4aaf-8248-64375735c942`。Reviewer run `3f070734-3963-4ba4-bc61-03d6290ef4e7` 退回 SHA `c81ac7375ea82a4889f0723ebe4cb8761cd4eed3`。 |
| 原员工续跑 | 同一员工 `882fbadf-a68e-4fbe-a696-de1a171bcb03` 使用原会话 `session-fa014d26-d19d-4799-a52f-e855affffe0f`。返工的 run 为 `fad5c756-f854-463f-9a70-52b47ffe97e6`。 |
| 批准与交付 | Reviewer run `c8e7e3c6-7d0a-4b46-8bca-92231d34a0ec` 批准 `737aed73f1583f3fb582a66a02213d69d869d0d0`。10 项检查通过。`v1.0.0` 和主引用使用同一 SHA，交付回执 `b0d39912-b12f-5377-a6c1-d156f828014d`。 |

任务进行时只重启 HTTP 适配器，Paperclip 任务继续运行，适配器读回相同 Sonetto 绑定和原生工作项。交付后在确认没有活动尝试的前提下重启本组 Paperclip，工作项、SHA 和回执未变。对适配器验了拒绝越界绑定、重复角色和派工、提前取制品、旧代次、旧 SHA 和旧审核 run。对已撤回请求拒绝重派工或发布另有定向测试。

真实模型阶段运行 `e79015f`。首次读回时，发现 Paperclip 公司工作项列表省略原生 `executionState`。适配器在 `a985b32` 改为以已绑定的工作项详情验证原生决定，随后对同一任务完成发布和重启读回。

正式 Sonetto 项目入口和原会话投递还需要 H 候选联合验收。独立待验范围是 Paperclip 或员工进程在任务进行中退出后的授权与检查点恢复，多模块同时写入的冲突和集成策略，以及产品撤权后阻拦在途 H 投递。

回退只停止 `sonetto-project-product-adapter-20261125.service` 以及相应的 `sonetto-project-management-product-20261125.service`，保留隔离 Paperclip 数据、Git 和 DSH 原会话，便于恢复、重验或对账。正式 H 关闭接线后仍由原项目账本提供最后已确认事实。

## Gura Team v1.2 隔离适配约定

在现有项目任务入口中可附加 workflow 对象，字段为 mode、reason 和 questions。可信调用方提交已选流程及已整理的关键问题。问题含 id、scenario、question、options、recommendation、impact。W1 可保存一组关键要求后待答。W2 复用同一机制，空清单立即进入局部策划。W3 只接受空清单并跳过顾问任务。Lead 收到已有答复、委托决定和原始需求。省略 workflow 时沿用旧版流程。

GET T 返回 workflow.answers 和 workflow.pendingIds。有待回答项时状态为 awaiting_answers，Paperclip 无规划或开发工单。POST T/answers 接收 generation、questionId、decision、answer。用户明确回答时传 decision=answer 和正文，委托 gura 决定时传 decision=delegate 与空字符串。相同答案可重试，冲突回复返回 409。最后一项先落盘再派规划任务。若 worker 仍持有原任务写入锁，撤销返回 409 task_still_running，结束后复用原请求。旧代答案保留，旧代写入被拒绝。H 自然语言问答和探索自动组织待接线。

在 gura-v12 独立组，finalize 生成 release 清单。GET T/artifact 读取制品，按 SHA-256 核对，保存为 focus_summary.py 后可用 python3 focus_summary.py CSV 体验。POST T/adopt 与 POST T/rollback 均接收 generation、releaseId、sha、decisionId、expectedStableSha。可信调用方必须先核对用户对同一版本的明确决定，并传入该决定 UUID。适配器在隔离仓原子更新 refs/sonetto/stable 和采用回执。同一决定只绑定一个版本和动作。回退要求新的决定和仍在采用的 SHA。已退休任务仍可依据原采用记录回退。API 只提供隔离 Git 采用。

沿同一工作树运行隔离 Paperclip 33132、PostgreSQL 54340。为适配器生成独立的权限为 0600 的 token 文件，设置 TEAM_GROUP=gura-v12、TEAM_PORT=33132、TEAM_PRODUCT_PORT=33133、TEAM_PRODUCT_TOKEN_FILE，运行 python3 -uB team-system/product_adapter.py。

### 主机项目会话答疑

已配对客户端可通过现有会话工作台的 POST /v1/sessions/{session}/workbench/team/tasks 附带 workflow。现有项目负责人也可以在原任务的 assign_project_team_task 工具中提交同一结构。源回合、经理会话及项目绑定沿用原派工权限。GET 同一任务返回已存答案和剩余问题。

从同一项目的有效会话向 POST /v1/sessions/{session}/workbench/team/tasks/{requestId}/answers 提交 generation、questionId、decision 和 answer。主机验证配对、原源回合、项目暂停状态及当前代次，由适配器保存答案。调用端遇超时可以用相同答案重放。主机对同项目的答复和轮询串行化，避免晚到的轮询覆盖新答复。请求取消后适配器如仍持有工作项锁，主机保留取消状态并继续对账。

隔离联验使用 GURA_HOST_WORKFLOW_TEST_TOKEN_FILE 指向隔离适配器凭据，并运行 node --test --test-name-pattern='isolated Paperclip defers' test/paperclip-team-integration.test.mjs。该用例只向固定的回环端口 33133 发送合成项目和答案。

### 隔离 Flash、工单撤回与行动消息

在 gura-v12 隔离状态目录设置 flash-acceptance 标记，可以用已配置的 deepseek-v4.1-flash 验证整条工作流。标记只影响该隔离组的运行时角色选模。角色配置、日用网关和旧组端口保持原设置。实验结束后移除本轮标记。

隔离适配器支持 POST T/revoke-work-item，字段为 generation 和 issueId。配对主机对应 POST /v1/sessions/{session}/workbench/team/tasks/{requestId}/revoke-work-item。撤回仅接受原项目及当前规划的直属子工单。先登记并锁住该工单的发布权限，然后调用 Paperclip 取消。适配器部分失败时按同一请求重试。其他工单、原项目代次及已有候选的正式采用权限不随之变更。

需要等同事行动的受权 worker 用 park 挂起自己的工单。带显式 wake 的 peer_send 必须命中宿主已绑定的收件工单。消息和待派事件在同一 SQLite 事务保存。隔离适配器检查发送和接收工单归属、等待原因、依赖及撤回状态，再推进 Paperclip。等待收件时沿原 DSH 会话恢复。普通消息继续只写邮箱。

### 同一 Lead 的并行计划与局部重规划

在 gura-v12 隔离组设置 parallel-acceptance，W3 任务沿现有派工入口进入受限的双工单流程。真实 Lead 授权 CLI 源码和 USAGE.md 两个写入域，Paperclip 分别认领，工单使用独立分支和工作树。说明工单使用单独 DSH 会话。原开发工单保留原有源码限定及审查要求。

对当前说明工单调用 revoke-work-item 时可附加 revisionBrief。接口封住该工单发布权限并取消运行，再为原 Lead 创建一个局部重规划子工单。相同撤回及修订请求返回同一重规划工单。原 Lead 会话只复核说明的修订，并派发替代说明工单。CLI 工单和任务代次保持原样。

核心实现封存后以有界等待对账当前说明工单。在说明工单完成后，将两个准确提交合并为同一候选，QA 查看合并 SHA 中的 CLI 和说明。/artifact 读回 CLI，隔离组的 /usage 读回同版说明。适配器提交前检查两个父提交及最终文件范围。用户采用仍遵循原 release ID 和 SHA 门禁。
