# Sonetto 项目指导文档

2026-11-15（北京时间） · 现行策划、审查与交接的唯一入口。先读本文的现行章节。按任务查阅 [已确认决定](DECISIONS.md)、[产品行为和验收](PRODUCT-SPEC.md)、[实现调研](RESEARCH.md) 和 [最近进度](PROGRESS.md)。

## Windows 客户端与跨设备接续

共用 Harness 工作线当前对齐需求，按[融合 Harness 需求与交付规范](docs/planning/sonetto-fused-harness-requirements.md)接续讨论，定稿并收到实施指令后再开发。[融合实施记录](docs/planning/sonetto-fused-harness.md)保留现有源码与演练基线。

2026-11-22 · 本工作线负责 Windows 客户端及其本机组件，按 [Windows 开发指导及验收](docs/planning/sonetto-windows-development-guide.md) 继续。「简易聊天」借用 ZCode 聊天样式，Windows 隔离候选 `dbd8f00` 已通过实际窗口的发送、回执、历史及重开复验。「正式聊天」接入完整 ZCode 开源桌面前端并沿用原布局。候选 `53ada320` 已从简易聊天的原任务打开正式窗，用原输入框发送隔离配方的首条文本、共享原 Job 和原会话。两窗分别处理同一 Job 的申请，冷开可读原命令及回复。当前输入和决定均复核已配对连接与任务授权。正式窗持续历史、冷开可靠性、跨设备审批及执行继续验收。ZCode `c027104` 已通过 CLI 长历史冷恢复验收。Windows 在有效授权内自动执行，确需扩大授权才回原任务请求决定。Windows 侧按现有接口或本机契约样例测试，香港服务、P4 生产和手机的执行验收由相应负责人完成。 [前端决定](DECISIONS.md#完整开发前端与纯聊天) · [正式聊天实机证据](../sonetto-round-2-coordination/evidence/windows-zcode-workbench-2d3b6c-20261122/README.md)

冻结工作台 `5a88f846` 已独立实测从简易聊天发起后自动显示原申请与测试结果，关窗重开保持同一会话和 Job。`8f5e185d` 已独立通过实际冷唤起和回执恢复，`6a45e2e` 已通过隔离 A/B 安装与回退。`ddcc4d88` 恢复了此前失败的 2,013 条消息，独立正式窗口冷开和重开均通过，实际组合 C 已完成 B→C→B 并核对原数据。反向接班 `6e058475` 用两个已验检查点实测经原 HTTP 接收、一次切到 Windows 新世代和原任务实际测试。 [正式工作台复验](../sonetto-round-2-coordination/evidence/windows-zcode-workbench-2d3b7-20261122/README.md) · [授权唤起](../sonetto-round-2-coordination/evidence/windows-wake-3a-20261122/README.md) · [安装回退](../sonetto-round-2-coordination/evidence/windows-install-rollback-5a-20261122/README.md) · [长历史及组合 C](../sonetto-round-2-coordination/evidence/windows-workbench-installed-long-history-20261122/README.md) · [原任务反向接班](../sonetto-round-2-coordination/evidence/windows-reverse-handoff-4a-20261122/manager/README.md)

组合 D `7b04fd33` 已实际安装。独立隔离样本通过原引用跳转与旧摘要更新、消息原件按版次保存、已装反向接班以及正式窗口的 2,013 条消息冷开和重开。运行时拒绝回退，退出后 C→D→C 的最终状态与测试数据可核对。仅任务绑定的原件、多会话正式窗口、实际游戏与锁屏及对端组合继续。 [原件及引用](../sonetto-round-2-coordination/evidence/windows-chat-originals-5b-20261122/manager/README.md) · [D 工件与回退](../sonetto-round-2-coordination/evidence/windows-composed-d-20261122/README.md)

## 当前基线和工作归属

香港服务器 2 使用普通账号 `muse`。接续根目录是 `/home/user/Codex/sonetto-baseline-20261115/`。本机负责保留原工作区与调研证据，服务器接续检出用于下一轮审查。

| 对象 | 位置和来源 |
| --- | --- |
| 后端、Android 和试用 Web | 接续根目录的 `muse-local`，`codex/task-example`。源码快照 `b62cda4` 取自 Windows 主仓 `master@4315042` 及已同步的重建工作。 |
| 正式 Web 候选 | 接续根目录的 `sonetto-web`，`codex/task-example`。源码快照 `b6435c8` 来自 `ff9f651` 和 33 个冻结改动，Git 树为 `1183dd19693523bd6cf04ef1023b87af7e2e6a4f`。先复验候选与后端契约，用户确认后通过 PR 集成。 |
| 已确认界面参照 | `/home/user/Codex/sonetto-resume-20261115-2217/interface-reference`，本会话试用端的冻结工作树。用户在本会话确认的规则优先。 |
| 原交接包与资料 | `/home/user/Codex/sonetto-resume-20261115-2217/transfer/frontend-handoff/README.md`。同步包保留原工作区及哈希。原文档备份和视觉调研压缩包可从接续根目录的 `archive/muse-local` 或原同步包查回。 |

本轮工作是把 P50 落入原原则库和项目流程，并建立可复验的基线。产品源码版本和规则变更分开记录。当前活动业务写入数为 0，下一步由 Muse 转交全新的 Codex 验收会话。候选的合并与实施沿独立授权。两仓具体 HEAD、构建与 Smoke 结果随交接记录。

## 产品要帮用户完成的事

Sonetto 是常驻私人助理。用户在手机交代一件事后可以离开，助手继续推进。回来能看到真实状态、同一份成果及本人需要决定的动作，也能在桌面续接。生活管理、定时事项和开发监督都沿着这条交付路径组织。

- **聊天**承接交代、追问、进展、结果、引用和原位审批。当前一步默认一行，详情按需展开。进行中的短状态由助手按实际工作输出，支持中文和滚动淡入。低频对象操作使用长按、右键或键盘菜单，保留可发现的等价入口。
- **日程**用于按时间浏览与整理工作。课程、定时任务、待办及今日相关跟进集中在日程，待决定的事项可回同一对话和原审批。仍需决定的旧事项也能在日程的待处理中找到。业务与状态仍归各自对象。聊天与日程是首版仅有的两个主页面，低频设置从左侧抽屉进入。
- **定时任务**提供通用的单次与每日执行。用户在聊天用自然语言交代事项，经确认时间、时区、周期和访问范围后启用。早报、提醒、复盘等沿用这个能力和原对话消息投递，保留历史读回及按触发去重。默认启动不注册固定早报生产者，系统提示和模型入口只提供通用的定时任务。旧策划中的 07:30 用作历史验收样例或用户确认的任务时刻。
- **地点**按读取的数据授权。直接查询和定时执行共用一份已配置地点许可。天气、酒店、餐厅等是各有任务目标和规则的场景，可按需组合获准的地点读取与相应查询。涉及分享、预订、支付等实际操作时仍遵守各自的权限和确认边界。
- **决定与成果**遵循同一对象、版本、后果和一次授权动作。预览与下载指向同版原件。原件不可用时展示真实状态，原审批是否可决定以当前契约为准。过期、撤权、拒绝、他端已处理、断线与未知写入从同一对象读回复核。需要用户决定的审批，正式首版要求手机后台或锁屏系统通知可点回该审批。
- **权限和执行**保留用户可控的数据、操作、对象、时效和撤回边界。常规读取按实际授权推进，重要操作依服务端契约询问，设置只展示真实可用能力。执行和数据隔离由服务端强制，单一工作流可跨多个内部模块。

## 以用户任务为中心的整体性设计（P50）

围绕真实目标、场景和完整工作流建立信息架构。模块内聚看变化原因与业务边界，页面和入口看用户如何完成任务，组件看界面需要和实际复用价值。共用基础能力时保留不同领域语义。

产品设计与结构评审调用现有 `product-planning` Skill 的 P50。每次先走完整任务，盘点已有模块、能力与入口，分析关系，试走组合、扩展和渐进呈现。拟新增页面、导航入口、业务实体、功能模块、UI 组件或独立流程时，在现有策划或工作包写入 Skill 的六问及证据。拿不出独立依据时沿用现有结构。评审时由同一代表对象从入口走到结果及返回或恢复，核对上下文、对象身份、权限与失败行为。方法、理论取舍和 A–D 正反例在 Skill 的 `references/principles-product.md` 与 `references/examples.md`。其他原则继续按原条目和实际需要采用。

在 Sonetto 的每项提案中，直接用已确认的四个判例判断边界。地点许可可以共享，天气和酒店的业务语义各自保持。每日管理聚合在日程，原位决定沿原对象。简报沿通用定时任务和聊天消息。聊天与日程各有充分的独立使用理由。设置、文件和记忆沿现有上下文进入。

## 已确认的界面规则

- 交互参考 Muse 的实机气泡、左上抽屉、设置分组、引用与原件浏览。只保留一组侧聊，底部依次可用设置、真实搜索、新建会话。从搜索回原会话或消息。按本项目真实能力接入和展示。
- 用户消息靠右用暖暗底与偏亮细金边。Sonetto 消息靠左用干净暖纸和左侧窄色条，一组连续回复可分泡。名字和时间在气泡上方。手机左滑助手回复进入引用，输入框内显示单行摘录和取消入口。发送后简短摘录与正文分开，点摘录定位原回复，旧格式保持可读。
- 输入使用左侧圆形加号、细金边和右侧羽毛发送按钮。顶部按已确认版本保留紧凑标题及必要操作。进行中的状态点呼吸，文字切换有上下滚动与淡入，底栏聚光灯跟随选中项。保持最近已确认的光斑与文字关系。星芒只用于少数有意义的位置，气泡不重复铺设。
- 视觉以《重返未来：1999》的英伦氛围、原图批注、配色和材质调研为依据。用暖暗环境、金属细线、干净纸面和克制的局部暖光。十四行诗以原创抽象符号呈现。按同内容、同状态、同视口核对视觉；控件为真实动作和状态服务，保留必要的尺寸、阅读对比和交互线索。 [参考图及批注](docs/lovable-handoff/03-reference-image-index.md) · [视觉调研](research/sonetto/visual-research/README.md) · [视觉规范](docs/lovable-handoff/02-visual-design-guidelines.md) · [交互规范](docs/lovable-handoff/07-interaction-guidelines.md)

## 审查和验收

三级体系沿既有约定。用户决定产品取舍与授权，Muse 接续协调、转达和汇报，Codex 按固定工作包执行技术验收。后端验收覆盖整个系统，前端先查关键旅程与一眼可见的结构、交互及界面偏差。报告必须区分实测、静态核对、阻碍和待真机验证。

| 验收 | 最低可复核结果 |
| --- | --- |
| 首条旅程 A1–A4 | 同一个「候雨亭」任务从手机交代并离开，到桌面打开第 03 版原件、一次决定、断线后恢复同一会话和审批。必须保留同一对象与版本，两端同时确认至多执行一次。验证拒绝、过期和撤权仍是第 02 版，并能对账未知写入。两本机独立客户端是后端交接门。 |
| 原位路径与结构 P50 | 聊天、日程、日程的待处理和原审批衔接。简报复用消息和定时能力。检查位置读取边界及引用的同会话、原段落与已发送展示，核对分拆与过度合并两个方向。 |
| 实现回归和边界 | 真实源码和接口为准。对聊天与模型、记忆和上下文、定时与可靠投递、权限与审批、文件与备份、同步与性能、执行器和设备明确证据。真实命令在具备完整隔离的 Linux 环境验证，各平台标签按实测记录。 |
| 视觉和集成 A5–A6 | 确认规则优先于候选。Codex 实现并联测，Lovable 先做视觉和交互专审，任务闭环后获准再做最终精修，派工写「若当前可用，优先使用 Claude Opus」。冻结候选绑定实际差异和证据，正式前端 `lovable-dev` 用 PR 对接 `main`。 |
| 真实设备 A7 | 目标华为手机在后台或锁屏收到系统通知，点击到最新的同一审批，验证冷启动、真实移动网络、重复事件和权限关闭后的站内回退。通知使用通用提示，决定在点开的原审批内完成。设备离线时事项继续在站内可查。真实 AppGallery Connect、签名和设备可用性仍待确认，记录站内、Mock、历史 Linux 与真机证据的实际层级。 |

## 历史指南与证据

完整的 [A1–A7 操作与通过条件](#实施放行与验收) 和 [视觉验收矩阵](#重返未来1999视觉与验收依据) 见下方原章节，按上方现行范围应用。

下方完整保留改写前指南，包含旧策划、S3–S5 状态、先前任务和证据。按其标注日期追溯，现行范围以本页上方和用户新决定为准。里面的本机证据路径对应原取证环境，在服务器查现有交接包中的可读样本。

<details>
<summary>展开改写前的完整指南</summary>

# Sonetto 项目指导文档

2026-11-15（北京时间） · 现行策划与执行入口 · 第二轮继续推进。产品需求及用户决策见 [DECISIONS.md](DECISIONS.md)，详细行为见 [PRODUCT-SPEC.md](PRODUCT-SPEC.md)，最近结果见 [PROGRESS.md](PROGRESS.md)。本页末尾完整保存合并前的两份指南，旧记录保留其日期、证据和原任务编号。

## 现在从哪里开始

- 主项目、后端和试用 Web 在 `D:/Codex/muse-local`，用当前 Windows 工作区和现有未提交源码。Git 底点是 `master` 的 `4315042`。正式前端在 `D:/Codex/sonetto-web`，已验收的 `lovable-dev` 提交 `8fce05f` 通过 PR #1 合入 `main`，合并提交 `0e3b78c` 的文件与候选相同。香港服务器 2 是同步备用。 [接手基线](docs/round-2/README.md) · [GitHub PR #1](https://github.com/GURA948/sonetto-web/pull/1)
- S4 的 B1、B2、B3A、B3B 已集成本机工作区。HMS 服务端接入后 Windows 最近全量 291 项，284 通过、0 失败、7 项平台用例跳过，HTTP Mock 自检通过。 [进度](PROGRESS.md) · [全量结果](../sonetto-round-2-coordination/evidence/s5-b4-main-full.log)
- 「候雨亭」后端已过本机两客户端 A1–A4，候选合入主仓。Lovable 接线候选可从手机宽度界面发送，桌面能接续同一任务并下载原件。用户调整分工，Codex 在本机基于 Muse 实机图实现，Lovable 担任视觉和交互专审。先在独立本机分支处理，原同步分支上的在途工作按固定提交核对。真实手机跨网与后台审批通知单独验收。

- 正式前端最新通过 PR #2 集成 `main`。`lovable-dev` 的 `e39584f` 与稳定提交 `7aee917` 文件一致，包含经 Chrome 实测的登录后审批深链修复。 [GitHub PR #2](https://github.com/GURA948/sonetto-web/pull/2)
- 独立深审补测了发送断线、并发同文、归档恢复和执行器接单时删除，发现需要修复并复验的场景。正式首版的华为后台、锁屏及真实跨网仍待验证。目标验收完成后，Lovable 执行最终精修。 [后端复现与验收](#第二轮后端独立深审) · [视觉参考与验收](#目标验收后的-lovable-最终精修)
- 双端发送、删除侧聊后的停止、归档后审批恢复和审批授权范围均通过本机验收，后端已集成到 Windows 主工作区。正式前端的断线修复固定为本机候选 `c722eb6`。后台任务调度和对话同步批量读取均已集成并复验。 [B8](#当前工作包-s5-b8--双端发送与原回执) · [B9](#当前工作包-s5-b9--删除侧聊后的执行停止) · [B10](#当前工作包-s5-b10--恢复归档后的原审批) · [B11](#当前工作包-s5-b11--审批只随相关授权失效) · [B12](#当前工作包-s5-b12--后台任务读取和调度) · [B13A](#当前工作包-s5-b13a--批量读取对话同步)

## 2026-11-15 首版信息架构与定时任务

- 主导航只有「聊天」和「日程」。课程、待办和定时任务归日程，需要跟进的事项从日程回到原对话。审批在原位展示对象、版本、后果和明确动作。左上角抽屉按 Muse 的结构收纳主对话、侧聊和设置。Sonetto 的暖暗色、字体和材质沿用此前验收的参考。
- 同一件事集中在一处办理。新增页面、独立组件或能力前，先验证普通消息、日程条目、原位操作或设置是否足够。早报、提醒、复盘等由用户在聊天交代，是同一个定时任务能力的不同任务内容。系统提示和模型入口只表达通用的定时任务。默认启动停止固定早报，已投递的历史仍以聊天气泡展示。
- 权限按读取的数据或执行的操作设置。「地点」授权供所有使用已配置地点的场景共用，查天气和查周边由用户在对话里交代。直接查询和定时任务按同一个地点开关读取服务端配置的地点。
- 定时任务复用现有唤醒规则和原对话投递。用户确认事项、执行时间、时区、周期和数据范围后才启用。首版支持单次和每日。到点在允许的读权限内运行，助手用自然语言把结果发回原对话。用同一规则和稳定的触发 ID 验证重复检查、断线及重启回放。
- 左滑 Sonetto 气泡引用原文；输入框内显示「正在回复 Sonetto」、单行摘录和取消按钮。取消引用保留草稿，发送后回复带着引用上下文。桌面沿用消息操作菜单。
- 本机候选已用 SCNet-Max 实际拟定、确认并提前触发两项合成任务。单次与每日任务各向所属对话投递一次。手机宽度 Chrome 验过左滑引用、取消、切换会话保留草稿及实际发送。Windows 全量 322 项中 314 通过，8 项平台用例跳过。 [真实模型验证](../sonetto-round-2-coordination/evidence/sonetto-two-pages/relay-validation.jsonl) · [浏览器截图](../sonetto-round-2-coordination/evidence/sonetto-two-pages/) · [本机全量回归](../sonetto-round-2-coordination/evidence/sonetto-two-pages/full-regression-physical-path.txt)

### Muse 十图对照

本机试用版按此次 Muse 截图核对会话抽屉、设置和消息引用。主导航保持聊天和日程。

| 图 | 本机试用版验收条件 |
| --- | --- |
| 1 | 抽屉里只保留一组「侧聊」。候雨亭显示为普通会话行，待办数量移回日程语境。 |
| 2 | 打开抽屉时聊天向右让位。底部依次为设置、会话与消息搜索、新建会话。点结果回到原会话或原消息。 |
| 3 | 权限首页用操作确认规则代替测试及演练权限清单。 |
| 4 | 默认在重要操作前询问。需要更严格时可选每次执行工作目录命令前询问，结果以服务端保存的选择为准。 |
| 5 | 管理访问按已有能力列单行名称和状态。只显示可用的工作目录、定时任务及已配置来源。 |
| 6 | 能力详情沿用返回、图标、名称、当前状态与操作的结构。手机系统通知由实际设备入口管理。 |
| 7 | 记忆页用 Sonetto 标识和已有的记忆条目，支持查看来源、更正和忘记。 |
| 8 | 已交付原件阅读页使用返回、文件名和下载入口，预览与下载对应同一版本。 |
| 9 | 已发送的引用右对齐，显示「你回复了 Sonetto」、最多两行原回复摘录和独立正文。点摘录回到对应气泡。 |
| 10 | 旧格式的引用仍显示为摘录和正文。新消息只保存正文和同会话内的原回复引用，助手从原回复取得上下文。 |

Muse 图中的连接器、身份文件编辑及应用权限示例只作布局参考。Sonetto 使用实际可用的功能和系统状态。

## 用户任务与范围

Sonetto 是常驻的私人 AI 助手。用户用自然语言交代事情，离开后助手继续做，回来可以从手机或桌面看到真实进度、同一份成果和需要自己决定的事项。开发监督是这种使用方式的一项能力。生活日程、资料和自动触发沿用同一个对话与投递入口。 [原始策划](PRODUCT-SPEC.md) · [功能与源码走查](docs/round-2/product-backend-spec.md)

| 需求 | 用户可获得的结果 | 当前证据和边界 |
| --- | --- | --- |
| U1 · 交代后离开 | 手机发送候雨亭交代。收到明确回执，关闭界面后服务仍推进，回来看到当前一步和可展开的详情。 | 本机手机宽度 Chrome 发出交代并关闭，独立桌面客户端读回同一消息与任务。 [接口](docs/lovable-handoff/06-api-contract.md) · [本机联测](../sonetto-round-2-coordination/evidence/s5-light-folio-live-exact.log) |
| U2 · 复查同一份成果 | 从原消息读第 03 版结果、两个来源、待核项及原件。预览失败仍能下载该版本。 | 本机回环核对第 03 版预览正文、文件身份、版本及下载字节。 [文件](src/files.ts) · [本机联测](../sonetto-round-2-coordination/evidence/s5-light-folio-live-exact.log) |
| U3 · 决定一次 | 从原位和「待处理」打开同一审批。看到要替换的对象、第 02 版与第 03 版、后果、有效期、确认一次和拒绝。决定已收、执行中、完成分别有反馈。 | 真 SQLite 回环验证两处读取同一审批、显式批准一次、拒绝保留原版、旧深链和失权分支。 [审批与待处理](docs/lovable-handoff/06-api-contract.md) · [后端回归](test/houyuting.test.mjs) |
| U4 · 继续上一件事 | 桌面打开同一会话、任务、成果版本和审批。断网显示最后确认的信息，恢复后接上同一对象。 | 本机独立浏览器核对丢回包和离线后只读恢复同一回执。真实设备、跨网和远程身份待实测。 [同步](src/sync.ts) · [本机联测](../sonetto-round-2-coordination/evidence/s5-light-folio-live-exact.log) |
| U5 · 需要我时叫我 | 正式首版 App 在后台或锁屏时，对需要本人决定的审批主动发系统通知。点开直达当前原审批。旧通知会说明已处理、过期、撤权或来源变化。 | 本机已验投递记录、设备解析和网页落点，Android Debug 构建与单测通过。华为后台送达、锁屏、冷启动和真实跨网待真机实测。 [Android 调试证据](../sonetto-round-2-coordination/evidence/s5-b3-main-android-verify.json) |
| U6 · 按时或有变化时继续 | 在原聊天安排定时或登记文件变动。经确认后由同一机制唤醒，只执行获准的读取，结果还在原聊天。 | 实际宿主配合离线模型已验收。天气用合成数据，文件用获准本机登记来源。公网、生产模型与手机推送另验。 [原子能力](docs/round-2/atomic-capabilities.md) · [回环验收](test/wake-execution.test.mjs) |

生活回归沿已有上课提醒故事覆盖课表、早报、站内投递、静默、过期与去重。公开天气、实际执行器、远程权限、备份恢复与其他生活能力按各自证据验收。完整范围、源代码与设计资料仍可从 [现有功能方案](docs/round-2/product-backend-spec.md)、[核心源码走查](docs/round-2/backend-source-core.md)、[生活与设备源码走查](docs/round-2/backend-source-services.md) 和 [重建说明](RECONSTRUCTION.md) 查阅。

## 适用于 Sonetto 的设计原则

已经逐条审查 product-planning 的 P01–P49。表内列主张、落实位置与检验；是否应用由实际任务和触发条件决定。

| 原则 | Sonetto 的选择与理由 | 可观察的检验 |
| --- | --- | --- |
| P01 待完成的工作、P02 结果优先、P03 验证式学习、P04 指标失真 | 从「交代后离开，回来接同一件事」评估价值。先以候雨亭发现契约断点，以任务结果衡量，接口数量和测试总数只能辅助判断。 | A1–A4 用同一组 ID、同版文件及真实回执走通。 |
| P05 简单性、P06 当前需求、P07 单一知识来源、P08 谨慎抽象、P09 从可工作的系统演进 | 先走现有聊天、任务、审批、文件、同步。共用账本是对象及版本的权威；用第二种真实触发检验应否抽出新能力。 | 选项在同一版本落到同一个审批对象；旧试用和现有唤醒回归仍通过。 |
| P10 单一职责、P11 高内聚低耦合、P12 信息隐藏、P13 可组合性、P14 最小完备原子能力集、P15 机制与策略分离 | DSH 运行会话，Sonetto 管任务归属、版本、授权和回执。用时钟或文件事件唤醒，再组合对应只读工具和投递。触发策略可不同，持久去重、权限和恢复共用。 | 天气与登记文件两条已有证据。新增领域场景先写出可复用组合、成本与具体缺口。 |
| P16 可扩展、P17 可替换、P18 接口隔离、P19 依赖倒置、P20 端到端、P21 组织与接口、P22 模块化单体 | 现有 DSH 与执行器适配、天气来源、界面和设备边界有真实消费者。换适配器须保持状态、错误、恢复契约。维持同一后端账本，外部执行和设备按实际进程边界隔离。Codex 管契约和前端实现，Lovable 专审视觉和交互。 | Mock 与实际后端用同一对象模型；正式客户端用实测应答；两端重试与重连能从原状态核查。 |
| P24 幂等、P25 持久状态、P26 有限重试、P27 可观测性、P29 已有调用方依赖 | 任务、回执、相同触发和写入去重沿现有语义。普通消息缺重试证据时，先查原记录。区分已失效、明确失败、结果未知，沿原 ID 对账。 | 双端同时批准至多一次；旧游标、乱序、重启、丢回执和事务故障各有结果；日志用 ID 串起事实。 |
| P30 最小权限、P31 纵深防御与安全默认、P32 有边界的自主性 | 后台只获任务所需数据和工具。审批绑定对象、版本、时效与一次决定；发前复核，客户端仅显示允许的动作，服务端检验实际授权。 | 拒绝、过期、撤权、旧版不触发操作；通知只提示有待决定，点开重新核对权限与有效性。 |
| P33 渐进披露、P34 真实状态、P35 用户控制、P36 一致语义、P37 可访问性、P43 识别优先、P44 内容相关性 | 输入、当前动作及审批直接可达，详情和低频操作按需展示。手机、桌面和通知使用同一对象。界面区分等待、执行、停止请求和最终回执。 | 长按、右键、键盘与辅助技术都能找到对象操作；离开或取消后回原焦点；慢网保留最后可核结果。 |
| P45 视觉层级、P46 知觉分组、P47 排版角色、P48 语义配色、P49 品牌与操作 | 用《重返未来：1999》研究建立阅读面、排版节奏、局部光线、材质及品牌符号。状态和动作有明确语义，日常对话维持稳定读序。 | A5 在相同内容和视口作两套配色对照，单独评价阅读、操作与风格。 |
| P38 纵向切片、P39 决策记录、P40 契约及实际验证、P42 可逆决策 | 先交付一条完整旅程。以本页、决定记录及原文追溯取舍。合成测试、实际操作、视觉评审与真实设备分别记录。 | 每道门绑定版本、实测步骤和结论。候选与重建改动逐文件核对，样例与真实后端应答可追溯。 |
| P23 微内核与插件、P28 服务级目标、P41 渐进迁移 | 按条件使用。需要外置控制台时才选插件边界；公网和真机路径跑通后按实测制定服务目标；正式前端接线时以同契约逐段替换旧试用入口。 | 插件缺席不影响主线。通知先核对真机实际送达及失败边界，再定量化门槛；旧页回归与新前端交接各留证据。 |

复用证据及许可见 [RESEARCH.md](RESEARCH.md) 和 [第三方声明](THIRD_PARTY_NOTICES.md)。Muse 用于核对产品行为、交互和协议；DSH 的锁定实现直接承担运行与时间原语；DSH Bot、Tobs 与 DSH Go 依对应任务复核。遇到适配条件不成立，记录具体缺口和更小的备选。

## 代表界面与后台审批通知

| 对象和时机 | 用户直接看到或操作 | 权威状态与异常反馈 |
| --- | --- | --- |
| 手机对话、当前任务 | 左助手右用户，输入与发送直接可达，进度占一行并原位更新，点开看阶段和证据。复制、分享、编辑、删除和另开侧聊按对象菜单出现。 | 提交回执与任务建立分开核对；断网显示上次确认状态，未知发送等对账。手机长按，桌面右键，键盘与辅助技术有等价入口。 |
| 成果与原件 | 原气泡的第 03 版材料，先看标题、结论、来源和待核项，再预览或下载。 | 同一文件 ID 与版本。预览不可用时保留同版下载，返回原消息与原焦点。 |
| 正在等待决定 | 原位与「待处理」共用审批对象。对象、版次、影响、到期和拒绝与确认一起显示。 | 决定和执行各自收到回执。拒绝、旧版、过期、撤权时说明为何不能执行。若展示数量，只算当前可决项。 |
| 手机系统通知 | 首版在获准权限下于 App 后台或锁屏主动送达。点开后从当前会话直达审批。通知栏默认用通用提示保护细节；权限拒绝、关闭或设备离线时，事项继续在站内可查。 | 提议复用持久投递与相同审批 ID。通知不承载批准动作；落地后读取最新审批及会话范围。验证同一通知重复、错用户、失效、已处理、冷启动和恢复。待确认真实设备和网络后选送达方式。 |

**真机送达的候选方案。** 现有 Kotlin WebView 有通知权限、前台补收和从提醒回跳的能力。后台和锁屏优先验证目标华为机型上的 HMS Push Kit 系统通知与点击入口。AppGallery Connect 项目、包名、签名指纹、推送权限及目标机是测试依赖，独立于用户打开「手机提醒」的设备许可。测试 APK 可先在获准真机安装和收测试通知，正式锁屏分类等实际平台权限及设置确认。普通通知权限被拒、设备离线或审批已结束时，保留站内查看与最新状态；点击先按设备身份及待处理 ID 取回有效审批。此为候选路线，实际设备送达、分类和生产接入待测。 [当前 Android](android/README.md) · [Huawei 集成](https://developer.huawei.com/consumer/en/codelab/HMSPushKit/index.html) · [真机测试](https://developer.huawei.com/consumer/en/doc/hmscore-guides/android-basic-sendtestmsg-0000001087842114/) · [点击定位](https://developer.huawei.com/consumer/en/doc/hmscore-guides/andorid-basic-clickaction-0000001087554076/) · [华为通知分类](https://developer.huawei.com/consumer/cn/doc/hmscore-guides/message-classification-0000001149358835/)

## 《重返未来：1999》视觉与验收依据

视觉方向已确认并持续适用。Lovable 交接需要原研究 A/B、已选参考和原批注。研究转译到页面的布局、配色、排版、材质、光线和符号。配色对照选定暖墨暗环境＋暖纸为默认。具体色值、字体、符号草案与导航微光继续在样板中验证。

| 研究证据 | 转成页面上的设计要求 |
| --- | --- |
| A-U002 的冷暗环境、暖光焦点、精细线条；用户喜欢安静的雨天空间与顶栏图形。A/B 报告也记录不同色温可维持共同读序。 | 候雨亭做蓝灰暗处＋暖纸、暖墨暗处＋同类暖纸两套，保持内容、布局、密度、交互状态和视口一致。环境色、阅读面、两个气泡、强调、正文、焦点和风险分别立项。 |
| A 的综合报告 A1/A3/A4 讨论标题、现代对齐、材料与阅读分工。用 A-S031、A-U033 和 A/B 邮件样式看正文、来源、附件及题名关系。 | 对话保持干净稳定的字距、换行和段落。成果可有更鲜明的题名与层级，先排清标题、摘要、来源、版次、原件，再试低强度哑光、纸感与浅阴影。用无纹理对照排查长文和弱字可读性。 |
| A-P003 只有一束光指向当前对象。原批注问 Tab 光线是否随切换保留或减弱。 | 导航高光只在当前项小范围探索，静态选中和键盘焦点始终清楚。先对比「保持微光」与「减弱并保留静态标记」；减少动态时立即切换。 |
| A-S031 的斜向节律和 B-C001 的收笔可支持原创符号。色卡报告给有其他角色共用色彩与纹样的反例。 | 十四行诗以原创抽象形状表达，在小图标下仍能辨认。角色、脸、原签名、游戏标识等素材只作私有研究参考。用户选择后再确定是否用于品牌或成果签发。 |
| Muse 的左右气泡、紧凑输入和稳定的文字选择。旧试用页的实际审批截图展示了对象入口，也暴露重复提示和密度问题。 | 沿用消息样式 C、状态表达 A、材质 A。审批包含真实对象与后果，按钮与主题协调。删去占首屏的大题签及重复跳转。 |

交付 320、390、430 px 手机与 1280 px 桌面的同内容样板和实际操作。检查软键盘、长中文与混排、文件名、焦点还原、长按与滚动、键盘菜单、200% 缩放和减少动态。沿既有规范验正文与弱文字 4.5:1、关键焦点和非文字状态 3:1。自动检查、实际操作、用户视觉选择独立记证。 [调研原件与压缩包](research/sonetto/visual-research/README.md) · [研究 A 综合](research/sonetto/visual-research/1999-originals/synthesis.md) · [研究 A 产品转译](research/sonetto/visual-research/1999-originals/product_translation.md) · [研究 B 报告](research/sonetto/visual-research/research-b-recovered/Sonetto_Research_B_HTML_Extract/reports/product_translation.md.html) · [选图与原批注](docs/lovable-handoff/03-reference-image-index.md) · [视觉规范](docs/lovable-handoff/02-visual-design-guidelines.md) · [交互规范](docs/lovable-handoff/07-interaction-guidelines.md)

首份候选视觉退回。先改手机对话、同一审批和 03 版原件三处。以 A-U002 的暗处层次与细金属线重新组织导航及暖纸阅读面，删除占首屏的口号题签，保留实际会话标题。用 A-P003 的单一局部暖光指向当前操作，切换后保留清楚的静态标记。用 A-S031 的题名与档案读序重排 03 版成果，保留真实摘要、来源、待核项、文件版次、预览和下载。B-C001 的连笔与收笔转成原创抽象形状，并在小尺寸确认辨识度。复验需提供同内容、同状态、同视口的修前和修后对照，逐项标明原批注与实际界面，确认环境、导航与原件均有可见变化。 [旧版聊天](docs/lovable-handoff/assets/audit/02-mobile-chat.jpg) · [首份候选手机画面](../sonetto-round-2-coordination/evidence/s5-front-23fae8f/390-ink.png)

资料库 `muse` 的四张原始实机图已读回，聊天直接按前两张取样。同一角色连续分泡、同侧对齐、紧密成组，换角色留空；助手靠左、用户靠右，长消息顺着原读序换行；紧凑输入和导航固定在底部，手动浏览旧消息时按需跳到最新。目标两图借鉴明确标题、低密度摘要和正文下的活动时间线，用于现有的单行进度与展开。暖墨环境、局部光、线稿、成果纸面和原创符号以研究原批注落实。下载的实拍原件留在本机，作为私有 Lovable 附件，不入仓。验收先核对手机气泡流，再比对同任务的三处实际画面。

## 实施、放行与验收

| 验收 | 前置条件、操作与通过证据 |
| --- | --- |
| A1 · 交代与离开 | 手机尺寸的独立客户端在本机实际后端发候雨亭原话。拿到消息、回合和任务 ID，关闭客户端。服务继续到可验证的成果或真实等待原因。 |
| A2 · 原消息与同版成果 | 桌面客户端接入同一后端和会话，从原消息或任务找到同一个第 03 版。两条虚构来源、待核项、预览和下载原件可查；校验文件版本及字节指纹。 |
| A3 · 审批与一次结果 | 同一条工作形成一项绑定第 02 → 03 版的演练替换审批。原位和待处理读同一审批，两个客户端并发确认只成功一次。验证拒绝、过期、旧版及撤权，明确保持原版，并从实际回执取得最终结果。用隔离合成样本。 |
| A4 · 双客户端断线续接 | 断开一个客户端并让服务推进，另一端操作后再恢复。用快照/游标查回同一对象，验证过期、晚到响应与未知写入，证明没有重复操作或错误跳转。 |
| A5 · 正式体验 | Codex 用同一条故事和契约实现正式前端，以 Muse 实机聊天、原研究和同内容截图验证。由 Lovable 审查是否呈现原图的氛围、有哪些通用模板痕迹，并给出可落在具体对象的大胆设计。结合实际操作和无障碍矩阵复验。 |
| A6 · 集成 | 后端实际应答、测试、前端候选及截图绑定各自版本。经理在本机读取 `lovable-dev` 的实际 Git 差异，检查构建、测试、Lint 与限界，通过 PR 对接 `main`。 |
| A7 · 首版真机审批通知 | 真机允许通知，App 在后台或锁屏，服务器产生一项仍可决定的审批。记录系统通知送达和冷启动定位；回到同一审批与当前版本。重复事件仅一条通知，拒绝、过期、撤权、他端已处理时能查到真实状态。另跑权限关闭、断线恢复和真实跨网。 |

1. **当前 · 本机后端。** Codex 维持经理与单一后端写入者。先跑可复现的 [候雨亭样例](../sonetto-round-2-coordination/houyuting-mock-s1.json)，用实际服务证明 A1–A4 的对象关系、行为和恢复。样例里的展示字段为规格输入，现有接口各自通过的测试也需要在同一旅程核对。两份独立本机客户端通过后即可交接，真实手机跨网按 A7 单独验收。
2. **后端通过 · Codex 实现，Lovable 专审。** Codex 写页面、组件、交互和前端适配，运行真实回环并提交视觉实拍。Lovable 在同一个已授权 Sonetto 私有项目用只读计划模式审查实拍、原图和原批注，派工写「若当前可用，优先使用 Claude Opus」。意见需指到具体屏幕、控件、参考和可验证的改法。验收绑定 Git 版本，正式集成使用 PR。原始分工和派工底稿完整保存在第二轮原文。
3. **正式首版 · 真机与真实环境。** 审批通知与回原审批是发布验收项。Codex 负责服务端投递、权限、设备接入、原位审批与工作台落点，再通过实机核对。产品发布、真实账号和远程入口按实际条件确认，POSIX 锁及真实执行在具备完整隔离的 Linux 验证。

用户决定与版本记录以 [DECISIONS.md](DECISIONS.md) 为准。后端保留本机未提交重建基线，冻结时记录实际改动和 SHA-256。仅当同一对象、实际成功和失败路径证据齐备时放行。日志与历史证据仍在原协调目录，最新结果回填 [PROGRESS.md](PROGRESS.md) 顶部。

Lovable 专审先确认能直接看见哪张实拍和原图，再用图中可复查的细节支撑判断。照片、原图、原批注和样板提交随审稿一起记录。列出具体屏幕位置、对应参考结构、模板感的原因、改法和对照验收。每轮带三个不同方向，至少挑战一次整体构图或同一成果跨界面的读序。Codex 复核证据后实现及联测，当前审查用独立草稿承载。

## 当前工作包 S5-B1 · 候雨亭后端闭环

**INTEGRATED** · W1 已交付并释放。隔离候选 56 项中 55 通过、1 项 POSIX 锁跳过。经理用 Chrome 两个隔离上下文复验 6 项全部通过，逐文件核对后合入本机主仓。 [候选](../sonetto-round-2-coordination/evidence/s5-houyuting-candidate.json) · [双客户端](../sonetto-round-2-coordination/evidence/s5-manager-browser.log) · [真实接口](docs/lovable-handoff/06-api-contract.md#候雨亭的一条合成任务)

原执行租约为单写 W1。执行方为原隔离后端员工，目录 `D:/MovedData/codex-worktrees/sonetto-foundation/muse-local`，Git 底点 `431504296462d13ca8508ec2aa92206cc414d6d8`。经理只写指南、验收与集成。源文件已与本机主仓逐文件对齐。排他写入范围及原文件散列见 [冻结基线](../sonetto-round-2-coordination/evidence/s5-houyuting-baseline.json)。

- **已核对的缺口**。旧 HTTP 合成演练的聊天、PDF、目标和命令审批属于不同记录。候雨亭 JSON 中的 `demo-*` 是设计样例标识。普通聊天当前只接入纸星任务。任务中的执行器回合会更新，另需保留原聊天消息归属。成果确认接口当前确认结果版次，候雨亭的「替换一次」还需要实际更新演练对象及核对执行回执。 [运行入口](docs/lovable-handoff/api/mock-data/run-local.mjs) · [模型工具](src/development-tools.ts) · [任务服务](src/development.ts)
- **实现交付**。用现有聊天、任务执行器、文件、权限与同步，补齐一个受限候雨亭合成样例。真实回合明确创建任务，文件保留两条来源与独立核验，同版原件可下载。持久审批指向唯一演练目标与预期版次；核对授权并原子记录一次替换和同一回执。用原有对象或确有必要的兼容扩展保留 ID 与状态，失联先查回结果。正式界面的实现权仍归 Lovable。 Windows 双客户端用真实服务模块、SQLite 和官方 DSH Host 的回环组合；生产启动入口的 POSIX 锁及完整 Linux 隔离单独验收。
- **验收与资源**。员工在隔离数据上构建并跑该故事 HTTP 回归，覆盖两个客户端、同一身份、撤权、拒绝、过期、重复及重启。经理复核冻结候选，在两个独立浏览器上下文验证 A1–A4，再交 Lovable。未授权真实数据、外部写入和部署。

## 当前工作包 S5-F1 · Lovable 正式首条旅程

**IN_PROGRESS** · 原 Sonetto 私有项目已接收任务。已实地确认 GitHub 活动分支为 `lovable-dev`，派工前提交为 `9344a06`。消息 ID `umsg_01m7dwwdccfn6sx58yx3bhgx6a`。输入含候雨亭合成故事、Windows 回环实际契约、研究摘录和四张已选参考图的原批注。派工注明「若当前可用，优先使用 Claude Opus」。 [编辑器](https://lovable.dev/projects/86ee0286-0b2b-4b8b-8c9b-5fb7e8cf29a7)

本机主仓全量 278 项中 271 通过、0 失败、7 项 POSIX 文件锁和 Landlock 用例跳过。HTTP Mock 自检通过。正式预览与 GitHub 拉取绑定 Lovable 的实际交付提交。 [全量回归](../sonetto-round-2-coordination/evidence/s5-main-full-test.log) · [HTTP Mock](../sonetto-round-2-coordination/evidence/s5-http-mock.log)

- 首份候选 `23fae8f` 已在原项目编辑器看到预览，在本机构建和测试通过（18 项），Lint 0 错误、6 条已有警告。Chrome 用 320、390、430、1280 px 检查两套配色，正文一致、主要区块坐标一致、无横向溢出，所测文字及焦点色达对应阈值。使用演练时可下载原件并核对指纹，正常审批能执行一次，拒绝、到期、改版和撤权保留原版。 [浏览器](../sonetto-round-2-coordination/evidence/s5-front-23fae8f-browser.log) · [同内容对照](../sonetto-round-2-coordination/evidence/s5-front-23fae8f-theme.log)
- Chrome 复现 `unknown` 演练在用户没有批准时从 02 版变成 03 版并生成回执；原消息菜单按 Escape 后丢失焦点。正式页面还缺实际回环接口，审批传输层误读应答。修正已交 Lovable，消息 ID `umsg_01m7dy4vvtfrdsyem22r68prp8`。下一轮以两独立浏览器实际发送与批准、原件、丢回执和原位页只读验证，继续同步至 `lovable-dev`。 [焦点复现](../sonetto-round-2-coordination/evidence/s5-front-23fae8f-focus-repro.log) · [真实接口](docs/lovable-handoff/06-api-contract.md#候雨亭的一条合成任务)
- 接线候选 `25bd281` 已读回并同步本机。构建、31 个前端测试和差异空白检查通过，Lint 0 错误、6 条已有警告。浏览器复验确认演练未批准时只读、显式批准一次和菜单按 Escape 回焦。真实回环已通过手机宽度发送、独立桌面接续同一消息和审批、原版下载指纹。实际预览应答是结构化段落，候选按单一字符串解析。审批请求漏传会话及版本，拒绝动作字符串和后端不一致，实际替换被拒绝。 [演练回归](../sonetto-round-2-coordination/evidence/s5-front-25bd281-fixture.log) · [真实接口实测](../sonetto-round-2-coordination/evidence/s5-front-25bd281-live-targeted.log)
- Lovable 已接四张 Muse 实机图与新版视觉及已知契约修正，消息 ID `umsg_01m7dyynq0ebfsc3djcdfzyzfv`。保持私有项目，后续通过同内容、同状态、同视口对照及双客户端实测复验。 [手机视觉复验步骤](../sonetto-round-2-coordination/tmp/s5-muse-mobile-visual-acceptance.md) · [双客户端脚本](../sonetto-round-2-coordination/tmp/s5-live-web-proof.mjs)

**分工变更后，Codex 负责实现。** Lovable 原返工已结束，GitHub `lovable-dev` 为 `a045c32`。本机从已复验的 `25bd281` 建 `codex/sonetto-muse`，候选 `64645eb`。按四张 Muse 图重排同侧连续气泡、底部输入和导航，暖墨环境连续，暖纸成果和审批接在原回合。修正实时预览与版本审批请求，两个独立浏览器真实联测 3 项通过，含原件逐行、丢回执后的唯一真实决定、拒绝和错误深链。 [真实联测](../sonetto-round-2-coordination/evidence/s5-codex-muse-live.log) · [手机对话](../sonetto-round-2-coordination/evidence/s5-codex-muse/390-ink-chat.png) · [审批](../sonetto-round-2-coordination/evidence/s5-codex-muse/390-ink-approval.png) · [原件](../sonetto-round-2-coordination/evidence/s5-codex-muse/390-ink-artifact.png)

Lovable 专审返回，消息 ID `umsg_01m7e0g9h9fe3tkbq0meh0rb57`。Lovable 在同步分支 `b5415dc` 仅新增 `.lovable/plan.md`，报告认为色温和成果读序有进展，环境层次、通用导航、贴片光带和常驻演练控件仍像模板。其运行记录表示上传图片未能直接读取，具体反馈经 Codex 根据原图和实际页面核对。三项大胆提案为细线控件与单束追光、03 版档案、俯视工作台。采用原创细线底栏、03 暖纸版签、实义的 02→03 双版签和边缘冷光，演练控件收入菜单。保留底栏的单手可达性。已产生本机候选 `6b7b639`，留存修前修后实际画面。 [Lovable 审稿提交](https://github.com/GURA948/sonetto-web/blob/b5415dce0d288b7a97dd935bf93fccf2e15a3112/.lovable/plan.md) · [新版手机](../sonetto-round-2-coordination/evidence/s5-codex-muse/390-ink-chat.png) · [新版审批](../sonetto-round-2-coordination/evidence/s5-codex-muse/390-ink-approval.png)

**GitHub 草稿验收。** 保留两个开发分支的 Git 历史和 Lovable 审稿，选用通过实际回环的 Codex 界面、审批和文件校验。把同会话最近消息、已删回合剔除和原对象深链纳入候选。构建、32 项前端用例、3 项同源真实联测通过，Lint 0 错误、6 条已有警告。通过实际键盘验收调整审批纸面的焦点对比，蓝灰 6.48:1、暖墨 5.95:1。Chromium 的触摸长按、滑动时不唤出菜单、鼠标右键、回焦和一半可用视口重排均通过。已快进推送 `65924eb` 并读回 Lovable 同一提交，在私有编辑器看到了新版实际 iframe。草稿 PR 头与同步分支一致，目标 `main` 为 `9344a06`。 [草稿 PR #1](https://github.com/GURA948/sonetto-web/pull/1) · [双色证据](../sonetto-round-2-coordination/evidence/s5-front-pr1-final-study.log) · [对比度](../sonetto-round-2-coordination/evidence/s5-front-pr1-final-contrast.log) · [交互](../sonetto-round-2-coordination/evidence/s5-front-pr1-input-gestures.log) · [真实联测](../sonetto-round-2-coordination/evidence/s5-front-37298ab-live.log)

**新版视觉专审。** Lovable 接收 `65924eb` 的手机对话、审批、原件及桌面双色对照，另外收到四张选图原件、原批注以及四张 Muse 实机对照。使用私有隔离草稿 `drft_01m7e23wd4f8hsk3b4p9hmb7an`，审稿消息 `umsg_01m7e293xvf27r1xypgc056gr2`。草稿的旧代码仅用于隔离，评价对象按附件版本冻结。 [新版实拍](../sonetto-round-2-coordination/evidence/s5-front-pr1-final) · [原批注](docs/lovable-handoff/03-reference-image-index.md)

- 已取回审稿 `699942c`，草稿差异仅含两份审稿文件和一张方案示意图。Lovable 逐图描述了 A-U002 倾斜的票根与冷光、A-S031 左右交替的内容，以及 Muse 的悬浮跳转和活动节点。原件页的题名与读序最贴近参考，聊天的输入、背景网格和待处理页面的空区距离较大。Codex 对照实际界面，接受网格和两张纸卡割裂的问题。底栏已实现原创线稿，仍可改进辨识度。原件触底实测正文完整可见、可回焦，标题层级仍可改进。 [审稿原文](../sonetto-round-2-coordination/evidence/s5-front-pr1-final/Lovable-视觉专审.md) · [原件滚动实测](../sonetto-round-2-coordination/evidence/s5-front-audit-document-scroll.log)
- 方案包括连缀成果和一次审批的票根、只照当前需要关注对象的工作台，以及随工作进度和消息切换的桌面侧轴。下一轮优先试票根，把同一份第 03 版做成三处都能辨认的对象。保留对象、原版与目标版、明确后果、独立预览和授权动作、实际回执、原件与原焦点。阶段和事件只采用服务实际提供的状态。

**票根候选 `baf4aef` 已同步至草稿 PR #1。** 预览、确认和拒绝为独立操作。原消息和待处理仅根据同一会话内的文件 ID、文件版本和成果版本合卷。缺字段或版本变更时分开，已经打开的预览保持选择时的原件版本。未知决定显示在原审批内且禁用写入。38 项前端测试、TypeScript、构建、Lint（6 条已有警告）、真实双客户端 3 项、双色同内容 10 项及键盘复验通过。320/390/1280 Chrome 下票头一致，320 首屏读到完整票头，390 从对话顶部需滚动才能看到确认与拒绝，从待处理可直接点击。Lovable 读回同提交，另在私有草稿收到实拍复核，消息 `umsg_01m7e3jhhme4ws4j9drprbb6a7`。 [真实回环](../sonetto-round-2-coordination/evidence/s5-folio-live.log) · [实拍](../sonetto-round-2-coordination/evidence/s5-folio-agent-final) · [同内容对照](../sonetto-round-2-coordination/evidence/s5-folio-study-final.log)

**实拍复审。** 在 Lovable 实际私有编辑器的待处理视图打开第 03 版原件，读到正文与下载入口。独立审稿 `120d598` 确认三处票头能识别为同一成果，指出审批纸面仍重、桌面演练重复导航及版次，落点链接用的是开发术语。下一轮在已选暖墨体系压缩纸面并消除重复，对话保留原位明确授权；审稿提议的常驻浮动授权条会靠近发送，先验可访问的站内入口与滚动路径。 [私有预览核对](../sonetto-round-2-coordination/evidence/s5-folio-lovable-editor.log) · [复审原文](../sonetto-round-2-coordination/evidence/s5-folio-agent-final/Lovable-票根复审.md)

**A6 工程集成完成。** 最终提交 `8fce05f` 将暖纸收在约 69 px 的票头，审批在暗底呈现原、目标版和明确后果。桌面保留左侧当前任务导航，窄屏保留底栏。独立审批页仍能从更多选项打开，原件阅读区可见演练说明。Chrome 390、1280 和原生 200% 通过，Tab 所到的审批焦点不被滚动渐隐遮盖。390 从对话顶部进入需要滚动才能完整看到两个按钮，待处理首屏可直接操作。38 项测试、类型检查、构建、Lint（6 条既有警告）、3 项本机真实回环通过。私有 Lovable 编辑器看到同候选票头和当前任务导航。GitHub PR #1 合并后核对实际 `main` 为 `0e3b78c`，包含 `8fce05f` 且文件完全一致，Lovable 仍未发布。 [合并证据](../sonetto-round-2-coordination/evidence/s5-light-folio-merged-pr.json) · [本机联测](../sonetto-round-2-coordination/evidence/s5-light-folio-live-exact.log) · [浏览器与缩放](../sonetto-round-2-coordination/evidence/s5-light-folio-review.log) · [私有预览](../sonetto-round-2-coordination/evidence/s5-light-folio-lovable-editor.log)

合并后的同内容双色对照在 320、390、430 和 1280 px 共通过 20 项浏览器检查。 [双色记录](../sonetto-round-2-coordination/evidence/s5-light-folio-widths.log)

## 当前工作包 S5-B2 · 审批通知与原位回跳

本机预研已核对，当前批准仍沿候雨亭真实 SQLite 事务。先验同一审批的通知与回跳。保留现有普通命令恢复语义。

**已集入本机。** 员工在 `D:/MovedData/codex-worktrees/sonetto-foundation/muse-local` 完成 23 项专项和相邻测试。经理按七项基线及候选 SHA-256 复核复制到 `D:/Codex/muse-local`，保留现有未提交改动。组合全量 279 项，272 通过、0 失败、7 项 Windows POSIX 和 Landlock 相关用例跳过。HTTP Mock 自检通过。 [全量](../sonetto-round-2-coordination/evidence/s5-b2-main-full.log) · [七个文件的校验](../sonetto-round-2-coordination/evidence/s5-b2-integrated.json) · [通知及回跳专项](test/approval-notifications.test.mjs)

- 与候雨亭审批在同一事务登记投递，复用现有 outbox、稳定 ID、同一设备只送一条和有限重试。用审批绝对截止时间，发送前重查设备许可、来源、版本、撤权及处理状态。已明确受理后停止主动重发，丢回执按原投递核对。对某一通知的传输结果和实际系统展示分别留证。 [审批创建](src/development.ts) · [投递账本](src/delivery.ts)
- 锁屏文案只提示有待决定，通知内容携带一枚投递 ID。点击以已验证的设备身份读原会话、原消息、审批和当前状态。处理、拒绝、到期或撤销后仍可在有权限的原入口查看最新结果。删除或错设备时查不到内容。存量会话、文件和审批仍使用同源权限。备份副本不复用设备凭据、旧通知和待发尝试。 [现有恢复](src/portability.ts) · [现有 Android 入口](android/README.md)
- Windows 验收用两台模拟设备身份、实际回环与 SQLite、可控制的通知通道。测试重启、到期、失权、重复和在途迟到回执。随后在获准的华为设备和 AppGallery Connect 应用验证真实同一通知、后台、锁屏、冷启动和当前审批。厂商支持同 `tag` 覆盖已显示的通知，适用版本和实际只显示一条需在目标机核对。 [华为通知覆盖](https://developer.huawei.com/consumer/en/doc/HMSCore-Guides/android-disp-overwr-0000001050042077/) · [真实 HTTP 验收脚手架](test/houyuting.test.mjs)

## 当前工作包 S5-B3 · Android 审批点击

用 B2 已冻结回环契约验证现有调试 App 的点击入口和断网恢复。员工排他写入 Android 壳和对应 Kotlin 单测。入口仅接固定 URI 的投递 UUID，与现有前台提醒链独立。先持久记录用户点击，由内部 App 用设备凭据读取回环接口重建同源正式审批地址。迟到响应不覆盖更新点击，离线和缺配置可重试。旧通知按服务返回查看同一审批。实际 HMS 队列、签名、身份网关、真机和后台锁屏继续按 A7。

本机同源联测助手通过自检。根服务从真实 DSH 和合成模型建立审批并触发投递；匹配设备身份取回同一投递与审批，正式前端同源页面应答 200。不带设备凭据的请求返回 404。 [脚本](../sonetto-round-2-coordination/tmp/s5-android-approval-companion.mjs) · [自检结果](../sonetto-round-2-coordination/evidence/s5-android-approval-companion.log)

**已集入本机调试候选。** 六项按 SHA-256 合入，主清单保持原样，审批点击入口只写入 Debug 清单。主仓离线构建成功，7 项 Kotlin 单测全过。实际打包的 Debug APK 注册审批 URI 且 `MainActivity` 私有，Release 合并清单没有调试审批入口。当前 ADB 没有在线设备，AppGallery Connect 应用和 HMS 正式推送尚待接入。 [合入校验](../sonetto-round-2-coordination/evidence/s5-b3-integrated.json) · [本机打包校验](../sonetto-round-2-coordination/evidence/s5-b3-main-android-verify.json) · [落点复验](../sonetto-round-2-coordination/evidence/s5-folio-notify-resolver.log)

用户本轮反馈暂时都不方便准备华为设备和 AppGallery Connect 应用。等资源实际可用时再约真机，A7 保持需实测。

## 当前工作包 S5-B4 · HMS 服务端投递

**已集成本机。** 21 项配置、适配器及真实回环专项全部通过。注入厂商应答验证错安装隔离、丢回包重试用同一标签、剩余 TTL 缩短、明确受理后停止重发。OAuth 未返回时的拒绝、设备撤权和到期均未发下行请求。Windows 全量 291 项中 284 通过、0 失败、7 项为 POSIX 文件锁和 Landlock 跳过。 [候选校验](../sonetto-round-2-coordination/evidence/s5-b4-candidate-integrated.json) · [专项](../sonetto-round-2-coordination/evidence/s5-b4-main-targeted-final.log) · [全量](../sonetto-round-2-coordination/evidence/s5-b4-main-full.log) · [HTTP Mock](../sonetto-round-2-coordination/evidence/s5-b4-http-mock.log)

- 主入口可选接入华为 Android v1。默认关闭，显式配置时使用已获准的应用 OAuth Client ID、Client Secret 和一对已同意接收通知的安装 ID 与 HMS Token。其他安装不会收到推送。变更设备时撤销旧安装并重新登记，旧投递不会改送新设备。服务端凭据不进入 DSH 子进程或数据备份。 [启动配置](src/config.ts) · [适配器](src/hms-approval-push.ts)
- 复用现有 SQLite 投递队列。OAuth 完成后及换证重试前都重查设备、审批和截止时间。锁屏请求只带通用提醒及投递 ID，用同一 ID 作为通知标签，按剩余时间设置厂商缓存。明确受理后结束重试。厂商受理、系统展示和冷启动跳转各有独立证据。 [投递器](src/delivery.ts) · [本机回环](test/approval-notifications.test.mjs) · [华为接口](https://developer.huawei.com/consumer/cn/doc/HMSCore-References/https-send-api-0000001050986197)
- 当前仅使用模拟厂商响应验证，未调用真实 OAuth 或推送。Android v1 适用系统版本以目标机核对，HarmonyOS NEXT 或 5.x 及之后另按华为 v3 接入要求确认。中国区锁屏的 `WORK` 分类需 AppGallery Connect 实际审批，正式设备登记、受控 HTTPS 会话和系统通知展示继续按 A7 实测。 [华为版本说明](https://developer.huawei.com/consumer/cn/doc/hmscore-guides/android-server-dev-0000001050040110/) · [工作提醒分类](https://developer.huawei.com/consumer/cn/doc/hmscore-guides/message-classification-0000001149358835/)

## 当前工作包 S5-B5 · 设备登记与撤销

**已集成本机。** 两项文件按 SHA-256 合入当前重建基线。主仓 Windows 构建和语法通过，管理命令与现有通知／HMS 组合 15 项通过，Linux 文件锁项在 Windows 跳过。相同脚本与测试在本机隔离 Ubuntu 4 项全过，验证共用正式控制器锁、私有目录校验、0600 凭据文件、写入回滚和重复撤销。 [合入](../sonetto-round-2-coordination/evidence/s5-b5-integration.json) · [Windows](../sonetto-round-2-coordination/evidence/s5-b5-windows-targeted.log) · [Linux](../sonetto-round-2-coordination/evidence/s5-b5-linux.log)

A7 的本机管理入口。管理员在获准后用明确的同意参数登记一个已存在的会话，得到安装 ID 和 Android 调试壳可读取的私有 bearer 文件。后续安装使用新 ID。已存在的审批保持原收件范围，新登记从下一条审批开始。撤销后，未发的投递取消，旧安装无法读取之前的通知。正式 App 的身份接入、华为账号和真机继续按 A7 验收。

本包实行单写。员工在 `D:/MovedData/codex-worktrees/sonetto-foundation/muse-local` 只写新增 `src/approval-installation-admin.ts` 和 `test/approval-installation-admin.test.mjs`，复用主仓已核对一致的设备、状态、控制器锁及私有文件实现。经理持有本页、使用说明及主仓集成权限。候选按文件 SHA-256 验收。

验收要求为命令以现有控制器锁打开目标数据库，错误参数、缺库和占锁可辨认。只有明确同意方可登记。私有文件写入失败会回滚安装，凭据明文限于用于设备交接的私有文件。撤销可重复执行，且能取消原安装的在途投递。Windows 验收参数和真实 SQLite 等受影响路径，Linux 验证命令持锁与文件权限。入口保留本机操作方式。正式 Android 的 HTTPS 解析与登录接续按后续工作验收。 [登记说明](android/README.md#审批通知调试登记)

## 当前工作包 S5-B6 · Android HTTPS 审批回跳候选

**已集成本机。** 七项源码按 SHA-256 合入，主仓构建了独立调试签名的 `approvalPreview` APK 并复查包内清单。Debug/Release 各自的清单已复核。Gradle 无 HTTPS 参数时不启用预览，明文地址在配置阶段拒绝。11 项 Kotlin JVM 单测全过，其中 4 项用实际回环 TLS 证明原审批路径、请求凭据、证书和主机名拒绝、转址未跟随及服务端失效反馈。 [合入校验](../sonetto-round-2-coordination/evidence/s5-b6-integration.json) · [APK 与测试](../sonetto-round-2-coordination/evidence/s5-b6-main-apk-verify.json) · [构建参数门](../sonetto-round-2-coordination/evidence/s5-b6-main-defaults.log)

A7 的单写 Android 候选。点通知后先保存投递 ID。原生解析器用私有设备凭据向构建时固定 HTTPS 同源发起一次只读请求，校验服务端证书、主机名及完整审批落点。成功后把原审批地址交给系统浏览器。浏览器接受交接和实际完成登录分别验收。收到网络失败、浏览器不可用或返回后仍需登录时，保留最近点击的手动恢复入口。撤销或到期仍以服务端当前结果为准。

预览包使用独立应用 ID 和显式 HTTPS 构建参数。保持本机 Debug 和常规 Release 各自的现有边界。候选只用合成 HTTPS，真机通知、正式签名、Android 设备凭据部署及登录网关依然按 A7 验收。浏览器登录须带全审批地址返回，同一 Origin 上的网页及 API 使用登录会话。 [Android 浏览器会话](https://developer.android.com/develop/ui/views/layout/webapps/overview-of-android-custom-tabs) · [安全配置](https://developer.android.com/privacy-and-security/security-config) · [原审批契约](docs/lovable-handoff/06-api-contract.md)

员工写入现有隔离工作区的 Android 构建、审批点击、解析和预览清单及对应测试。经理独占本页和主仓集成。验收检查离线构建、APK 中的应用 ID 和导出范围、实际 TLS 成功、错误证书或主机名、拒绝转址、请求无效或失败时保持原投递、仅把验证过的 HTTPS 目标交给浏览器。

预览用独立测试 URI 在调试安装中触发。Windows Android 模拟器 API 34 缺初始加密镜像，API 36 在软件仿真启动时退出，设备内打开和浏览器接续留待现场。登录网关的下一道验证要保留完整原审批 URL，包括会话和原消息参数，并区分原生只读解析和网页登录凭据。 [预览用法](android/README.md#https-审批预览) · [模拟器日志](../sonetto-round-2-coordination/evidence/s5-b6-emulator-swangle.log)

## 当前工作包 S5-B7 · 审批同源登录网关

**已集成本机。** Caddy 和 OAuth2 Proxy 两份配置按 SHA-256 合入。使用真实代理、上游合成 OIDC、固定回环 HTTPS、正式前端和真实 SQLite／DSH 候雨亭场景验证。名单内账号完整返回同一个审批地址，名单外账号被拒绝。设备凭据只读取所绑定的投递，撤销后读取返回 404。来自其他 Origin、缺 Origin 或重复 Origin 的浏览器写入被拒绝。 [配置校验](../sonetto-round-2-coordination/evidence/s5-b7-integration.json) · [正式联测](../sonetto-round-2-coordination/evidence/s5-b7-main-browser-fixed.log) · [接入参数](docs/lovable-handoff/api/auth-contract.md)

通过 Android HTTPS 解析得到原审批地址后，浏览器用独立登录会话打开该页。登录前后须保留完整原地址，包括模式、会话与原消息。设备凭据仅用于固定投递 UUID 的原生 GET。浏览器业务请求经身份代理验证，写请求同时校验外部 Origin，再转为后端现有回环契约。

复用 Caddy v2.11.9 和 OAuth2 Proxy v7.15.6。前者负责 HTTPS、路由和 Origin，后者负责 OIDC、回跳状态、单用户允许名单和浏览器 Cookie。验收用官方发行物、回环 HTTPS、合成 OIDC 身份及候雨亭本机服务。检查未经登录或仅有设备凭据的浏览器请求、错误身份、跨站写入、完整回跳、读取原审批和对应设备撤销。 [认证转发](https://caddyserver.com/docs/caddyfile/directives/forward_auth) · [OAuth2 Proxy v7.15.6](https://github.com/oauth2-proxy/oauth2-proxy/releases/tag/v7.15.6)

员工在现有隔离工作区单写网关配置。经理独占指导文档、主仓集成及外置验收脚手架。测试监听仅绑定回环。正式域名、身份提供方和华为设备继续按 A7 联测。

B7 的首次 Chrome 验收已回到原审批，并发现深链首读一直被显示成旧游标失效，决定按钮保持禁用。前端补丁在 `D:/Codex/sonetto-web` 的独立分支单写，仅区分无游标全量读取与确有旧游标被替换。验收用同一登录网关跑 Chrome 到真实拒绝回执，并通过独立 PR 集成正式前端。

前端已修复无游标的完整首读被误判成旧游标失效。Chrome 从独立会话真实登录、读取原审批、在页面点击拒绝，服务回执确认保留第 02 版。前端 39 项测试与正式构建通过，Lint 0 错误、6 条既有警告。两份前端文件已同步并经 PR #2 合入稳定分支。浏览器演练只访问回环站点与合成 IdP，Chrome 的独立测试上下文接受临时证书，同轮 Node TLS 请求使用独立证书校验。 [Chrome 实拍](../sonetto-round-2-coordination/evidence/s5-b7-chrome-original-approval.png) · [前端合并核对](../sonetto-round-2-coordination/evidence/s5-b7-frontend-merge.json)

## 目标验收后的 Lovable 最终精修

现有目标按 A1–A7 与部署证据验收。通过后，交原有私有 Lovable 项目做最后一版正式前端，派工注明「若当前可用，优先使用 Claude Opus」。Codex 复核高分辨率预览、跨尺寸真实操作和 GitHub 差异，经 `lovable-dev` 和 PR 集成。精修重点是高级交互质感、《重返未来：1999》的英伦风和大胆但可用的 Sonetto 原创表达。

- 先深度调研再动代码。盘点正式页面和用户可见的独立组件，包含对话气泡、输入区、导航、进度、待处理、审批、成果与版本、原件预览、对象菜单、断线和空态。页面与组件逐项优先配一张成熟产品的真实画面，记录产品、出处、对应画面、可借鉴的机制或构图、1999 原参考和 Sonetto 改法。缺直接类比时记录搜索范围和最邻近案例。复用原研究 A/B、用户批注、暖墨方案、Muse 实机气泡和十四行诗符号。保持候雨亭相同内容对比，避免用更换文案或数据解释视觉改善。
- 每个说明文字须承担真实任务、授权后果、异常、操作指引或必要反馈。去掉常驻教学、重复标题、相同状态重复标记、装饰标签。禁止带下划线或三角尖的交互控件，包含可点链接、气泡操作、菜单触发与点击状态。用清晰标签、形状、对比或焦点表达可操作性。按对象选择边角、轮廓与材质，避免整屏重复四个直角的长方形。
- 逐控件标注实际视觉尺寸、可点击范围、间距、图文密度和弹层占屏比例，优先给聊天正文、原成果与审批对象留空间。把核心触摸动作的实际点击区定为至少 44×44 CSS px，允许图形本身更小，相邻命中区不能重叠。交付截图标注顶栏、输入栏、菜单、审批动作和原件可读区域的实测占比。最低检查 320、390、430 和 1280 px。触摸、长按、右键、键盘、焦点恢复、200% 缩放、减少动态、断网和重连分别验证。动效处理层次和状态变化，用户能立即操作，减少动态时保留等价反馈。
- 调研交付逐项映射参考图与成品。用实拍检查是否具有 1999 的气质和 Sonetto 特点、哪里仍像通用模板、什么大胆变化带来更清楚的读序。用真实候雨亭检查同一版本、原件、授权、一次决定及回执。

### 首批视觉参考

经理对照了正式前端的对话、原审批和同内容研究页，并实际打开以下成熟产品原图。Lovable 开工前需补全原件预览、对象菜单、编辑、重连、空态等画面，以及各平台触摸与动效证据。逐项继承原研究的 [选图和原批注](docs/lovable-handoff/03-reference-image-index.md)，旧视觉专审里的票签和局部照明可以进入新原型比试。

| Sonetto 页面或组件 | 已读参考画面 | 值得验证的 Sonetto 改法 |
| --- | --- | --- |
| 对话、输入、回到最新、底部导航 | Muse 实机图 1/2 的同侧短气泡组、底部窄输入、输入上方的回到最新按钮。 [Muse 四图](../sonetto-round-2-coordination/evidence/s5-front-pr1-final/Muse-1-2-3-4.jpg) | 沿用读序与单手触达。借 A-U002 的冷远景、暖前景和精细器物线条给两类气泡及导航分层。测试原创十四行诗符号和短促选中反馈。 |
| 任务进度、详情、待处理 | Muse 图 3/4 的摘要与活动轴，Things 的自然行距及低权重次信息，Linear Inbox 将当前可处理事项置顶、逐条进入原对象。 [Things Today 官方图](https://culturedcode.com/frozen/2025/10/dates-today.jpg) · [Linear Inbox 官方图与行为](https://linear.app/docs/inbox) | 进度用一行可朗读文本，展开沿 A-U020 的点线顺序呈现真实阶段。待处理保持短名单，焦点只落在仍可决定的项。 |
| 原审批、成果附件、版本 | GitHub 将查看变更与提交决定相邻放置，Acrobat 对比报告先交代新旧对象。 [GitHub 审批入口官方图](https://docs.github.com/assets/cb-53614/mw-1440/images/help/pull_requests/review-changes-button.webp) · [Acrobat 新旧版官方图与指南](https://helpx.adobe.com/acrobat/using/compare-documents.html) | 对照 A-U002 的票根轮廓和 A-S031 的读序，试用同一暖纸签贯穿原回合、原件与审批。动作旁写明对象、版本、后果与到期。批准或拒绝后回执留在原位。 |
| 同内容研究页 | Acrobat 让两个版本在同一参照下阅读。 [Acrobat 对比方式](https://helpx.adobe.com/acrobat/using/compare-documents.html#review-compare-results) | 候雨亭沿用同状态、同读序和同字号。暖墨为默认，对照页逐项记录局部光、排版、边距、动效以及蓝灰参照。参考 A-P003 的单处光池，迁移到当前读写焦点，减少动态时直接到位。 |

## 第二轮后端独立深审

三名新的 GPT-6.1 Sol，推理强度 Max，只读审查 `D:/Codex/muse-local` 当前 Windows 基线，包含重建中的未提交及未跟踪源码、已验网关配置。性能线看 SQLite 查询与索引、读写放大、工作队列、常驻定时器及内存；行为线看实际入口、边界、故障、并发、断线回复、授权、迁移与兼容；产品规划线按 P01–P49 的已选适用条件核对架构与用户结果。经理复验、去重及排序，区分已证实问题、有条件风险和需要基准的建议。以文件行、影响、触发条件和已有测试或隔离证据为依据，后续修正进入单独的实施和验收。

### 复现结果与修后验收

候雨亭原有本机旅程、已接单但回执丢失的普通发送、停止已识别执行线程、正常提醒、模拟 HMS 发前撤权均有通过证据。下表记录深审当时复现的故障，各包验收结果见后续章节。

| 优先级与场景 | 当前证据与用户影响 | 修后复验 |
| --- | --- | --- |
| P1 · 双端断线发送 | 手机的 POST 未抵达，重连及刷新后的多次读取均成功，下一条不同的消息仍被拦截。若桌面独立发送同样文字，手机会把桌面的消息认作自己的回执。经理复跑前者并用正式客户端重现后者。 [发送和对账](../sonetto-web/src/lib/sonetto/http-client.ts#L238) · [后端入口](src/server.ts#L309) · [双端探针](../sonetto-round-2-coordination/tmp/s5-sync-identical-message-probe.mjs) | 持久化会话范围内的请求 ID，收件与写入同次提交，沿原 ID 查询或安全重试。验证同一请求重复提交只产生一条消息、两条独立同文消息各有回执、网络故障后可继续，保留旧 `{message}` 调用。 |
| P1 · 删除侧聊时执行器正在接单 | 执行器先接单，删除发生在回执回来前。任务显示已停，后台仍在跑，未记录线程且不会发出停止。普通的已知线程删除控制组停止一次。 [清理与迟到回执](src/development.ts#L513) · [接单](src/development.ts#L665) | 保留可核对的接单线程并收口原线程，覆盖已知接单、首次接单、进程重启与未确认接单。验证无重复启动，写入权以真实结果释放。 |
| P1 · 会话归档期间生成成果 | 归档时任务产出 03 版，恢复后再次运行三轮，原件仍在，审批一直为空。 [成果与审批](src/development.ts#L276) · [归档语义](PRODUCT-SPEC.md#L56) | 将审批创建与首次文件发布分开对账。归档期间允许按约定继续产出，恢复后一个当前有效版本只有一项审批，来源、通知与决定能回原对象。 |
| P1 · 调整无关权限导致审批失效 | 实际 HTTP 变更站点权限后，候雨亭所需开发权限没有改变，待处理项却消失，原审批确认返回 `approval_stale`。 [授权作用域](src/permissions.ts#L27) · [待处理投影](src/pending.ts#L32) | 独立作用域变更保留审批。依赖权限撤销持久取消原审批，两个客户端可查取消原因和原版本时效。 |
| P2 · 删除原消息后侧聊列表保留摘录 | 原详情已隐藏摘录，会话列表和同步仍带原文。 [会话列表](src/conversation.ts#L56) · [详情投影](src/conversation.ts#L145) · [同步](src/sync.ts#L40) | 在详情、列表、初次和增量同步维持同一来源可见性。验收包含编辑、删除和重连，不再返回残留原文。 |
| P2 · 采用恢复副本后新提醒静默失效 | 用真实 ZIP 备份、隔离恢复和 HTTP 新建，旧提醒按预期暂停，新提醒返回创建成功，过了触发时间仍无投递。旧项恢复会返回冲突。 [恢复](src/portability.ts#L288) · [提醒调度](src/timed-reminders.ts#L22) | 采用副本后，新建可执行提醒按时送达一次。旧项逐个恢复需明确授权，已错过提醒有明确状态。 |
| P2 · 原件已损坏，仍显示可批准 | 只更改隔离副本的原件字节后，待处理和原审批仍可点确认，预览与确认均返回 `file_changed`。02 版和原记录得到保护。 [原审批投影](src/development-sample.ts#L42) · [执行前核对](src/development.ts#L319) | 保留原审批记录、显示具体阻碍，并在待处理和通知资格使用一致的判定。确认失败不能产生回执或替换原版。 |

[行为复现脚本](../sonetto-round-2-coordination/tmp/s5-independent-behavior-probes.mjs) · [行为结果](../sonetto-round-2-coordination/tmp/s5-independent-behavior-probes.log) · [原则复现脚本](../sonetto-round-2-coordination/evidence/second-backend-audit-principles-probe.mjs) · [原则结果](../sonetto-round-2-coordination/evidence/second-backend-audit-principles-probe.jsonl)

### 产品规划原则结论

以下按本指南已选原则核对实现。现有架构可以原位修复，两条实测唤醒链及一个实际后台审批对象支持维持模块化单体。后端检查不代替视觉、无障碍、送达或正式环境实测。

| 原则 | 现有证据与缺口 |
| --- | --- |
| P01–P04、P38–P42 · 用户目标与验证 | A1–A7 以同一个用户任务和对象设置验收。本机候雨亭、浏览器登录回原审批和正常恢复有记录。新增故障复现限制了此前结论的覆盖范围。已验证隔离恢复副本保留更近的删除及新同步纪元，恢复后的提醒语义有缺口。 [候雨亭](test/houyuting.test.mjs) · [恢复与替换](src/portability.ts#L327) |
| P05–P09、P22 · 简单性与单一状态来源 | SQLite 事务账本、排他控制进程和外部执行隔离适合当前单人负载。审查发现会话摘录、审批可用性与范围授权存在投影分歧，可在各自现有业务边界收拢。 [运行控制](src/main.ts#L39) · [事务](src/state.ts#L46) |
| P10–P19、P21 · 组合、隔离与替换 | 天气和登记文件示范在同一账本持久触发、重查许可、保留运行证据并投递。执行器契约覆盖 Mock 和隔离 Codex 的协议回归，当前候选仍需要真实适配证据。 [实际 DSH 唤醒](test/wake-execution.test.mjs#L62) · [执行器契约](src/development-executor.ts) · [应用装配](src/main.ts#L77) |
| P20、P24–P27、P29 · 端到端、重试和兼容 | 候雨亭审批消费、清单更新与回执同次提交，覆盖双端竞争、原件字节和批准重试。投递的稳定 ID、尝试记录与租约覆盖模拟回退。普通发送缺稳定身份；源码还显示收到 202 但 Host 尚未接单时，重启会把已排队消息置为中断。后一个窗口尚待进程级复测。 [审批事务](src/development.ts#L310) · [投递](test/delivery.test.mjs#L46) · [排队](src/conversation.ts#L61) · [重启恢复](src/state.ts#L298) |
| P30–P36 · 授权、展示与控制 | 唤醒只读取获准对象，设备定位与网页登录分权，决议保护原版文件。无关权限取消审批、原件损坏仍可点确认、删除时后台未停止都直接影响用户控制。 [唤醒工具](src/wake-host.ts#L45) · [设备定位](src/approval-notifications.ts#L92) · [网关](deploy/sonetto-gateway/Caddyfile#L47) |
| P23、P28、P41 及 P37、P43–P49 · 条件与下游验收 | 现有插件接缝有实用消费者。渐进迁移以旧调用可用和新前端联测核对。线上服务目标待真机、跨网和正式服务数据。视觉、平台手势和辅助技术由实际前端验收。 |

### 性能实测

Windows 实际 SQLite、本轮当前源码、独立合成数据库，耗时包含进程内读取与序列化等本地工作。保留查询计划与正向控制。没有测量网络耗时、设备耗电、进程内存或物理存储写入量。

| 场景 | 实测 | 修后复验 |
| --- | --- | --- |
| 空闲对话同步 | 100 轮、同一有效游标，一次 821 次 SQL、354,940 字节未压缩 JSON。后台已结束审批与操作各一万条时，p95 201.6 ms。三项临时索引降到 38.7 ms，调用数和体积不变。正式前端间隔 800 ms。 [同步](src/sync.ts#L24) · [逐回合读取](src/conversation.ts#L134) · [轮询](../sonetto-web/src/lib/sonetto/use-sonetto.ts#L39) | 批量构造快照、每次只判一次审批过期。兼容旧客户端后另行协商条件读取，覆盖提议、权限及记忆等所有可见变化。用旧游标、删除、提议变化与双端读取验收，记录请求体积及长历史 p95。 |
| 空闲开发任务调度 | 600 ms 周期。只有 250 条已停止、无需处理的任务时，单轮中位 781.2 ms，解析任务记录 125,250 次并写入、释放 250 对租约。启动同样等第一轮。 [任务读取](src/development.ts#L79) · [调度](src/development.ts#L513) | 主键单查并只选可推进或仍需对账的任务。历史停机任务不参与正常租约。重测启动、空闲扫、删侧聊和迟到回执，确认可推进任务不被漏掉。 |
| 提醒空闲扫描 | 每秒扫描所有提醒再筛到期。只有一万条已送达提醒时，一轮中位 75.7 ms。临时 `scheduled` 到期索引将全扫变为范围查询。 [提醒调度](src/timed-reminders.ts#L35) | 用到期与状态筛选候选。保留重复 tick 只投一次的控制组，核对未来安排、取消与恢复。 |

[编译产物核对](../sonetto-performance-audit-eb864551/compile-check.json) · [同步脚本](../sonetto-performance-audit-eb864551/sync-probe.mjs) · [同步原始日志](../sonetto-performance-audit-eb864551/sync-probe.jsonl) · [定时器脚本](../sonetto-performance-audit-eb864551/timer-probe.mjs) · [定时器原始日志](../sonetto-performance-audit-eb864551/timer-probe.jsonl)

下一包优先修正断线提交身份、删除后的执行器交接、归档后的审批和授权作用域，复跑原候雨亭及新增故障。再按上述基准复验后台调度与同步。正式首版仍以 A7 实机和跨网证据验收，然后提交 Lovable 最终精修任务。

## 当前工作包 S5-B8 · 双端发送与原回执

本包验证 A1/A4。每次明确发送获得独立 UUID。相同会话及请求 ID 只对应一个回合。相同 ID 和正文重试复用原回合，不再调度；相同 ID 改正文报冲突。两个客户端独立发送相同正文，各用自己的请求 ID。未知结果以持久回执查询，无自动补发。保留 `{message}` 旧入口及已有队列和删除语义。

- `POST /v1/sessions/{sessionId}/messages` 可选 `requestId`。接收成功和同键重放均 202，返回旧回合形状及 `requestId`。正文不一致为 409 `message_request_conflict`。旧调用及旧库继续可用。
- `GET /v1/sessions/{sessionId}/messages/{requestId}` 只读返回 200 `{ requestId, turn }`。同会话尚无该条回执时 `turn` 为 `null`。原回合已删除或从当前可用历史移除时返回 410 `message_request_gone`。断线恢复只能凭这个身份确认发送。有权访问的会话才可读。客户端保留可继续的草稿和明确状态，断网恢复后允许显式重试。原审批、版本和路由保持原契约。
- 后端员工在 `D:/MovedData/codex-worktrees/sonetto-foundation/muse-local` 单写。当前 Windows 主仓是集成目标。本包相关基线文件已有 SHA-256 相等性校验，保留其他未提交和未跟踪文件。经理按变更前后字节对比接收。前端实现承接已冻结契约，使用正式仓候选和单独的本机证据，随同一个后端候选实测。
- 验证包含已接单但丢回执、请求未到达、同文独立发送、同键改正文、旧客户端、重启及删后不复活。核心 A1–A4 再用实际服务、两个独立客户端和候雨亭原版文件核对，真机按 A7。
- 后端隔离候选生产构建、20 项定向回归通过，涵盖重启、删除、归档、临时会话和真实 ZIP 恢复。临时会话沿用仅内存生命周期。核对 6 项文件前后指纹后集成至 Windows 主仓，主仓生产构建及发送与候雨亭专项 5 项全过。 [候选指纹](../sonetto-round-2-coordination/tmp/b8-backend-baseline/candidate-hashes.json) · [定向回归](../sonetto-round-2-coordination/evidence/s5-b8-backend-targeted.log) · [集成指纹](../sonetto-round-2-coordination/evidence/s5-b8-main-integration.log) · [主仓复验](../sonetto-round-2-coordination/evidence/s5-b8-main-verify.log)
- 正式前端本机候选 `codex/sonetto-message-receipts` 为 `c722eb6f0ae9f328db50cfef40f796afd01d622a`。生产构建、类型检查、47 项测试通过，Lint 0 错误、6 条已有警告。最终候选在两个独立 Chrome 会话配实际本机后端与离线 DSH Host 通过两项组合验收。请求未到达、恢复同文重试与新稿均保持独立身份。候雨亭在消息和决定回包均丢失时仍读回同一 03 版和唯一执行回执，记录各一次实际写入。前端候选仍留本机。 [组合验收脚本](../sonetto-round-2-coordination/tmp/b8-manager/b8-browser-acceptance.mjs) · [最终浏览器日志](../sonetto-round-2-coordination/evidence/s5-b8-browser-final.log)
- 下一包处理侧聊删除后的停止。迟到回执和重启后的未知接单共用原指令与原回合核对。已有 SQLite 模拟执行器可从持久收件回执恢复所有权；当前 Codex 适配器的中断权限受原进程限制。重启发现外部或归属未证实的回合时继续观察，保留占用，并验证取消、终态与重复清理。归档审批、权限范围、调度优化及 A7 继续按前文验收。

## 当前工作包 S5-B9 · 删除侧聊后的执行停止

本包验证删除后后台停止与安全恢复。删除由原影响预览和明确的取消决定进入。原会话、任务和成果入口随删除隐藏。执行器接单回执在删除后晚到时，只用来核实并停止原回合。已有指令不会重发，删除后的任务不会继续发布成果。只有能确认原执行已经结束或确实从未派发时才释放工作区写入权。

- 清理使用同一任务的独占处理，按已有任务、工作区、指令回执、线程和回合查证。已知原回合、首次接单回执晚到和重启恢复都进入同一停止路径。发现过程只读。空结果、所有权不明、不同回合或结果未知时持续保留占用并核对。仅在适配器能证明有权时，按原回合发起停止。
- 本机后端员工在 `D:/MovedData/codex-worktrees/sonetto-foundation/muse-local` 单写，经理比对冻结前后指纹后集成到 Windows 主仓。候选只改开发任务的删除、清理、相关适配器和对应回归。正式前端继续使用已验收的本机候选。验收使用合成任务、SQLite 和本机 HTTP，真执行器权限及公网仍按原门槛验收。
- 回归覆盖接单后未回执时删除、回包超时、重启、外部或同线程换回合、清理并发、正常已知任务删除。核对原线程终止、无重复派发、无新成果、写入权按实际结果释放，并重跑候雨亭原审批旅程。
- 独立回环 HTTP 在旧版复现 2 项失败，最终候选与主仓都通过同一测试。真实 SQLite 下，删除接口返回 200，原任务详情返回 404。回执晚到和打开 SQLite 恢复均只派发一次、停止原回合一次，无后续产物发布，确认终止后释放写入权。 [旧版失败](../sonetto-round-2-coordination/tmp/b9-manager/baseline-red.log) · [最终候选](../sonetto-round-2-coordination/evidence/s5-b9-http-final-candidate.log) · [主仓复验](../sonetto-round-2-coordination/evidence/s5-b9-main-verify.log)
- 后端隔离候选生产构建、39 项定向回归与单独的实际五秒超时回归通过。按 7 项指纹集成到本机主仓，主仓生产构建与 7 项组合回归通过，包含候雨亭原审批和 B8 发送回执。Codex 的只读核对与精确停止通过协议替身，真实外部进程留作专项验收。 [候选定向回归](../sonetto-round-2-coordination/evidence/s5-b9-candidate-targeted.log) · [超时](../sonetto-round-2-coordination/evidence/s5-b9-timeout-regression.log) · [集成指纹](../sonetto-round-2-coordination/evidence/s5-b9-main-integration.log)
- 下一包核对归档恢复的两条路径。03 版在归档期间完成，恢复时应为仍有效的原版生成一次审批。归档前已存在审批，恢复时沿用原 ID、版本、期限和投递身份。权限作用域另包处理。真机后台、锁屏及真实跨网继续按 A7。

## 当前工作包 S5-B10 · 恢复归档后的原审批

本包验证 A2–A4。候雨亭在归档期间继续完成并保留已核验的第 03 版。恢复会话时，对仍符合原消息、现行版本和任务授权的成果补建一次审批。归档前已存在的审批在恢复时沿用原 ID、版本和到期时间。实际确认仍使用原件版本和一次执行回执。

- 归档期间，尚未发出的有效审批通知暂缓，恢复时沿用原投递 ID 和稳定键。迹象明确已送达或已受理的通知保持原记录。到期、拒绝、撤权、替换及删除沿原有效性规则处理。待发任务与发前检查都核对归档，包括等待通道认证期间发生的归档。
- 走现有 HTTP 归档入口和备份已含的持久数据。会话状态变化须可使旧消息在游标同步中刷新。已恢复但缺审批的旧记录从已核验原件按原条件补查，避免依赖重跑整项工作。工作员在 `D:/MovedData/codex-worktrees/sonetto-foundation/muse-local` 单写，先校准本机已有的 HMS 源码和测试；主仓仍是集成目标。只改本包相关后端和测试。
- 独立验收用本机 HTTP、SQLite 和合成 HMS 通道，覆盖归档期间完成、已有审批后归档、重复恢复、过期、发前竞争和确认只执行一次。归档状态的更改权限与审批授权范围继续分别处理。真机后台、锁屏和跨网按 A7。
- 最终候选的 5 项新增回归、36 项既有回归及两项独立 HTTP 复验通过。已逐文件核对 8 项指纹并集成 Windows 主仓，主仓生产构建、两项独立归档场景及原候雨亭 HTTP 共 3 项通过。归档前后的原件字节、审批、到期时间、投递 ID 和原审批深链均有实测。SQLite 重开可以用原有核验记录恢复，不依赖读取执行器。旧版已标记取消且无可证实原因的历史通知不自动重发。 [新增回归](../sonetto-round-2-coordination/evidence/s5-b10-archive-regression.log) · [旧版复现](../sonetto-round-2-coordination/tmp/b10-manager/baseline-red.log) · [主仓复验](../sonetto-round-2-coordination/evidence/s5-b10-main-verify.log)

## 当前工作包 S5-B11 · 审批只随相关授权失效

本包验证 A3/A4。候雨亭原审批依赖 `development:local` 的授权版本和来源，独立站点等权限变更后仍保留原审批、有效期、通知和唯一回执。开发权限版本发生变化时，旧审批及相关待发通知按既有效力规则关闭，重新授予也不恢复旧决定。普通命令继续保留全局回合授权检查。

- 工作员在 `D:/MovedData/codex-worktrees/sonetto-foundation/muse-local` 单写相关服务及定向回归，经理用 Windows 本机主仓验收。仅收窄候雨亭的错误批量失效。既有 B10 归档和错误码契约保留。
- 已准备独立本机 HTTP/SQLite 探针。无关权限撤销后须在原消息和待处理中使用同一 ID、版本、期限，原通知仍可发送一次，确认只执行一次。撤销开发权限及重新授予后，原审批保持关闭，执行次数为零，02 版保持有效。 [验收脚本](../sonetto-round-2-coordination/tmp/b11-manager/permission-scope-http.test.mjs) · [旧版复现](../sonetto-round-2-coordination/tmp/b11-manager/baseline-red.log)
- 隔离候选及 Windows 主仓生产构建均通过。主仓独立 HTTP 两项和权限回归七项全过。实际领取原通知、同版审批回执和两种授权范围均按原 ID 核查。普通命令的待审批、已批准与全局回合授权沿用原处理。 [集成指纹](../sonetto-round-2-coordination/evidence/s5-b11-main-integration.log) · [主仓复验](../sonetto-round-2-coordination/evidence/s5-b11-main-verify.log)
- 下一包先用主键定点读取任务，排除已停止且已经释放写入权的历史记录。仍持有写入权的原任务参与删除后的停止和未知结果核对。已确认任务的唤醒、产物复验与恢复路径各用独立正向对照，耗时和查询行数与原基准同口径比较。

## 当前工作包 S5-B12 · 后台任务读取和调度

本包处理历史任务让后台变慢的问题。用主键读取单个可见任务，继续以数据库列为状态和版本的来源。定时调度只选仍可推进的可见任务及仍有写入占用的已停止任务。删除后仍在核对的原任务继续参与停止回执处理。每轮先落账到期唤醒，再选择可工作任务。

- 继续核对现有产物与延迟回执。已确认、等待用户、待验收、返工、归档及无写入占用的活跃任务，仍按原规则处理。保留已确认任务的新唤醒、被修改的原件复验、B9 停止确认及 B10 归档和审批到期。
- 工作员在 `D:/MovedData/codex-worktrees/sonetto-foundation/muse-local` 单写开发任务调度及定向回归。Windows 主工作区是集成目标。对比当前 B11 与 B12 的同口径合成数据库，重复测量 0、25、100、250 条已停止历史，记录单轮时间、任务记录读取及租约写入。主仓复跑候雨亭和实际任务控制场景。
- 已集成两份候选文件，主仓与隔离候选编译产物 SHA-256 一致。当前 B11 → B12 同口径实测，每档 8 轮，真实 SQLite WAL/FULL。只有 250 条已停止且无写入占用的记录时，单轮中位从 516.1 ms 降到 0.155 ms。调度返回的任务正文记录从 62,750 条降至 0，租约写入、删除从各 250 次降至 0。按 ID 读取从返回 250 条正文降至 1 条。归档中的任务仍能产出，删除中的原执行仍能被中断，已停止历史仍可读。数据为 Windows 合成库的进程内测量。 [脚本](../sonetto-round-2-coordination/tmp/b12-manager/scheduler-probe.mjs) · [B11 基线](../sonetto-round-2-coordination/tmp/b12-manager/baseline-b11.jsonl) · [主仓实测](../sonetto-round-2-coordination/evidence/s5-b12-scheduler-main.jsonl)
- 隔离候选 40 项定向回归通过。主仓生产构建及 16 项组合回归通过，覆盖真实候雨亭 HTTP、归档、唤醒、删除与原执行续接。下一包先批量读取对话投影，保持旧同步响应。条件传输需覆盖独立变化的待办提议、权限、记忆和原回合回执，按后续独立工作包实测。 [候选回归](../sonetto-round-2-coordination/evidence/s5-b12-candidate-targeted.log) · [主仓回归](../sonetto-round-2-coordination/evidence/s5-b12-main-verify.log)

## 当前工作包 S5-B13A · 批量读取对话同步

本包优化 A4 的本机同步读取。每次先处理到期，再批量组装最近回合与旧变更回合的并集。同一回合只组装一次，消息版本、行号、旧消息删除标记、操作和审批用原有身份。旧游标、不可用游标或增量越界依原规则回完整快照。旧客户端继续使用此前的响应形状。

- 复用现有回合和审批投影以及事务。保留会话列表、历史分页、按会话分组的待办及活跃回合、当前权限和记忆状态。保留新建与断线恢复期间的全部审查入口。本包主要减少 SQLite 读取和重复格式化。
- 工作员在 `D:/MovedData/codex-worktrees/sonetto-foundation/muse-local` 单写相关后端和定向回归。Windows 主工作区是集成目标。独立对比当前 B12 和候选的 100 回合、0/1,000/10,000 对历史审批与操作，记录返回体积、查询次数及 p95，并逐项核对原位审批、删除、跨窗口变更和游标恢复。
- 条件传输后置独立验收。候选协议须察觉不随单一游标变化的提议、权限、记忆及审批投影，前端仍须查独立的发送和审批回执。真实设备按 A7。
- 已按文件指纹集成五份候选文件，主仓生产构建和五份对应编译产物均复核通过。同一 Windows 合成 SQLite 样本使用 100 个最近回合，各档 20 次采样。已结束审批与操作为 0、1,000、10,000 对时，空闲同步 p95 分别从 28.06、56.18、212.04 ms 降至 5.53、6.30、4.31 ms，每次 SQL 从 821 次降至 16 次，返回 354,850 字节且指纹一致。计时含服务对象读取和序列化。 [冻结基线](../sonetto-round-2-coordination/tmp/b13-manager/baseline-b12.jsonl) · [主仓实测](../sonetto-round-2-coordination/evidence/s5-b13a-sync-main.jsonl) · [查询计划](../sonetto-round-2-coordination/evidence/s5-b13a-query-plan.log)
- 复用旧 SQLite 样本比对 13 组同步和历史响应，序列化字节均相同。独立 Chrome 客户端复核丢回包、同文请求、原 03 版下载字节和原审批，消息与决定各写入一次。候选定向回归 35 项通过。 [兼容对照](../sonetto-round-2-coordination/evidence/s5-b13a-parity-main.json) · [浏览器联测](../sonetto-round-2-coordination/evidence/s5-b13a-browser-main.log) · [候选回归](../sonetto-round-2-coordination/evidence/s5-b13a-targeted.log)
- 主仓 Windows 全量 314 项中 306 项通过，8 项因 POSIX 文件锁或 Linux Landlock 跳过，0 失败。 [主仓全量](../sonetto-round-2-coordination/evidence/s5-b13a-main-full.log)

## 当前工作包 S5-B14 · 侧聊来源摘录一致性

A4 恢复时，以原消息是否仍能提供这段摘录为准。在侧聊详情、会话列表和任何会话的初次或增量同步里，来源有效就显示原有摘录。更正后已经没有该摘录、原消息或来源会话已删除、来源已被忘记等情况返回空值。保留侧聊身份、标题、自有消息、版本和来源 ID，界面可继续提示来源不可用。创建和归档返回会话对象时同样使用这一规则。

- 复用现有详情、模型上下文、搜索和导出的来源可见性语义。查找真正的原回合及所属会话，应用现有更正、忘记和回复版本判定。无来源的会话沿用现有输出，批量同步常用路径保留 B13A 的有界读取。
- 由一名员工在现有 Windows 隔离工作区单写相应后端和直接回归。经理维护本页及主仓。保留重建文件与旧版 SQLite 数据，沿现有 API 字段和状态表达；本包不变更数据库格式。
- 先用真实 HTTP 合成探针复现。修后验证有效摘录、保留摘录的编辑、移除摘录的编辑、原消息和来源会话删除、忘记、归档和重连。特别从另一个会话增量读取同一列表，确认上述状态与详情一致。确认侧聊自有消息仍可读，运行针对性回归和 B13A 兼容量测。
- 按指纹合入五个文件，主仓构建及 7 项同步回归通过。隔离候选 25 项通过，覆盖真实候雨亭、DSH 更正、删除、忘记以及旧 ZIP 恢复。三套独立回环检查通过，含 200 项列表外的当前侧聊、旧游标和重置、归档、来源会话删除，以及同游标下的记忆更正和旧回复摘录。 [候选回归](../sonetto-round-2-coordination/evidence/s5-b14-candidate-targeted.log) · [回环对照](../sonetto-round-2-coordination/tmp/b14-proof/candidate.jsonl) · [列表边界](../sonetto-round-2-coordination/tmp/b14-proof/window200-candidate.jsonl) · [同游标记忆修订](../sonetto-round-2-coordination/tmp/b14-proof/replyscope-candidate.jsonl) · [主仓回归](../sonetto-round-2-coordination/evidence/s5-b14-main-targeted.log)
- 两个独立 Chrome 会话验证手机尺寸试用页断线时留最后一次确认内容。桌面更正后，手机回网隐藏摘录并提示来源不可用，原侧聊消息保持可读。无摘录的三档合成同步样本仍每次执行 16 条 SQL，返回字节与 B13A 一致。 [浏览器联测](../sonetto-round-2-coordination/evidence/s5-b14-browser-main.log) · [同步兼容量测](../sonetto-round-2-coordination/evidence/s5-b14-main-sync-compat.jsonl)

## 已验收工作包 S5-B13B · 减少空闲同步重复传输

仅正式客户端显式支持时协商精简应答。服务器仍从当下 SQLite 投影得出结果，读到的是相同的会话、游标、近期回合、审批与提议、待办、记忆与权限时才省略重复快照。首次读取、接口未协商、游标错误或重置、任何增量或投影变化都要返回完整结果。审批深链重复读取也要覆盖。正式客户端仍按原 ID 查未知发送的回执、窗口外原回合和待处理审批。用于比对快照的版本标识仅保存在当前客户端内存，并沿用现有禁止缓存策略。

先固定后端兼容契约，再在正式前端本机候选接线。验收含另一会话、同游标的记忆和授权变化、回执、原审批、断网和迟到、200 项边界，以及实测 HTTP 响应体积。以 B13A 的合成长历史作固定负载。使用候选短应答做编码量测时约 171 字节，实际服务及浏览器待验。 [契约与验收矩阵](../sonetto-round-2-coordination/tmp/b13b-contract/contract-review.md)
- 冻结接口使用现有 GET 和 X-Sonetto-Sync 请求头。值 1 请求完整快照和 snapshotToken。随后可用 v1. 加 64 位小写十六进制的完整标识作为请求头值。没有该头、值未知或格式无效时返回既有完整 JSON，不加字段。获得合法标识但不匹配时返回新版完整 JSON，附当前 snapshotToken。
- snapshotToken 根据同一次事务中的 cursor、session、todos、sessions、proposals、memoryRevision、permissionRevision 计算。标识相同、没有增量，并且未传游标或传入精确当前的有效游标时，返回 HTTP 200，JSON 仅为 unchanged、snapshotToken、cursor、syncedAt。unchanged 为 true。空字符串游标与非法、旧恢复纪元、未来或越界游标沿原规则完整重置。沿用现有同源检查和 Cache-Control no-store。
- 后端由一名员工在现有隔离工作区写入，先独立验证旧客户端、完整快照和精简应答。后端冻结后，在正式前端本机候选 c722eb6 单写适配和对应回归。两端最终在真实回环 HTTP 和独立 Chrome 会话核验。经理维护本页和集成。
- 后端按指纹合入 Windows 主仓，主仓产物与回环候选一致。采用生产 HTTP 路由、合成 SQLite 数据。100 个近期回合与一万对已结束审批和操作下，未协商响应逐字节与旧版一致。协商后的首读为 354,935 字节，空闲回包为 174 字节，含当前游标或省略游标均通过。会话误配、错误头、旧游标、恢复纪元、增量上限及同游标下提议、权限、记忆和摘录变化均已实测。 [回环量测](../sonetto-round-2-coordination/tmp/b13b-http/candidate.jsonl) · [主仓 9 项回归](../sonetto-round-2-coordination/evidence/s5-b13b-main-targeted.log) · [API 契约](docs/lovable-handoff/api/realtime-events.md)
- 正式前端本机候选为 17a7ef4，基于 c722eb6。53 项测试、类型检查和生产构建通过，Lint 无错误、有 6 条既有警告。独立 Chrome 联测明确收到了精简回包，证实未知发送仍按原键检查；审批在最近 100 个回合外仍查原回合和待处理，原 03 版字节一致，批准和发送各写入一次。 [候选指纹](../sonetto-round-2-coordination/evidence/s5-b13b-front-manifest.json) · [组合浏览器验收](../sonetto-round-2-coordination/evidence/s5-b13b-browser-main.log)

## 当前工作包 S5-B15 · 原件不可用时的审批

A2 与 A3 的深审复现。第 03 版原件的身份、版本、归属、字节完整性及可读范围在候选审批、当前投影与提交时共用一处核验。当前审批仍有效但草稿损坏或缺件时，原位、任务、同步和待处理保留同一个审批、版本、有效期和第 02 版。显示明确阻碍并禁止批准，用户仍可拒绝。该状态的审批增加 canDeny 为 true，并返回 approval.blockedReason 机器原因。其它审批沿用已有字段。有效原件可再次使用同一审批，审批只执行一次。

- 原件预览和下载返回可辨识的不可用状态，保留版本身份。正式界面给出原因并保留有权执行的拒绝动作。无法呈现内容但原件健康时，仍能下载同版文件。恢复与旧客户端使用已有快照和审批语义。
- 启用中的合成华为通道在尝试和实际发前都重查原件。阻塞时取消未送通知。已送通知仍指向同一审批，打开时重新读状态。外部手动恢复原字节后，站内原审批恢复可操作。验证权限、归档、失效和正常通知对照。
- 后端一名员工在现有隔离工作区写入并冻结字段；正式前端在本机候选单写后续契约适配，经理组合验收。测试同大小改一字节、缺件、拒绝、修回成功一次、实际下载和代理触发 OAuth 期间变化。验证 B13B 同游标变更获得新快照，普通同步量测和目标机要求见对应工作包。
- 七份候选文件按指纹合入 Windows 主仓并核对编译输出。主仓构建及 6 项定向回归通过，隔离候选 46 项通过、1 项 POSIX 控制器锁在 Windows 跳过。回环实测损坏返回 409、缺件返回 404。同一游标仍会收到当前阻塞，原审批标识和第 02 版保留。修回确切原字节后，双端同时批准得到 200 和 409，执行只记录一次。合成 HMS 在领取前和 OAuth 期间发现损坏均没有实际发往模拟厂商；已送的旧链接仍打开原审批。无候雨亭审批的基准样本每次仍为 16 条 SQL，JSON 指纹一致。 [回环](../sonetto-round-2-coordination/evidence/s5-b15-http-main.jsonl) · [定向回归](../sonetto-round-2-coordination/evidence/s5-b15-server-targeted.log) · [同步对照](../sonetto-round-2-coordination/evidence/s5-b15-sync-compat.jsonl)
- 正式前端本机候选 ff9f651。59 项前端测试、类型检查和生产构建通过，Lint 6 项已有警告。两个独立 Chrome 会话实测健康原件遇预览 502 仍可同版下载，打开的预览在原件损坏后移除下载；手机尺寸深链回网后拒绝同一审批，桌面查回拒绝，清单第 02 版保留，产生一次拒绝和零次批准。 [前端候选](../sonetto-round-2-coordination/evidence/s5-b15-front-manifest.json) · [浏览器验收](../sonetto-round-2-coordination/evidence/s5-b15-browser-main.log)

## 当前工作包 S5-B16 · 累计版本的跨平台复验

绑定 Windows 主仓累计至 B15 的源码和锁文件指纹，同时记录正式前端候选。Windows 运行全量构建和测试，逐项记录平台跳过。Linux 在已验证的本机 QEMU 环境以普通用户和仅回环网络运行，先比对同一份源码指纹，再核对编译、Mock 自检、正式服务启动和控制器锁、完整 Landlock 及真实命令审批和 DSH 续接。新增通知、条件同步与原件故障用现有测试验证。保留环境配置、日志及退出状态。由一名员工独占虚拟机和隔离测试目录，经理持有 Windows 验收及主仓记录。
- Windows 生产构建和全量 317 项用例已跑完，309 项通过、0 失败，8 项 POSIX 文件锁或 Landlock 用例按平台跳过。HTTP Mock 自检通过。构建与测试前后的 175 份文件清单 SHA-256 一致。 [源码清单](../sonetto-round-2-coordination/evidence/s5-b16-source-files.json) · [Windows 全量](../sonetto-round-2-coordination/evidence/s5-b16-windows-full.log) · [Mock 自检](../sonetto-round-2-coordination/evidence/s5-b16-windows-mock.log)

- 同一份 175 文件清单在普通 UID 1000、ext4、无网卡及仅回环 netns 的 QEMU Ubuntu 26.04.1 验收。离线安装、生产构建、HTTP Mock 自检和正式启动通过。POSIX 文件锁专项 1 项通过。同库第二控制器被拒绝，SIGTERM 停机后同库同端口复启成功。Landlock 返回 full，真实命令／审批／DSH 7 项通过，累计审批／同步 23 项通过，三组均无跳过。
- 起初的新 ISO 含 UDF，cloud-init 记录 DataSourceNone，验收尚未启动。改用 ISO9660 与 Joliet 后重新核对相同 tar 和 175 个源码文件，才进入上述测试。当前 Linux 的通知联测在源码外层 90 秒时限被取消，随后复用已构建快照，核对相同测试源码，在隔离临时副本仅把外层时限改为 180 秒，原业务断言全部通过，用时 94.4 秒。 [通知单例复验](../sonetto-round-2-coordination/evidence/s5-b16-linux-retry-one-serial.log) [有效 Linux 串口](../sonetto-round-2-coordination/evidence/s5-b16-linux-nocloud-serial.log) · [介质指纹](../sonetto-round-2-coordination/evidence/s5-b16-linux-media-hashes.txt)

### A7 实际发布入口复核

- B16 核对时，HMS 发送端把点击目标设为本机调试包的 URI，独立 HTTPS 预览包只接收带 approvalpreview 后缀的 URI。两者需要在实际测试包的应用身份上对齐，并核对 app token 的获取和更新。现有 APK 是调试签名的合成 HTTPS 预览。本次对本机 ADB 的只读检查仍无设备连接。AGC 项目、实际包与证书指纹、真机送达和正式跨网分别留证。 [发送端](src/hms-approval-push.ts#L69) · [实际 APK 和发送路径对照](../sonetto-round-2-coordination/evidence/s5-b16-hms-click-abi.jsonl) · [预览清单](android/src/approvalPreview/AndroidManifest.xml#L27) · [华为点击行为](https://developer.huawei.com/consumer/en/doc/HMSCore-Guides/andorid-basic-clickaction-0000001087554076/) · [华为获取 Token](https://developer.huawei.com/consumer/en/doc/hmscore-guides-v5/android-client-dev-0000001050042041-V5/)
- 正式前端 ff9f651 的默认构建为 Cloudflare Worker；现有本机网关上游使用回环 Node 监听端口。锁定版本已确认支持单次构建选择 node-server。实际 Node 产物用同一份前端源码在隔离目录构建并通过回环网关验收，Lovable 使用的默认构建继续沿现有配置。 [发布入口复核](../sonetto-round-2-coordination/tmp/b16-release-read/gate-audit.md)

- 正式前端 Node 生产产物已通过本机 HTTPS 网关验收。绑定 ff9f651 的 87 份构建输入，产物可单独启动、主页及原版静态资源返回 200。Chrome 经合成 OIDC 登录回原审批，拒绝只写一次且保留第 02 版。条件同步、设备读取隔离和撤销通过。首次试构建触及共享 Nitro 生成缓存，之后改用独立依赖目录重建并核对共享索引未再变化。 [真实网关日志](../sonetto-round-2-coordination/evidence/s5-b16-node-gateway.log) · [构建和源码指纹](../sonetto-round-2-coordination/evidence/s5-b16-node-fingerprints.json) · [运行说明](docs/lovable-handoff/api/auth-contract.md)

## 当前工作包 S5-B17 · A7 推送与 HTTPS APK 的点击目标

发送端增加 MUSE_HMS_CLICK_PACKAGE，可明确选择已存在的回环 Debug 安装包 local.muse.reminders 或独立 HTTPS 预览包 local.muse.reminders.approvalpreview。省略时按既有回环调试包配置处理。校验仅接受这两个已打包的接收目标。Chrome 已有的同源原审批回跳，以及原生 UUID、安装权限、有效期与只读定位，沿现有契约。选错包时，登记令牌和点击目标需要在现场按同一应用身份重新核对。

- 一名员工写隔离工作区的发送器、配置和定向测试，经理核验后集成本机。以实际编译发送器的合成包对照真实 APK 清单，验证 scheme、host、路径、安装和不透明投递 ID。确认无效包配置、旧默认、通知发前撤权或到期、原审批回跳都正确。
- 并行验证现有 Android 构建环境能否接入官方 Push Kit SDK，核实 Gradle、SDK API 和 AppGallery Connect 在构建和实际运行中的边界。真实配置文件、令牌、账号和签名只沿获准环境。已验证的 APK 与模拟推送用于本机接口验收，A7 的华为真机送达和真实跨网另验。 [华为点击契约](https://developer.huawei.com/consumer/en/doc/HMSCore-Guides/andorid-basic-clickaction-0000001087554076/) · [官方 SDK 接入](https://developer.huawei.com/consumer/en/codelab/HMSPushKit/index.html)
- 发送器与配置测试按四份文件指纹合入 Windows 主仓。隔离候选 26 项、主仓 20 项配置和发送回归及生产构建通过。默认发送与实际 Debug APK 匹配，设置 HTTPS 预览包后与预览 APK 的 scheme、host、路径及投递 UUID 匹配。发出的 ID 可在真实回环定位接口读回同一审批，重复调度只送一次，拒绝后仍回到原记录且保留第 02 版。 [APK 对照](../sonetto-round-2-coordination/evidence/s5-b17-apk-main.jsonl) · [投递回读](../sonetto-round-2-coordination/evidence/s5-b17-readback-main.jsonl) · [主仓回归](../sonetto-round-2-coordination/evidence/s5-b17-main-targeted.log)
- 官方 Push Kit 6.13.0.301 AAR 和运行时依赖已在独立目录核对，真实 getToken 与 onNewToken 接口用 Android 36 编译和转 dex。用项目现有 AGP 9.0.1、Gradle 9.1.0、Kotlin 2.3.20 打包出独立 SDK 验证 APK，aapt2 确认内含私有 MESSAGING_EVENT 回调服务。试验包使用合成包名，尚未接入 Sonetto 客户端，也未安装或运行。实际配置文件和签名需绑定获准的 AppGallery Connect 应用，真实 token 与更新在真机验证。 [APK 构建](../sonetto-round-2-coordination/tmp/b17-android-sdk/push-apk-build-ro-kotlin.log) · [清单核对](../sonetto-round-2-coordination/tmp/b17-android-sdk/push-apk-inspected.log) · [华为插件版本记录](https://developer.huawei.com/consumer/cn/doc/appgallery-connect-Guides/agc-sdk-changenotes-0000001058732550/)

- AGConnect 插件 1.9.6.300 已在同一构建环境与 Push Kit 一起完成离线打包。Gradle `libs` 目录需同时声明 `android-application` 与 `agcp` 两个插件别名。插件在缺少应用配置时仍产出同一份 APK，因此启用真推送的构建入口要单独检查获准配置和包身份。 [组合构建日志](../sonetto-round-2-coordination/tmp/b17-android-sdk/agcp-full-catalog-unconfigured-build.log) · [探针结果](../sonetto-round-2-coordination/tmp/b17-android-sdk/RESULT.md)

## 当前工作包 S5-B18 · HTTPS APK 的设备令牌入口

在现有独立 HTTPS 候选加可选的 Push Kit 构建，保留同一个包和原审批点击入口。复用已证实能编译与打包的官方 SDK。令牌获取与更新使用官方接口、非主线程调用及应用私有存储，并与现有安装授权和单目标发送配置对上。AppGallery Connect 的真实配置及签名只从获准的私有输入读取。无该配置时，可验收可重现的打包、权限边界和令牌处理代码，实际厂商登记和手机通知按 A7。

- B18-1 验收三条现有构建入口和带 HMS 的同包 HTTPS 候选。开启真推送需明确选择、HTTPS、与包名匹配的 AGC 配置和经核对的签名。缺失或不匹配时停止真推送打包。离线验证用隔离签名和合成配置，且不调用厂商。
- B18-2 在已登记设备上，经用户允许通知后获取令牌。将返回值和轮换回调汇入同一份应用私有记录。验收空值、重复、更新、读取和并发，避免在页面、日志或浏览器暴露 token。首台内部设备用受控 ADB 和现有服务端单安装配置交付，后台撤销和原审批打开保持现有契约。
- 一名员工独占隔离候选 Android 构建及源码，经理持有本机主仓和验收。额外读线核对真实设备签名、凭据交付和既有回跳契约。验收限于实际 APK、Android 定向单测和无效条件反例。 [23 份基线指纹](../sonetto-round-2-coordination/evidence/s5-b18-android-baseline.json) · [华为令牌与权限](https://developer.huawei.com/consumer/en/doc/hmscore-guides/android-client-dev-0000001050042041/)

## 本机 Linux 隔离验收

Windows 本机以 QEMU 软件虚拟机运行验签的 Ubuntu 26.04.1 LTS，内核为 7.0.0-42-generic。Windows 侧逐文件核对主仓快照的 170 个测试和构建相关文件，Linux 从只读介质导入前复核整包 SHA-256。正式检查使用普通 Linux 用户、ext4 和仅回环的网络命名空间，模型和天气走合成数据，HMS 关闭。 [启动配置](../sonetto-round-2-coordination/evidence/s5-linux-qemu-virtio-launch.log) · [完整串口日志](../sonetto-round-2-coordination/evidence/s5-linux-qemu-virtio-serial.log)

- Linux 构建与 HTTP Mock 自检通过。POSIX 文件锁专项 1 项通过。正式进程完成 DSH 启动自检，回环健康检查通过，同数据目录的第二进程被拒绝。原进程经 SIGTERM 正常退出，同一目录和端口随后重新启动成功。
- 锁定的 Landlock 启动器返回 `full`。真实执行器、HTTP 审批与 DSH 专项 7 项全过，无失败、无跳过。包括隔离区内写入、越界阻断、超时与取消、输出限制及凭据隔离，覆盖批准、拒绝、到期和原 DSH 会话恢复。
- Linux 全量共 291 项，290 项通过，审批通知 1 项触发 90 秒限时并取消，无跳过。该用例原样单跑也复现限时。虚拟机临时副本将测试运行器的外层限时设为 180 秒，执行原有业务断言后通过。 [全量结果](../sonetto-round-2-coordination/evidence/s5-linux-qemu-virtio-serial.log) · [单项复验](../sonetto-round-2-coordination/evidence/s5-linux-qemu-approval-retry.log)
- WSL2 试导入时 Hyper-V 主机计算服务报拒绝访问。留下的试验实例没有成功启动。本轮使用 D 盘独立的 QEMU 测试目录。香港备用机的历史记录继续保留。 [WSL2 日志](../sonetto-round-2-coordination/evidence/s5-linux-wsl-import.log) · [香港记录](docs/lovable-handoff/dev-environment/hong-kong-2.md)

## 规划接续点

- 项目 Sonetto，对应主仓 README 的 MUSE LOCAL 后端。2026-11-15 从增量规划转入本机后端验收，用户已确认创建本轮目标并安排 Lovable。
- 已确认本机双客户端为前端交接门、审批后台系统通知及回原审批为正式首版门、《重返未来：1999》研究贯穿视觉。
- 前端 PR #1 与 PR #2 已集成 `main`。本机 Linux 的 POSIX 文件锁、进程启停、完整 Landlock 与真实命令专项已有实测。正式首版继续等待 A7 的华为设备、AppGallery Connect 应用、后台和锁屏通知、原审批定位及跨网验收。
- S3 与 S4 的 B2/B3 编号分别对应不同工作。旧云端路径、旧测试数字、原格式的派工命令和当时未完成的探针说明继续保留在下面的原文。

## 合并前指南原文

以下保存两个原入口的全文。第二轮原文内的相对链接和一个 Markdown 换行已按新位置适配，证据与样例仍从原目录读取。历史表格与指令按原任务时间理解。

### 第一轮和主仓原指南

# Sonetto 项目开发指南

Codex 工作会话先读本文件，再读 `AGENTS.md`、`DECISIONS.md` 和 `PRODUCT-SPEC.md`。已确认需求以 `DECISIONS.md` 为准。进度写在 `PROGRESS.md`，最新条目在最上面。

启用时间：2026-11-13（Asia/Shanghai）。司辰已授权启动三级体系。

## 当前接续

主项目迁回 `D:/Codex/muse-local`。先看 [第二轮开发基线](docs/round-2/README.md)。Codex 管理主仓库、接口、验收和集成，Lovable 负责独立仓库的正式前端。日常换机直接从源设备接续工作区。涉及提交、推送和发布时以当前任务授权为准。

## 2026-11-13 云端工作包的角色与规则

- **司辰**决定需求和最终验收，并确认正式部署目标。
- **Sonetto**派发工作包、复核产物、串行集成，并更新本文件与 `PROGRESS.md`。
- **Codex**一次只负责一个写入工作包。增加写入任务前须有司辰授权、独立工作区、互不重叠的写入范围和清楚的验收。
- 只在 `/workspace/projects/muse-local` 及 Sonetto 指定的隔离测试目录**写入**。`C:\Users\user\Documents\deepseek harness\muse-re` 与 `acp-re` 是只读参考资料，可随时打开深读，但不得修改。不要动系统或其他项目。不要 `git push`、改写历史、对外发送、提交或部署。不要 SSH 回司辰的电脑。
- 不要把密钥、账号、私人消息或会话原文写入仓库或日志。模型密钥只从环境变量或 gitignore 的 `.env` 读取：优先 `MUSE_LLM_API_KEY`，其次接受 `DEEPSEEK_API_KEY`。禁止 `echo`、打印或记录这些变量的值。
- 需要管理员权限、付费、真实个人数据、扩大范围或操作外部系统时先停，把待决事项写进 `PROGRESS.md`，标为「待司辰」。
- 本地按可独立检查的变更提交。提交说明写清做了什么。不要添加远程仓库。

## 2026-11-13 云端工作包的 Codex 启动规则

所有开发用 Codex 运行必须使用下列参数。若已有任务不是这样启动的，应停止并以本设置重启。

```bash
codex exec --json --skip-git-repo-check --sandbox workspace-write \
  -m gpt-6.1-sol -c model_reasoning_effort=max \
  -C /workspace/projects/muse-local \
  "<工作包说明>"
```

- 模型标识必须是 `gpt-6.1-sol`。`6.1sol` 在本环境（CLI 0.167.2，ChatGPT 登录）会被拒绝。
- 推理强度配置键为 `model_reasoning_effort`，值必须是 `max`。本机核验已通过。接口列出的可选值为 `none`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`。
- 需要同轮追加或中断时，使用 `codex app-server`，并为该线程设置相同的模型和 `model_reasoning_effort=max`。独立启动的 Codex 不能注入正在运行的一轮；那种任务应通过受控入口启动，或等当前轮结束后再续接。见 `DECISIONS.md` 同日确认。
- 启动进程须能继承 `MUSE_LLM_API_KEY`（若存在），但不得把该值写入日志文件。

## 部署与模型接入（2026-11-13 司辰确认）

- 首版运行目标是司辰即将购买的香港云服务器，尚未到货。预定约腾讯云香港 4 核 8G、10M 带宽、50G 磁盘、Ubuntu。
- 现在就按可迁移方式构建：环境变量驱动配置，提供部署脚本和说明，禁止写死 `/workspace`、`/home/box` 或其他开发机路径。
- 不再把 ICP 备案等仅适用于大陆机房的条件当作首版要求。须考虑司辰在中国大陆使用手机和桌面时的访问。
- 应用模型 API 基址：`https://8888ok.cc`（建议用配置项 `MUSE_LLM_BASE_URL`，默认该值）。2026-11-13 探测确认 OpenAI 兼容的 `/v1/models` 与 `/v1/chat/completions`，当前模型为 `deepseek-v4.1-flash`、`deepseek-v4-pro`、`deepseek-v4-flash`；`/v1/messages` 亦有 Anthropic 风格响应。缺密钥时测试走 mock，有密钥时可做连通探测，测试套件不能把真实密钥当作必过条件。
- **应用模型固定为 `deepseek-v4.1-flash`**（司辰 2026-11-13 01:07 决定）。配置项 `MUSE_LLM_MODEL` 默认此值，代码、测试与部署说明不得默认其他模型。
- 未得到司辰对具体版本和目标机器的确认前，不得对外部署。

## 监督与状态

- 司辰每 30 分钟看 `PROGRESS.md`。跨 30 分钟的步骤写明可查看的最新输出和下一次检查点。
- 状态用：进行中、待司辰、卡住、待监工验收、已验收。
- Codex 自报完成后，Sonetto 须独立核对文件、测试或运行结果，再更新状态。
- 日志目录：`/workspace/projects/muse-logs/`（在仓库外）。`PROGRESS.md` 只写路径和摘要，不贴会话原文。
- 连续两次 30 分钟检查都没有可核验进展，或同一根因失败三次，停止重复尝试，保留证据并改用有依据的方案。

## 里程碑与工作包

验收标准对齐 `PRODUCT-SPEC.md` 与 `监工交接说明.md`。当前只启动下面标为「进行中」的写入包。

### P0 接收与实机预检 — 本机完成，待香港云到货后补测

已在 Sonetto 电脑完成 CLI 读写、续接、App Server 控制和 DSH 最小探测。见 `RESEARCH.md` 与提交 `d17778a`。

### P1 生活助手第一条完整流程 — A–D 已验收（2026-11-13 05:13），待司辰试用确认

完成标准：说一句话就能查看当天安排；早报按配置时间只生成一份，外部来源失败时标出缺项；可查看待处理；危险操作需确认；给出可运行的安装、构建、测试和启动步骤。

#### P1-A 工程骨架、配置与 DSH 接入 — 已验收（2026-11-13 01:45，提交 `7c6185d`）

- **基准提交：** `65baf4e1d8666b93499013ba33874ed3f262c689`（记录司辰决定并启用三级体系：香港云、模型网关与 Codex 模型）。若随后仅补充本工作包启动记录，以启动时 `PROGRESS.md` 记载为准。
- **允许改动：** `/workspace/projects/muse-local` 内的应用源码、包管理与锁文件、配置模板、测试、`.gitignore`、`.env.example`、README 或启动说明。不要修改已确认需求的实质。不要提交 `.env`、密钥或 `node_modules`。
- **产物：**
  1. 可安装的 TypeScript / Node 工程（优先 pnpm），锁定正式发布的 DSH SDK 与 Host 相关包版本。
  2. 环境配置模块：`MUSE_LLM_BASE_URL`（默认 `https://8888ok.cc`）、`MUSE_LLM_API_KEY`（兼 `DEEPSEEK_API_KEY`）、可选模型名。路径与端口均可配置，不写死开发机绝对路径。
  3. 用官方 TypeScript SDK 启动或连接 DSH Host 的骨架；无密钥时走 mock 提供方，测试能在无密钥环境通过。
  4. 最小安装、构建、测试、启动说明（假定将来在 Ubuntu 上部署）。
  5. 本地 Git 提交。
- **验收：** 在干净环境下按说明安装并跑通自动化测试；测试覆盖「无密钥时使用 mock」「配置从环境读取」「不会把密钥打到日志」。不要对外部署，不要要求真实个人数据。
- **本包不要做：** 完整早报产品化、真机推送、云浏览器、对接真实微信/QQ/邮箱、对香港云部署。

#### P1-B 主聊与命令／审批 — 已验收（2026-11-13 02:47）

搭主对话，接上实际命令和危险操作审批。用户用日常语言说话，助手选择工具、执行并用大白话说明。无密钥时可用 mock 跑通一轮对话。

- **基准提交：** `7c6185d`（P1-A 已验收）。
- **允许改动：** 本仓库内 `src/`、`test/`、包与锁文件、配置模板、README、`.gitignore`、`.env.example`、`PROGRESS.md`，以及在 `RESEARCH.md` 追加本包记录。不改已确认需求的实质。
- **产物：** 1）主对话服务：接收日常语言消息，经 DSH Host 选择工具并回复大白话，会话可续接；提供可被后续 Web/手机端调用的本地 HTTP 接口（端口可配置）。2）实际命令执行：在可配置的隔离工作目录内执行，有超时与输出截断。3）危险操作审批：按规则分级（如删除、覆盖、对外发送、提权、联网写操作等），危险操作暂停等待明确确认，拒绝或超时则不执行，并留可审计记录（不记密钥与私人内容）。4）mock 提供方能脚本化地触发工具调用与审批流程，测试无需密钥。5）README 更新使用与测试方法。
- **验收：** 无密钥 `pnpm test` 全部通过；覆盖：mock 一轮对话、安全命令直接执行、危险命令须确认、拒绝/超时不执行、命令限定在工作目录、日志不含密钥。前端界面留到 P1-D。
- **本包不要做：** 早报、课表、真实账号、真机推送、云浏览器、部署。

#### P1-C 测试课表、天气、教室与 07:30 早报 — 已验收（2026-11-13 04:18；仅离线天气，公开天气源待后续）

用测试课表和位置数据贯通：今天课程与教室、天气、07:30 早报（按配置只生成一份，外部来源失败标缺项）。不要接入真实课表账号。

- **基准：** P1-B 已验收提交（见 git log）。
- **允许改动：** 本仓库内 `src/`、`test/`、包与锁文件、配置模板、README、`.gitignore`、`.env.example`、`PROGRESS.md`，在 `RESEARCH.md` 追加本包记录。
- **产物：** 1）课表模块：从可配置的本地文件导入**合成测试课表**（周次、节次、教室），能回答「今天/明天有什么课、在哪个教室」，接入 P1-B 主对话作为工具。2）天气：可插拔提供方接口；测试用离线 fixture；可选一个无需账号和密钥的公开只读天气源（位置可配置），不可用时标缺项。3）早报：按配置时间（默认 07:30，时区可配，默认 Asia/Shanghai）生成，同一天只生成一份（重启或重复触发不重复），来源失败时在早报中标出缺项；结果可经 HTTP 接口查看。4）README 更新。
- **验收：** 无密钥、无网络时 `pnpm test` 全部通过；覆盖：今天课程与教室查询、周次边界、天气失败标缺项、早报同日只生成一份（含重启）、时区与时间可配置、主对话能调用课表工具。
- **本包不要做：** 真实课表账号或真实个人课表、真机推送、前端界面（P1-D）、部署。

#### P1-D 待处理入口与 P1 收口 — 已验收（2026-11-13 05:13；浏览器人工试看待做）

提供可查看的待处理列表（可先是 Web 试用页）。补齐安装、构建、测试、启动步骤。整条 P1 由 Sonetto 按 `PRODUCT-SPEC.md` 复核后标「待监工验收」。

- **允许改动：** 本仓库内 `src/`、`test/`、新增 Web 前端目录、包与锁文件、配置模板、README、`.gitignore`、`.env.example`、`PROGRESS.md`，在 `RESEARCH.md` 追加本包记录。
- **产物：** 1）本地 Web 试用页（由现有 HTTP 服务提供，端口可配置）：主聊天、今天课程/早报查看、待处理列表（待审批的命令、早报缺项等），审批可在页面上确认或拒绝。2）前端按 `DECISIONS.md` 2026-11-13 01:17 决定：舒服、高级、动效到位，参考 Muse 前端；先评估是否安装合适的前端 skill，在 `RESEARCH.md` 记录理由。3）补齐 P1 整体安装、构建、测试、启动说明，并给出一条从启动到在页面上看到当天安排的试用步骤。
- **验收：** 无密钥、无网络时 `pnpm test` 全部通过；覆盖：待处理列表接口、页面上审批确认/拒绝走同一执行门、页面静态资源可加载、不泄露密钥与配置。手动在本机浏览器可打开试用页。
- **本包不要做：** 真实账号、真机推送、云浏览器、控制台插件、部署。

### P2 生活资料与手机操作 — 不阻塞主体包 P2-A–D 已验收（2026-11-13 13:12）；真实账号／真机部分待司辰

按司辰 05:42 指令，依次做：P2-A 免费公共天气源；随后逐包完成 P2–P4 及以后**不需要真实账号、真机、个人数据**的功能（受阻部分只做接口与 mock）；全部完成后做 GitHub 开源调研与自审（结论写 `RESEARCH.md` 并修正）。每包启动前由监工在本节定义。

#### P2-A 免费公共天气源 — 已验收（2026-11-13 07:27；Open-Meteo，免费层限非商业）

- **基准提交：** 派发时 HEAD（见 `PROGRESS.md` 启动记录）。
- **允许改动：** 本仓库内 `src/`、`test/`、fixtures、包与锁文件、配置模板、README、`.gitignore`、`.env.example`、`PROGRESS.md`，在 `RESEARCH.md` 追加本包记录。
- **产物：** 1）在 P1-C 可插拔天气接口上新增一个**免费、无需账号和密钥**的公共只读天气提供方（Codex 自行调研选定，如 Open-Meteo 一类；须核对其免费使用条款与署名要求并记入 `RESEARCH.md`/`THIRD_PARTY_NOTICES.md`）。2）位置可配置（经纬度／时区），默认可设为湖北大学阳逻校区附近的公开地理坐标；不涉及任何个人账号。3）配置开关选择提供方（离线 fixture／公共源），有超时、失败与限流处理；失败或无网络时早报与查询照旧标缺项，不阻塞。4）只读 HTTP 请求，不发送任何个人数据。5）README 更新配置与说明。
- **验收：** 无密钥、无网络时 `pnpm test` 全部通过（公共源用录制的响应 fixture 或本地桩测试解析、超时、错误、缺项）；真实联网探测仅作可选手动命令，不作必过条件。
- **本包不要做：** 付费源、需要注册或密钥的源、真实账号、真机、部署。


接入获准通知、只读短信、QQ 邮箱和手机日历；补待办、课表导入、教学楼提醒、侧聊、记忆和临时聊天；受控云浏览器接管及首批信息监测样例。验收见 `监工交接说明.md` P2 与 `PRODUCT-SPEC.md`。真机为华为 nova 11 Ultra。对外提交停在确认前。

#### P2-B 待办、侧聊、临时聊天、记忆更正与忘记 — 已验收（2026-11-13 08:44）

不阻塞功能，全部用合成数据，不接真实账号或手机。

- **基准提交：** P2-A 验收提交（见 `PROGRESS.md`）。
- **允许改动：** 本仓库内 `src/`、`test/`、`web/`、fixtures、包与锁文件、配置模板、README、`.gitignore`、`.env.example`、`PROGRESS.md`，在 `RESEARCH.md` 追加本包记录。
- **产物（对齐 `PRODUCT-SPEC.md`「会话和工作归属」「记忆、历史和忘记」「今天、本周与待办」及首批验收表相应行）：** 1）待办：日常语言「记一下……」建立待办（时间可空），助手提出的待办建议在用户同意前只是建议，重复同意只留一项；可在列表或对话中标完成；主聊工具与 HTTP 接口。2）侧聊：独立 ID 与历史，可从某条消息另开并保存来源与带入内容；跨聊按需读取（主聊能给出侧聊内旧决定及来源）；侧聊结果默认回原侧聊；归档不终止任务，删除含未完成工作的会话前先列出受影响任务并需确认。3）临时聊天：内容只在该对话可用，不进长期记忆、其他会话、搜索和普通导出/备份。4）记忆：`MEMORY.md` 式可复用事实存储（应用数据目录内，可配置），更正后后续读取立即用新版本，忘记后不从旧索引回填。5）Web 试用页加上待办、侧聊列表/切换、临时聊天入口与记忆查看（保持现有前端质量与动效）。6）README 更新。
- **验收：** 无密钥、无网络 `pnpm test` 全部通过，覆盖上述各点及首批验收表「跨会话追问」「侧聊归档与取消」「临时聊天」「记忆更正和忘记」「说一声记待办」中不依赖真机的部分。
- **本包不要做：** 真实账号、手机通知/日历/短信/邮箱、到地点提醒的真机部分、云浏览器、部署。

#### P2-C 课表导入、到教学楼提醒（服务端＋模拟设备）、可靠投递 — 已验收（2026-11-13 09:57）

不阻塞功能，全部用合成数据与模拟设备，不接真实账号、真机或真实推送通道。

- **基准提交：** P2-B 验收提交（见 `PROGRESS.md`）。
- **允许改动：** 本仓库内 `src/`、`test/`、`web/`、fixtures、包与锁文件、配置模板、README、`.gitignore`、`.env.example`、`PROGRESS.md`，在 `RESEARCH.md` 追加本包记录。
- **产物（对齐 `PRODUCT-SPEC.md`「主动跟进、日程与提醒」中到地点提醒与可靠投递、「文件、导出和备份」中课表导入，及首批验收表「到教学楼提醒教室」不依赖真机的部分）：** 1）课表导入：从用户提供的本地文件（至少一种常见格式，如 Excel/CSV 或 ICS，Codex 调研常见教务导出后选定）导入合成课表，导入前显示预览与校对，确认后生效，有效日期与版本可查；错误行明确提示。2）到教学楼提醒：用户在对话中提出并同意后创建（新提醒须经同意，修改已有安排先问），保存楼与适用课程条件；服务端提供手机本地触发所需的规则下发接口（触发时引用已校对的当天课表、教室缺失时说明缺项），设备上报事件按稳定 ID 去重（恢复连接后服务器只记一次）；用模拟设备／测试客户端验证，不做真机 App。3）可靠投递：后端同时持久化消息与待发送记录，投递程序处理；稳定 ID 去重；记录待发送、尝试、通道受理、设备确认／已读；崩溃重启后恢复未完成投递；静默时段调整通知方式；通道为可插拔接口，本包只实现模拟通道（真实推送通道待司辰授权）。4）Web 试用页增加导入预览、提醒管理与投递状态视图（保持现有前端质量）。5）README 更新。
- **验收：** 无密钥、无网络 `pnpm test` 全部通过，覆盖导入预览／确认／错误行、提醒需同意、规则下发、离线事件重复上报只记一次、投递持久化与崩溃恢复、去重、静默时段。
- **本包不要做：** 真实教务账号或真实课表、真机 App、真实推送／短信／邮箱通道、云浏览器、部署。

#### P2-D 订阅监测与云浏览器接管接口 — 已验收（2026-11-13 13:12）

不阻塞功能，用合成来源与模拟浏览器会话，不登录任何账号、不做真实人机验证、不接真机。

- **基准提交：** P2-C 验收提交（见 `PROGRESS.md`）。
- **允许改动：** 本仓库内 `src/`、`test/`、`web/`、fixtures、包与锁文件、配置模板、README、`.gitignore`、`.env.example`、`PROGRESS.md`，在 `RESEARCH.md` 追加本包记录。
- **产物（对齐 `PRODUCT-SPEC.md`「主动跟进、日程与提醒」中订阅监测与等待未来结果、「云浏览器和手机接管」，及首批验收表「价格和发言监测」「异地手机接管」不依赖真机与账号的部分）：** 1）订阅监测：用户在对话中提出或同意建议后创建；保存来源、条件（如价格阈值、关键词）、上一次检查与命中依据；来源适配器为可插拔接口，本包实现本地 fixture 适配器，可选一个无需账号的公开只读来源（如 RSS/Atom 或公开 JSON，Codex 自选并记录条款），测试不依赖网络；同一来源重复结果合并；来源故障显示为检查失败、恢复后续查；命中附可核对的原始链接，经 P2-C 可靠投递回原会话（默认原侧聊）。有限监测达停止条件后结束。2）云浏览器接管：定义任务进入「等你接管」、短期接管授权、移交时暂停自动化读取与输入、断线／过期停止远程输入、交回后重新检查页面状态的状态机与接口；用模拟浏览器会话实现与测试，不安装真实浏览器、不登录。密码与验证码不进入聊天、模型请求或日志。3）Web 试用页增加监测列表／命中／故障与接管状态视图（保持现有前端质量）。4）README 更新。
- **验收：** 无密钥、无网络 `pnpm test` 全部通过，覆盖创建需同意、阈值命中带出处、重复合并、来源故障可见与续查、停止条件、命中投递回原会话、接管状态机各转换与授权过期、敏感输入不入日志。
- **本包不要做：** 登录任何站点、真实账号、真实人机验证、安装浏览器、真机、部署、对外提交。

### P3 云端开发监督与交付 — 不阻塞部分 P3-A 已验收（2026-11-13 15:30）；DSH／ZCode 运行时、正式部署待司辰

接入 Codex CLI、DSH、ZCode；目标进展、已有任务接手、新指令处理、独立核对与试用交付。已确认：对外部已在运行的 Codex 轮次，先跟进、等该轮结束再发新指令；需要实时转达的任务走受控 App Server 入口。正式部署须司辰另行确认目标香港云和版本。

#### P3-A 执行器适配、Codex 合成监督与试用交付（不部署） — 已验收（2026-11-13 15:30；普通环境 197 项全过、0 skip）

不阻塞功能。用合成任务与可替换的执行器适配层；默认测试不登录 ChatGPT、不调用真实 Codex 网络。本机若已安装并可调用 Codex CLI，可另做可选检查，未安装或失败须明确 skip。不接真机、不正式部署、不对香港云发包。

- **基准提交：** P2-D 验收提交（见 `PROGRESS.md`）。
- **允许改动：** 本仓库内 `src/`、`test/`、`web/`、fixtures、包与锁文件、配置模板、README、`.gitignore`、`.env.example`、`PROGRESS.md`，在 `RESEARCH.md` 追加本包记录。不改已确认需求的实质。
- **产物（对齐 `PRODUCT-SPEC.md`「执行、验证与用户验收」「云服务器上的命令能力」中管理云端 Agent，及首批验收表「云端项目持续跟进」「已有 Codex 任务接手」「工作中追加指令」「无头 agent 验收」「试用交付及部署」中不依赖正式部署、真机与真实账号的部分）：** 1）执行器适配层：可插拔接口（发起任务、取得结构化进度、在当前轮结束后发新指令、收集产物、恢复或停止）。本包实现 mock 执行器（测试默认）和 Codex CLI 适配器（可选本机；不得把 ChatGPT 登录或密钥写入仓库、日志或界面）。为 DSH、ZCode 预留接口，本包不实现其运行时。任务状态为「正在处理」「等你操作」「正在检查」「等你确认结果」「已确认」「需要重做」「已停止」。主助手持有任务归属和当前指令版本。客户端关闭后，服务端任务记录仍保留。2）跟进与接手：合成任务可启动并给出可核对进展；给定已有会话或工作目录时，能找到匹配并在安全时沿原会话继续，同一工作区不得出现第二个当前写入者。对外部已在运行、本进程不能注入的轮次：先跟进，等该轮结束再发新指令（已确认产品行为）；需要实时转达时走受控 App Server 入口（仅当本进程拥有该会话写者）。追加指令须记录同一轮接收，覆盖运行中到达、恰好在轮次结束到达、以及需要中断的指令，且无重复执行。3）独立核对与用户验收：执行器自报完成后，监督器读取实际产物（测试与文件），按已确认验收项复核；自报完成但产物不对则退回为「需要重做」。用户验收绑定产物版本；版本变化后历史决定可查，当前版本须重新验证。4）试用交付（非部署）：本机试用页可查看任务进展、卡点和下一步，打开试用入口并下载与当前版本一致的文件。版本或目标变更后，旧确认不能触发新的交付打包。正式部署、目标香港云和对外发布仍待司辰授权，本包只留接口并明确拒绝。5）Web 试用页增加任务监督视图（保持现有前端质量与动效）。6）README 更新。
- **验收：** 无密钥、无网络 `pnpm test` 全部通过，覆盖上述各点。默认测试不得要求真实 Codex 登录或外网。
- **本包不要做：** 正式部署、git push、对香港云发布、实现 ZCode 或真实云执行器账号、真机、登录司辰个人账号，或把 ChatGPT／模型凭证写入项目。

### P4 首版整体验收 — P4-A 在 gura 完成本机模拟复测，待监工验收；香港云部分待机器到货与司辰确认

串联撤权、文件预览、导出、备份、恢复、断线重连，以及在目标香港云上的独立运行（机器到货并经司辰确认后）。遗留差异由司辰确认。

#### P4-A 撤权、文件预览、导出、备份恢复与断线重连（本机，不部署） — 待监工验收

不阻塞功能（司辰 2026-11-13 05:42 授权第 2 项）。只用虚构样例数据与本机测试环境；不接香港云、不接真机、不用真实账号或个人数据。

- **基准提交：** P3-A 验收提交（见 `PROGRESS.md`）。
- **允许改动：** 本仓库内 `src/`、`test/`、`web/`、fixtures、包与锁文件、配置模板、README、`.gitignore`、`.env.example`、`PROGRESS.md`，在 `RESEARCH.md` 追加本包记录。不改已确认需求的实质。新增依赖须无需账号、免费、许可证可用，并在 RESEARCH.md 记录理由。
- **产物（对齐 `PRODUCT-SPEC.md`「文件、导出和备份」、记忆更正／忘记／撤权段落，及首批验收表「审批与撤权」「断线及恢复」「手机打开交付文件」「导出一段聊天或项目」「备份带走和恢复」中不依赖香港云、真机与真实账号的部分）：** 1）撤权：撤销站点／跨机等权限后，已运行任务在下一次工具调用前读取新授权并停下等待；旧审批不能用于新动作；撤权可审计。2）文件预览：从聊天附件或任务结果打开 PDF、Word、Excel、图片和 PPT；预览不可用时用日常语言说明并提供原件下载；预览与下载版本一致，路径与类型安全。3）导出：从对话或任务发起，导出包含所选范围内可直接阅读的聊天与已交付原件，范围与界面所选一致；临时聊天与被遗忘内容不被带出。4）备份与恢复：生成完整恢复包（含 P1–P3 各表、记忆版本、文件、任务与产物），带校验信息；在隔离测试目录恢复，先校验再写入，失败不破坏现有数据；界面用日常语言说明已恢复内容和需要重新登录的账号；被遗忘事实不从备份复活。5）断线重连：客户端断线、切换会话及服务重启后能追补对话与待办，显示编辑、删除与最新状态，不重复投递。6）Web 试用页增加文件预览、导出、备份／恢复入口与重连状态（保持现有前端质量与动效）。7）README 更新。
- **验收：** 无密钥、无网络 `pnpm test` 全部通过，覆盖上述各点；监工在普通环境复测应 0 skip、0 fail。
- **本包不要做：** 香港云部署或发布、git push、真机、真实账号、个人数据、付费服务、对外发送。

## 当前派发（给正在运行的 Codex 会话）

当前没有正在运行的本机写入包。P4-A 修复和前端改进已经合入 gura 原工作区并完成本机模拟复测，证据见 `PROGRESS.md` 顶部。改动保留未提交，等待复核。仍需在支持 POSIX 锁和完整 Landlock 的 Linux 环境做正式回归。新工作包沿用本文件、`DECISIONS.md` 和 `AGENTS.md` 的边界。

## 司辰指令（2026-11-13 01:17，Sonetto 转达）
- 前端很重要：要舒服、高级、动效到位。做前端相关工作包前，Codex 先评估是否安装合适的前端 skill（设计、动效、组件等）来提升效果，并在 RESEARCH.md 记录选择理由；若参考 Muse 的前端已足够好，可以不装。
- 中转控制台插件见 DECISIONS.md 同日决定，P4 之后再做，前期架构为执行器控制接口和插件入口留好扩展点即可，不得因此影响本体。

## 司辰指令（2026-11-13 05:42，Sonetto 转达）
1. 接入免费公共天气服务（替换离线示例为可选真实源，无源时仍标记缺失）。
2. 继续完成全部不阻塞功能；P2 中需真实账号/手机/个人数据的部分仍停在授权门前，可先做 mock 与接口。
3. 不阻塞功能全部完成后：Codex 自行去 GitHub 调研各模块相关项目，深入分析参考，审查自身实现的正确性与质量，记录到 RESEARCH.md 并修正。

## 重建状态说明
原云端增量未找到完整备份。本目录从gura原包和可见记录重新实现，详见 RECONSTRUCTION.md 与 PROGRESS.md 顶部；不能沿用丢失版本的完整验收结果。当前重建包括日/周聚合、单次提醒、早报提醒快照、有限XLS明细及竞态修复，未扩大到真实账号、真机、外网或部署。

### 第二轮 S3／S4 原执行指南

# Sonetto 第二轮 · 唯一执行指南

规格 **S4** · 2026-11-15（北京时间）· **PAUSED**<br>
经理为当前 Codex 聊天，维护本页并独立验收和集成。用户已启动三级体系。本机后端单写，Lovable 在后端验收通过后接手正式前端。以 [原子能力与实现顺序](./docs/round-2/atomic-capabilities.md) 解释产品行为和取舍。本页自「策划依据」起保留 S3 产品清单和视觉验收作为参考，开发顺序及执行状态以下表为准。

按用户要求，本次在 B3B 验收集成后收口。隔离员工已交付并释放写入，后端候选已核对并保留在本机未提交工作区。等待用户恢复开发指示。

## S4 工作包

| 工作包 | 状态与所有者 | 边界和验收 |
| --- | --- | --- |
| B1 · 服务启停 | **INTEGRATED** 至主仓未提交工作区。员工（`01a1db5b-d3e7-7431-b0df-f204016edd69`）写入被桌面工作区权限拦下，隔离检出未写入。经理从日志提取候选，在独立副本通过专项、Host 及全量回归（258 通过、7 跳过、0 失败）。校验原基线未变后只合入三个已验证文件，逐文件核对 SHA-256。桌面旧请求可能仍显示等待批准，只涉及原隔离目录，经理已结束本包的写入授权。 [全量日志](../sonetto-round-2-coordination/evidence/b1-manager-full-test.log) | 先启动必要服务再提供 HTTP 就绪；启动中途失败后仍可重新启动。正常及失败路径都尽量清理已拥有资源，多次停机等待同一个结果。保留 `--check` 只查 Host 的行为，无接口变化。 |
| B2 · 共用唤醒 | **INTEGRATED** 至主仓未提交工作区。固定版本 CLI 沙箱拦截后更换隔离员工。八个候选路径全部核对，员工回归 49 项通过，经理独立重复了真实回环和恢复共 5 项以及相邻回归。组合版全量 270 项，263 通过、0 失败、7 项平台检查跳过，Mock 自检通过。 [候选散列](../sonetto-round-2-coordination/evidence/b2-candidate.json) · [专项日志](../sonetto-round-2-coordination/evidence/b2-wake-candidate-test.log) · [组合版全量](../sonetto-round-2-coordination/evidence/b2-manager-full-test.log) | 到点和有变化时，使用同一持久入口接回原任务。按来源与规则版本去重。重启、忙碌、暂停和撤权均有用例。 |
| B3A · 聊天安排与注册来源 | **INTEGRATED** 至本机未提交工作区。经理复测实际 Host 和采集专项 5 项并逐文件核对。组合版全量 268 通过、0 失败、7 跳过，HTTP Mock 自检通过。 [候选散列](../sonetto-round-2-coordination/evidence/b3a-candidate.json) · [经理专项](../sonetto-round-2-coordination/evidence/b3a-manager-chat-test.log) · [组合版全量](../sonetto-round-2-coordination/evidence/b3a-manager-full-test.log) | 在真实 Host 普通聊天提出、确认、查看和暂停重复规则。已登记文件变化走同一账本，生成归属原会话的触发记录。 |
| B3B · 主助手运行与结果 | **INTEGRATED**。经理核对基线和候选 SHA-256，只合入 12 个已验收路径。Windows 全量 277 项中 270 通过、0 失败、7 项平台检查跳过，HTTP Mock 自检及两个恢复实测通过。 [候选](../sonetto-round-2-coordination/evidence/b3b-candidate.json) · [全量](../sonetto-round-2-coordination/evidence/b3b-manager-full-test.log) · [恢复](../sonetto-round-2-coordination/evidence/b3b-manager-recovery-probes.log) · [HTTP Mock](../sonetto-round-2-coordination/evidence/b3b-manager-http-mock.log) | 普通聊天确认后，实际 DSH Host 调用限定工具查合成天气或已登记文件，沿原对话各投递一次。测试覆盖同一对话忙碌、宿主退出后的无人恢复、投递事务失败后用原回执补发及上下文隔离。 |
| F1 · 正式前端 | **等待用户恢复指示**。未派工，`lovable-dev` 工作区干净。 | 同一条虚构任务验手机、桌面、断线、原样成果与审批。开发写入 `lovable-dev`，对 `main` 走 PR。 |

### B1 员工执行规格

- 工作区为 `C:/Users/user/.codex/worktrees/sonetto-foundation/muse-local`，Git 解析为同一检出的 `D:/MovedData/codex-worktrees/sonetto-foundation/muse-local`。冻结基线为 `431504296462d13ca8508ec2aa92206cc414d6d8` 加覆盖清单中的 62 个已跟踪改动和 117 个新增文件。逐个字节校对。 [覆盖清单](../sonetto-round-2-coordination/evidence/b1-overlay-baseline.json)
- 只写 `src/main.ts`、必要时新增 `src/service-lifecycle.ts` 和 `test/service-lifecycle.test.mjs`；可读相关源文件。保持重建改动和其他文件，保留候选在隔离工作区，不提交整个脏基线。经理将对照冻结清单按文件提取候选。
- 现有入口先监听，再启动 Worker。一个 Worker 启动失败时，监听器可能仍占用端口，清理也可能遭第一处异常截断。通过实际回环 HTTP 和可控服务覆盖失败不就绪、清理失败仍继续、端口可重用、正常停机以及重复停机等待同一结果。保留原服务初始化和对外行为。`--check` 只核验 Host，异常日志保留脱敏。
- 只用合成数据和隔离端口。用已有锁文件依赖，跑 `node --check test/service-lifecycle.test.mjs`（如果新增文件）、`pnpm run build`、新专项和最接近的现有回归。若本机全局 pnpm 加载缓存遇到权限问题，现有 Corepack 副本 `node C:/Users/user/AppData/Local/node/corepack/v1/pnpm/10.34.6/bin/pnpm.cjs --version` 实测为锁定版本。Windows 保留实际控制器文件锁。真实 POSIX 锁及 Linux Landlock 另验。
- 交付 `READY_FOR_MANAGER_REVIEW` 时附改动路径、SHA-256、命令与实际结果、已知未验边界。若需要扩大写入范围、安装与更改依赖或触碰外部运行环境，先报告具体阻碍。员工只读本指南，经理复核和集成。

### B2 员工执行规格

共用触发数据处理和任务执行分开：规则约定继续哪一件工作、以什么来源、在何时前执行；给已经存在的任务追加一条有来源的指令。先用现有 Mock 和真实 SQLite 测试。后续验收到 DSH 或其他执行器时继续沿用同一规则与来源协议。

- 实际工作目录为 `D:/MovedData/codex-worktrees/sonetto-foundation/muse-local`。只写 `src/wake.ts`、`src/development.ts`、`src/state.ts`、`src/portability.ts`、`src/main.ts`、`src/server.ts`、`src/life-state.ts`（删除预览及取消）和 `test/wake.test.mjs`。本轮可读主仓，不在主仓写入。前端、真实外部源及 DSH Agent 主聊接线由后续包处理。
- 产品入口先走本机已有开发任务 HTTP 树，能明确确认建立规则、读取其进展并用版本暂停。合成变化来源走内部受信适配器。测试成功链复用已有 Mock 的文件产出和版本确认，两次触发之间确认中间成果；尚有待决结果时继续保留原页面和版本。
- 合成证据需针对实际应用入口。运行编译、`node --check test/wake.test.mjs`、唤醒和相邻的任务、端口或备份回归。依赖已安装，可用本机固定 pnpm 的 Corepack 副本。提交候选路径、哈希和验证记录；经理验收并合入，保留用户现有工作。交付时不触碰外网、真实账号或发布。

| 接缝 | 行为与现有依据 |
| --- | --- |
| 创建规则 | 绑定真实用户确认、会话、任务、目标版本、规则版本、有效期和明确的授权快照。首片只绑已有的执行器线程。任务的显示版本随正常工作变化，继续按任务身份。给一次 `at` 保存有显式偏移的绝对时间，给 `event` 保存预登记来源。单次无下一次与规则暂停为不同状态，已到期未处理的唤醒继续受原有效期保护。 |
| 系统事实 | 代码经可信适配器提交来源 ID 和版本；不接受事件内容自称用户名或批准人。稳定触发键为规则、规则版本和已规范化的事件 ID 或 UTC 时间。数据库按键唯一。 |
| 供执行器领取 | 复用 DevelopmentService 的任务租约、指令表和回执。待原线程空闲且无人工指令或决定后，在同一 SQLite 事务追加一次并联结 `occurrenceId` 与 `instructionId`。先处理人工工作。自动指令只继续原线程，现有 `instruct()` 的重新授权、文本推断中断与自动 steer 分支保留给人工入口。数据来源只触发之前批准的动作，正文不作为指令。 |
| 检查边界 | 检查显式规则快照、任务授权、版本、期限、来源与目标。适配器调用前在实际回调再次检查。未派发的暂停、撤销和旧规则应从有效待执行队列退出，同时还能核对原因，不能卡住后续的人工验证或损坏既有成果。调用后收不到确认，沿原指令查回执，明确拒收再安全重试。 |
| 恢复和隔离 | 服务普通重启读未领取的事实，并保留已链接指令。现有备份会枚举 SQLite 表，需补旧包缺表兼容、导出按会话/任务过滤和副本恢复的暂停。归档仍按既有约定继续。删除会话、停止任务、规则变版及撤权后重新授予都不能自动恢复旧规则。 |

现有续办及安全边界见 [人类追加与续办](./src/development.ts#L123) · [执行器送达与未知状态](./src/development.ts#L380) · [权限绑定和旧版兼容](./src/permissions.ts#L21) · [Mock 续接回执](./src/mock-development-executor.ts#L54) · [经实际运行记录的选型验证](../sonetto-round-2-coordination/evidence/wake-reuse-probes.log)。

| B2 验收 | 观察结果 |
| --- | --- |
| 约到点继续 | 使用可控时钟。不提前触发。到点后沿原执行器线程增加一份固定合成工作，任务详情能找到时间来源和最终回执。 |
| 有新变化才继续 | 对同一合成来源先提交相同值，再提交新版本并重放。只有新版本接出一次，最后读取原任务实际结果；探测无变化时模型或执行器调用计数不增。 |
| 关服务再开 | 在入账与接收之间中断，沿原规则和稳定键恢复一次。若执行器已接收但连接中断，以原指令回执对账，证据不足时显示待核对。 |
| 边界 | 忙碌先等待。改版、撤权后重新授予、任务停止、会话删除及恢复副本不执行旧事实。自然推进任务显示版本不会误让同目标下所有规则失效。 |
| 兼容 | B2 前的旧包仍可恢复，自动规则在恢复副本为暂停。原任务的人工追加、确认、旧版成果读取行为走原入口回归。 |

### B3 主助手调用候选

已检查锁定 DSH 的 SDK server 注册的 Cordis `schedule/resolve-agent` 接缝。独立合成探针在实际 `sdk-minimal` 子进程中以结构化自动来源唤醒 Agent，模型只收到一个限定的天气工具，调用一次项目天气服务，得到上海日期与合成 25°C，并收到同一回合的 `turn/end` 和持久化确认。重启 Host 后沿同一运行会话从第一轮推进到第二轮，模型请求未含另一会话的测试标记。该探针用专用插件替代现有 Sonetto 工具插件。应用规则、记忆隔离和结果投影接线待实现。 [Host 探针日志](../sonetto-round-2-coordination/evidence/b3-dsh-host-wake-probe.log) · [重启探针](../sonetto-round-2-coordination/evidence/b3-dsh-host-wake-restart.log)

- 首个能力为现有天气服务的受限只读调用。自动回合只向模型暴露规则批准的工具，派发时再次校验范围、作用对象与授权版本。现有人的工具行为沿用其权限门。天气规则只需要地点、日期和获准的源，从相同 DSH Host 调用时使用隔离的任务上下文，并把结果按产品会话和任务身份回写。只有规则有明确的对话资料授权时才带入允许的记录。当前主聊运行会话会发送其历史及记忆，不能直接用于仅获天气权限的规则。 [既有天气读取验证](../sonetto-round-2-coordination/evidence/wake-weather-probe.log)
- 宿主认领回合、调用工具和结果提交都检查唤醒 ID 确实对应原会话、仍可处理。入箱与应用记录不在同一个存储事务时，先查已接收的证据。SDK 普通调用与自动唤醒先按同一会话串行。
- 真正的 SDK 联测至少覆盖同一会话已开、冷恢复、暂停/撤权、并发人类轮与同 ID 重放。一次跑通读取天气和回原任务的数据流后，才能把此路径纳入前端契约。

天气的最小闭环需要用户从聊天明确提出时间、时区、地点和投递区间，系统保存可暂停的日程，用已依赖的 DSH 时间计算。保存 UTC 计划时间并沿同一规则版本推进下一次。模型在用户初次安排和实际需要处理一条到期记录时运行。重启跨过多个时间点时按规则有效期认最近一次，查当前适用的日期，不能把旧预报当今天。每条触发用原 occurrence ID 将天气工具实际回执与投递关联。同一目的地只发布一条，DSH 普通人类回合仍沿原入口。首个天气许可范围是配置地点和当地日期的只读访问。既有全天早报继续调用自己的天气服务。

变化来源与动作由一个登记规则配对。独立测试可以让数据探测只比较版本，在事务内推进观测并提交变化。其后由同一触发账本决定是否唤醒助手。脚本类来源使用产品现有的工作区隔离与执行器，需能单独停用、限制生命周期和证明来源。正式运行脚本及设备权限按对应隔离环境验收。

文件来源的第一种可用接法由应用登记固定来源 ID、可信目录和文件名。应用在既有时钟周期内调用限量读取，检查同目录内的普通文件并拒绝链接及读取期间变化。只接收递增版本和内容指纹或限定证据，不传文件路径或正文给权限检查。规则绑定来源版本，同一数据无需调用模型。生产适配器接到应用服务启动和关闭。正式试用时，测试程序写入配置文件并走应用自己的读取路由，不能直接调用内部 `observeSynthetic` 代替。现有前台命令接口退出时终止受管进程，持久任意脚本需要额外的授权、隔离及监督验证。 [已有文件检查](./src/local-files.ts#L16) · [来源适配接口](./src/monitor-source.ts)

#### B3A 员工执行规格

使用已合入 B2 的隔离工作区，经理冻结新包输入。复用现有 wake 表，新增会话目标类型。维护规则的版本，另存 Cron 的下一次到期时间和可信文件版次。只接每天一次及一个注册的本机文件来源；普通聊天使用真实模型工具调用路径拟定与确认，依据保存的人类回合核对。天气规则需要时区、固定配置地点、每日时间和截止窗口。文件规则需用户明确确认可信来源。确认绑定该会话及当前可用原话。基础权限沿现有表评估，禁止让模型批准自己提出的规则。聊天中支持查看和暂停。恢复副本暂停，归档继续，侧聊删除和改动原确认时使待处理触发失效。

工作范围是 `src/wake.ts`、`src/wake-tools.ts`、必要时新 `src/wake-source.ts`、`src/dsh-tools-plugin.ts`、`src/dsh-host.ts`、`src/mock-provider.ts`、`src/portability-schema.ts`、`src/config.ts`、`src/main.ts`、必要的备份兼容及 `test/wake-chat.test.mjs`。已安装锁定依赖。正常应用拥有采集，不从宿主或网页信任模型生成的事件。验证真实 DSH Host 聊天、控制时钟、原 SQLite 账本、生产采集入口及无变化零执行。天气运行和结果回写归 B3B。保护前端与主仓，经理整合和验证。

#### B3B 验收

- 应用先用同一唤醒 ID 在 SQLite 认领工作，宿主从该记录派发。崩溃后查原会话中该消息或回执。传输结果不明有可见状态。自动任务的独立会话只持有该规则获准的数据，普通聊天的历史和记忆不进入天气请求。
- 天气工具回执和正确的 DSH `turn/end` 共同证明完成。服务按当天与配置地点核对结果，检查规则和授权仍有效，再将完成和原对话投递放在同一事务。重复处理同一 ID 只可看到同一投递。文件变化使用同一完成和投递机制，回执携带登记来源和触发版次。
- 两个端到端用例都从普通对话提出并明确确认。天气由推进时钟触发，跨重启检查有效时间窗。文件由测试写入已登记文件、正式采集读入后触发。基线和未变化只采取本地读取。核对并发人类消息、撤权、旧版本、无效来源与另一个对话的隐私隔离。

恢复接缝已独立验证。实际锁定 Host 中用 `ctx.agents.create/resume` 和 scoped setup，第一次把已标识消息停在入箱、flush 后终止测试进程。第二次恢复同一条消息、消费并存 DSH 回执，第三次只读同一回合证据。三次共一次天气读取，消息 ID 不变。普通有序关闭会清除尚未运行的入箱，所以应用以自己的 occurrence 成为待派发权威。只有 DSH 已知未入模或无旧接收证据且能证明是派发前才可重新发同一 ID，任何已进入模型或无法确定的旧轮优先查原回执。 [实际断点探针](../sonetto-round-2-coordination/evidence/b3-dsh-host-recover-inbox.log)

#### B3B 实际交付与边界

- 两条旅程共用持久唤醒记录、原对话归属和站内投递。真实 DSH Host 配合离线 Mock 模型验证了配置日期的合成天气和来源的准确版次。自动会话只带本次已获准的只读工具，回执日志没有主聊历史、另一会话记忆或登记文件原文。
- 两个附加实测分别结束本次测试独占的真实 DSH 子进程，以及用 SQLite 触发器让已保存回执的首次发布失败。应用自行恢复宿主，无需人类再发消息。待发布记录在故障解除后复用原证据，最终只有一次读取和一条投递。结果通过现有接口查询，自动回合占用时沿用同会话忙碌提示。 [接口](./docs/lovable-handoff/06-api-contract.md#在原对话安排自动唤醒) · [恢复测试源码](../sonetto-round-2-coordination/tmp/b3b-manager-probes.test.mjs)
- 公网天气、实际联网模型、正式前端、Android 真机通知以及完整 Linux 隔离留在待验范围。工作区保留现有 Git 底点与所有原重建改动。

#### B3B 员工执行方向

延续同一账本。现有应用端文件和时钟 Worker 继续唯一生产触发，用同一进程周期确保 Host 可用并把待派发事实置为可领。Host 工具插件消费，普通聊天及探活期间的非生产 Host 不自行派活。每条来源消息包含 `occurrenceId`，运行会话使用该 occurrence 的稳定独立 ID。复用 AgentRegistry 设定局部上下文和只读工具限制，静默排除主聊天的历史、全局记忆和写入工具。天气动作固定读取获准日期与配置地点；文件动作读该条事件已经写入的来源版次，不读取更新版本。工具用实际回合回执校验，不能依赖模型声称成功。取同一消息绑定的 `tool/result` 与 `turn/end`，flush 后重新核验规则与授权，在原对话的现有收件箱去重键下只发一条附来源的结果。

## 策划依据与功能对照

- **产品目标与期望行为**见 [现行产品策划](./PRODUCT-SPEC.md)。原始版本仍可查阅，为 2026-11-12 的 0.11 版。 [策划原稿](../muse-local-planning-20261112/PRODUCT-SPEC.md)
- **已确认的需求与取舍**以 [需求与决策](./DECISIONS.md) 为准。第一优先级是常驻的私人 AI 助手，开发监督是其中一个能力。旧策划的部署、阶段验收等记录要对照最新指令和当前证据。
- **第一轮做到了哪一步**，查原仓的 [历史开发指南](./GUIDE.md)、[最新进度](./PROGRESS.md) 和 [旧试用页实拍与审计](./docs/lovable-handoff/04-existing-frontend-audit.md)。以下现状已对照源码和本机基线验证记录。

现有实现主要在 `muse-local` 的后端与旧试用页。正式前端 `sonetto-web` 在 `lovable-dev` 的首页仍为 Sonetto 标题页。下表里的现有页面均指主仓试用页，后续迁移到 Lovable 的范围按用户可用流程确认。 [现有正式首页](../sonetto-web/src/routes/index.tsx)

| 功能 | 当前实现与已验证范围 | 后续要做 |
| --- | --- | --- |
| 对话与侧聊 | 主聊、独立侧聊、来源回跳、历史读取、编辑与删除、临时聊天隔离均有本机实现与回归。普通对话还有单活跃回合的限制。 | 首条旅程迁核心对话、单行进度、上下文菜单和桌面布局。然后迁移已有侧聊与临时入口，补多行编辑。另定同一会话如何交代第二件独立工作。 |
| 持久任务与开发监督 | 已有任务账本、进展、追加、停止、演练接手、独立检查、返工和同版试用。当前服务注册 Mock 执行器。Codex App Server 适配已用协议替身验证。 | 先让一次聊天交代能在手机离开后持续，桌面接回同一任务。再接一个实际受控的 Codex 执行器，随后验证 DSH、ZCode 等开发执行器。 |
| 待处理、审批与结果 | 旧页能从待处理找到来源审批，拒绝、过期和模拟一次执行有回归。任务的结果确认已有版本校验。真实命令仍待完整隔离的 Linux 验收。 | 首条旅程把审批对象、版本、后果及回执串到同一个任务。验快速双击、两端竞争、撤权与执行状态未知，保留已有确认和试用语义。 |
| 成果、原件与导出 | 样例 PDF、图片可预览，Word、Excel、PPT 主要查看提取内容，可下载同版原件。已有按对话或项目导出、工作区快照、可下载备份和测试副本恢复。 | 首条旅程接上成果、来源回跳和同版下载。备份恢复以后补逐项继续提醒或任务，未知动作先核对回执。真实通用上传与复杂原格式预览需另验。 |
| 记忆、历史与忘记 | 已有带来源与版本的记忆查询、更正、忘记，SQLite 管理状态，`MEMORY.md` 供查看。删除、遗忘与撤权后的回归已跑。 | 迁记忆管理页。策划里的 `GOALS.md` 和 `journal/` 保留为待核对项，当前源码对应到 `MEMORY.md` 与独立任务账本。 |
| 今天、本周与早报 | 已有今天、本周、无日期待办、07:30 早报和课程教室。可选 Open-Meteo 天气适配已接入，本次走合成天气与离线回归。 | 迁现有入口，用真实地点、课表和当地时区验收定时与失败反馈。手机日历只读接入仍待做。 |
| 课表与提醒 | 可校对导入固定格式 CSV、受限旧 XLS。支持单次指定时间提醒与站内投递。到教学楼提醒使用模拟位置事件。 | 截图识别、实际地理围栏以及考试和作业提醒需另做。补已有提醒的时区、侧聊删除影响和恢复规则。 |
| Android 与个人资料接入 | Kotlin WebView 已有按需开启通知、前台或返回前台补收、按 ID 去重、回原消息。已有构建与单测证据，实体设备尚待验收。 | 真机查授权、后台与锁屏送达。QQ 邮箱和短信按只读设计，系统通知先接获准的微信、QQ、学习通，实际外部数据需授权后验证。 |
| 监测和浏览器接管 | 有合成订阅、来源证据、去重和投递。已有模拟接管、交回与断开后的状态处理。 | 后续接真实商品与资讯来源、账号凭据库和手机接管原浏览器。实际对外提交需逐次确认。 |
| 手机、桌面与常驻运行 | 当前后端与旧页用本机回环，已有本机重连补收。正式网页、受控远程登录、真实跨设备与生产运行还待接入。 | 先在 Windows 用两个独立客户端连同一后端验主旅程，再验远程身份、手机可用性与发布。原生 Electron 桌面壳、Windows 桌面操作、跨机 SSH、语音和可选控制台插件均有后续规划。 |

个人空间是待确认的候选。独立项目档案柜已取消，聊天和交付文件由原对话或任务结果进入。后端首版和扩展功能的顺序、依赖及未确认事项见产品方案。 [已确认功能与取舍](./DECISIONS.md)

## 用户看得见的结果

| 验收 | 通过条件 |
| --- | --- |
| A1 · 手机交代与进度 | 输入「把候雨亭的虚构资料整理成一页，附两份来源」。收到交代有反馈。助手气泡在左、用户在右，长中文和多个附件仍好读，发送始终可达。状态默认一行，从「正在梳理资料」原位变成「正在核对成果」，点开才见阶段和真实可知的结果、故障与重试。返回保持原阅读位置。 |
| A2 · 成果与原消息 | 从原气泡打开第 03 版资料包，看结论、两个虚构来源、待核项和同版原件。预览失败仍能下载第 03 版；文件名、内容和版本对应。关闭后回到原消息和原焦点。 |
| A3 · 一次审批 | 从原位组件和「待处理」进同一审批。若展示待决数量，只算用户能立即处理的事项。说明要替换哪份演练清单、当前第 02 版、将用第 03 版、影响及时效，主按钮为「确认替换一次」，保留「拒绝」。拒绝、超时、旧版和权限失效均不执行；双击或两端同时确认只产生一次有效结果。决定已收到、执行中和成功有各自的反馈，成功以回执为准。 |
| A4 · 接续与恢复 | 手机关闭后任务仍由服务推进；桌面进入同一会话、回合、任务、成果版本与审批，能看到手机后来错过的变化。断网留最后确认状态；重连用同一对象和游标核对，处理过期游标、晚到响应与未知写入；不重复发送，不把刚删除或撤权的内容带回来，不跳到别的会话。 |
| A5 · 视觉与操作 | 同一内容、布局、读序和密度做两套配色。320、390、430 px 手机与 1280 px 桌面都能读、能发送、能打开成果和确认；低频对象操作走长按、右键与键盘菜单。检查选字、滚动、软键盘模拟、焦点还原、200% 缩放、减少动态，以及控件名称和状态表达。 |
| A6 · 工程交付 | 可追溯到准确的后端候选、前端提交与运行证据。正式前端从 `lovable-dev` 经 PR 集成到 `main`。本机跨客户端、真实手机、远程身份、完整 Linux 隔离与真实执行分列结果。 |

后端先用候雨亭和生活提醒做可重复的服务验收。A4 要在两个独立客户端连接同一个 Sonetto 后端时核对原消息、任务和回执。产品前端上线前，Lovable 再完成 A1–A3、A5 的正式界面与整条旅程的浏览器验收。

## 本机基线与证据

| 检查 | 2026-11-15 实测 | 判定 |
| --- | --- | --- |
| G1 · 主仓 `D:/Codex/muse-local` | `master`、HEAD `431504296462d13ca8508ec2aa92206cc414d6d8`，与本地 bundle 的 `origin/master` 一致。62 个已跟踪文件有未提交变动、115 个未跟踪路径、0 暂存；另有 Git 忽略的原始资料。检查前后状态一致，`research/sonetto/` 及原批注仍在，`git diff --check` 退出 0。 | PASS · 重建工作区才是开发基线，Git 提交仅是底点。 |
| G2 · 正式前端 `D:/Codex/sonetto-web` | `lovable-dev` 工作区干净。已有 Git 凭据实际读取 `GURA948/sonetto-web` 私有仓库的远端引用；本机 HEAD、GitHub `lovable-dev`、`main` 均为 `9344a06ab634658e4eb372b7e152177fbbbdaf6d`。当前首页只有 Sonetto 标题，正式旅程未实现。 | PASS |
| G3 · Lovable | 指定 `verify.mjs` 退出 0，OAuth 读回原 [Sonetto](https://lovable.dev/projects/86ee0286-0b2b-4b8b-8c9b-5fb7e8cf29a7) 与非空 Project Knowledge；`workspace_edit`，未发布。当前会话的只读工具另确认项目最新提交与 GitHub 一致。 [访问证据](../sonetto-round-2-coordination/evidence/access.log) | PASS |
| V1 · 主仓构建与回归 | Node 24.19.0 / pnpm 10.34.6。冻结锁、关闭脚本的离线安装通过，锁文件散列不变。`pnpm test` 编译后端与试用 Web；261 项中 254 过、0 失败、7 跳过。 [安装日志](../sonetto-round-2-coordination/evidence/muse-install.log) · [测试日志](../sonetto-round-2-coordination/evidence/muse-test.log) | PASS · Windows 范围 |
| V2 · 本机 HTTP Mock | `run-local.mjs --self-test` 退出 0：会话、消息、游标快照/增量、合成日程和早报、拒绝及一次模拟执行、同版原件与试用。 [自检日志](../sonetto-round-2-coordination/evidence/muse-mock.log) | PASS · 只使用合成资料 |
| V3 · 正式前端 | Bun 1.4.4 不在 PATH，临时使用 [Bun 官方 Windows 发行包](https://github.com/oven-sh/bun/releases/tag/bun-v1.4.4)，校验归档 SHA-256 后按 `bun.lock` 安装，无依赖或锁文件变更。`npm test` 1 项通过，`npm run build` 成功，`npm run lint` 0 错误、6 条已有 Fast Refresh 警告。 [安装](../sonetto-round-2-coordination/evidence/web-install.log) · [测试](../sonetto-round-2-coordination/evidence/web-test.log) · [构建](../sonetto-round-2-coordination/evidence/web-build.log) · [Lint](../sonetto-round-2-coordination/evidence/web-lint.log) | PASS |
| V4 · 真实命令与完整进程 | Windows 跳过 1 项 POSIX flock、6 项 Linux Landlock（4 项执行器，2 项真实 HTTP/Host）。[香港服务器 2](./docs/lovable-handoff/dev-environment/hong-kong-2.md) 的既有探针为 `partial`，此前 6 项未通过；本轮未重新连接。 | BLOCKED · 等 `full` 的 Linux；不影响 F1 |
| V5 · 新界面、实机、远程 | 本轮接手未重跑 Android APK 构建、实体触摸、读屏、生产身份、真实跨设备或真实执行。后续按对应候选验证。 | NOT_TESTED |

本轮开发和验收的依据为这两个 Windows 目录。香港服务器 2 保留同步备用；不从它拉回覆盖当前基线。GitHub CLI 不在本机 PATH，当前私有读取已成功。到 PR 阶段优先复用已授权的 GitHub 网页或 CLI，按实际权限核对，现阶段无需另登录。尚未验证 PR 写入。

## 分工和写入边界

- **用户**。评审产品与后端方案，确认后开工。正式前端阶段看同内容预览，决定色彩、抽象符号及是否保留导航淡微光。真实设备、账号、外部接入和发布在实际需要时确认。
- **Codex 经理**：独占维护本文件，管接口、样例、开发与测试环境，核对预览、GitHub SHA 和实际差异，退回明确缺陷，由原执行方修正；只有经理集成。读取 [已确认决定](./DECISIONS.md)、[产品验收](./PRODUCT-SPEC.md)、[研究](./RESEARCH.md) 和 [第二轮遗留清单](./docs/round-2/baseline-audit.md)；这些原始资料继续有效。
- **执行层**。一名本机 Codex 员工在 Windows 隔离工作区负责后端实现与回归。后端达到产品方案的交接门槛后，Lovable 负责正式前端体验与接口适配，使用私有项目的 `lovable-dev`。经理负责规格、验收和目标分支集成。
- **工作区**：本指导文档和证据位于两个源码 worktree 之外。经理已在本机写入并读回；后端员工启动时先确认能读这个绝对路径。Lovable 无权访问 Windows 目录，派工时给同一规格的所需摘录及已选附件，并核对它确实收到。员工不修改指导文档。
- **保留重建基线**。后端开工前，以 `4315042` 和现有重建改动在 Windows 隔离 worktree 建立本机基线。保存未暂存差异和所需未跟踪文件的清单，核实源码、测试、许可、调研索引及冻结锁完整。运行配置、个人数据、凭据和大包留在原处。候选固定为本地提交 SHA，按相对基线的本包差异集成，遇到重叠先核对归属。前端基线独立绑定 `9344a06` 和候雨亭样例。
- **监督**：Lovable 用消息 ID、完成回执、项目提交、预览和实际积分对账。超时先找原消息，不重复扣费派工。后端用宿主实际可用的任务回报和有界等待，启动时登记任务、目录、base 与回报入口。当前仅核对工具存在；未实测员工上报，未安排后台巡航。

| 资源 | 同时容量 | 何时释放 |
| --- | --- | --- |
| 写入 | 1，目前空闲 | 执行方固定提交，清点本包改动和验证结果后停写。 |
| 本机完整构建、依赖和缓存、浏览器或设备 | 各 1，目前空闲 | 进程退出，原始结果落盘。后端测试使用独立 SQLite 目录和临时回环端口。 |
| 经理验收和集成 | 各 1，仅经理 | 绑定交付提交、证据与目标分支。 |

## 后端先行与前端交接

| 顺序 | 交付证据 |
| --- | --- |
| 产品范围评审 | 用户评审实际要用的功能与后端实现方案，标明首版及后续各功能的边界。 |
| 后端开发 | 从完整重建基线派发单个工作包。先让服务可可靠启停，再分别验收对话和上下文、持久任务与审批、跨端同步和文件，以及生活与数据能力。 |
| 后端验收 | 首版接口、服务实现、真实 HTTP 样例、错误和恢复证据绑定同一提交。真实设备、远程身份和真实执行对应各自环境与权限。 |
| Lovable 正式前端 | 后端交接通过后，以实际接口状态和主题样例写入 `lovable-dev`。经理复核预览、差异和实际使用，再通过 PR 更新 `main`。 |

[候雨亭样例](../sonetto-round-2-coordination/houyuting-mock-s1.json) 保留为测试故事。文件 SHA-256 为 `c3f0d6978efc3d8ee00199d33e3f4e32a51eb05af8151e0f74b0a5ea348484a1`。Lovable 交接时以已验收后端的响应样例为准。

## 工作包、依赖与验收

下表保留 S3 工作包编号及原验收条件。实际任务、顺序和状态使用页首 S4 工作包。

| 包与顺序 | 唯一执行方、排他范围 | 可检查的交付和验收 |
| --- | --- | --- |
| B0 · 接手 | 经理；本地核验与协调文档 | G1–G3、V1–V3 通过；已记录 V4/V5 边界。 |
| B1 · 服务生命周期 | 本机 Codex 员工，范围为启动、关闭、就绪检查和相关测试。 | R2-02。用 Windows 回环和可控服务验证启动失败、清理、重复停机和重启。完整进程锁释放与 Host 握手留 Linux。 |
| 主助手与上下文 | 本机 Codex 员工；DSH 适配、会话、记忆和相关测试。 | 保留主聊、独立侧聊与临时聊，核对实际模型输入中的有关记忆，更正、忘记和撤权后原记录仍可按范围查看。这个工作包先于持久任务接入。 |
| B2 · 单任务服务契约与实现 | 经理定稿接口，员工实现会话、任务、同步、文件、审批的必要改动和回归。 | R2-03/08/09 与 A2–A4。一次交代对应一个任务，保留原消息来源，同版成果和一次审批。模拟断网、请求重复、服务重启和结果未知，均从原对象查回状态。 |
| B3 · 已知 Web 缺陷及量测 | 本机 Codex 员工；消息正文、路由请求限额、同步相关路径 | R2-04/06 与 R2-08 剩余项。发送/编辑采用一致约束，验多行、UTF-8 上限和旧版；请求限额随实际路由而非查询串变化，验导入、演练文件、恢复的边界。以固定合成长历史量测请求数、p95、存储与内存；只修有证据的瓶颈。若阻碍 A1–A4，前移相应小项。SSE、全量重构不在承诺内。 |
| L1 · 生活与恢复 | 本机 Codex 员工；课表、早报、提醒、删除范围、恢复。 | R2-05/07/10。跑上课提醒与站内补收。侧聊删除预览完整且版本正确；时区更新与投递一致；恢复用副本，逐项选择，未知动作先对账。 |
| **F1 · 首条核心预览** | **后端验收后 Lovable；`lovable-dev` 的核心页面、主题、接口样例和验证。** | 用实际后端应答固定候雨亭演练，交付手机对话、成果、审批、桌面与断线私有预览，并给完整提交。先审查，再由用户选色和符号。 |
| F2 · 正式页接后端 | Lovable 复用 F1 页面，按已验收后端实现同源适配器，写 `lovable-dev`。 | 检查慢网、失联和错误，再用两份独立浏览器会话连接同一服务核对 A1–A6。正式界面也覆盖本轮确认的生活入口。 |
| B4 · 受控远程入口 | 本机 Codex 员工；身份、会话和同源边界 | R2-01。现状只允许回环 Host/Origin。等首版设备/账号和接入方式确定后，验失效、退出和越权，特别核对审批和下载；通过前保持回环。 |
| B5 · 单一执行器 | 本机 Codex 员工；受控 Codex 适配与任务回执。 | R2-09 剩余项。隔离环境和实际执行器权限就绪后，在限定的测试工作目录验证续接、停止、失联对账。 |
| L2 · 设备与清理 | Codex 验 Android 及设备，Lovable 按证据修前端 | 先模拟器，再获准目标机，查冷启动、返回、权限拒绝、锁屏文案、来源回跳和断线补收；记录真实读屏。R2-11 只清已确认无引用的代码；历史 ZIP、调研、恢复副本及空配置仓库保留，去留另行决定。 |

真实远程、设备和外部来源属于各自的实现包。用户若把其中一项纳入首版，验收通过后与其他后端功能一同交给 Lovable。

## 后端首批任务与验收

**B1 服务启停。** 目前入口先监听 HTTP，再启动后续服务。如果后续启动失败，异常路径没有关闭监听器。范围是启动入口、相关生命周期实现与直接回归。验收时在 Windows 用隔离数据和回环端口注入启动失败，确认不会出现错误的就绪状态，已取得的资源能清理，同一端口能重新绑定。另验成功启动、重复关闭和重启。完整的 POSIX 锁与 Host 握手在 Linux 核对，真实命令待 Landlock 探针为 `full` 的环境。交付固定本地 SHA、实际命令和结果。 [启动入口](./src/main.ts)

**B2 单任务闭环。** 先复用持久开发任务及 `requestKey`、同步游标、文件版本和审批账本。现有任务的 `turnId` 会更新为执行器回合，聊天来源需要明确保存和核对。现有普通聊天发送也缺少重试键，必须先查状态。定稿时给出一次手机交代如何关联原消息与任务、进度如何读回、文件版本如何取回、审批对象和批准后的执行回执如何对应。 [任务服务](./src/development.ts) · [现有接口](./docs/lovable-handoff/06-api-contract.md)

| B2 验收 | 通过条件 |
| --- | --- |
| 提交与推进 | 同一次交代在持久账本里只有一个任务。重复同一请求返回原结果，键相同但内容不同返回冲突。请求结果未知时先查原记录。客户端离开后服务继续，重启后按账本恢复。 |
| 回到成果与原消息 | 从任务查到原消息和第 03 版成果。预览和下载使用同一版原件，版本失配时回到当前对象核对。 |
| 版本审批 | 绑定来源、替换目标、授权范围和成果版本。拒绝、过期、旧版、撤权时保留第 02 版。双端竞态至多一次有效替换，批准、执行和最终回执分别可查。 |
| 断线恢复 | 保留最后确认状态，按游标补齐同一会话的更新。过期游标用服务器快照重建，晚到响应和删除事件按顺序处理。失联时未确认执行的动作等回执对账。 |
| 交接 | 文档给出请求/响应、状态与错误、同一条旅程的最小样例和接口回归证据。前后端各自先通过针对候选的验证，合流再用两份浏览器上下文和实际本机 HTTP 验证。 |

## F1 · 后端验收后的视觉任务底稿

后端交接完成后启用。以下视觉任务底稿需先使用验收通过的后端接口、实际应答、样例与错误矩阵更新。届时复核原私有项目、`lovable-dev` 及实际 Git SHA，从 `D:/Codex/sonetto-web` 验证候选。初接基线为 `9344a06ab634658e4eb372b7e152177fbbbdaf6d`。

> 在现有 Sonetto 私有项目的 `lovable-dev` 上，用随附的合成候雨亭样例实现手机对话、成果和一次审批，再验证桌面和断线。首次打开能从同一条交代进入全程；可分别回放拒绝、过期、旧版本、批准一次和恢复。让断线保留最后状态，回网后用同一批 ID 对账。所有回执标明「演练」，审批记录不冒充动作已完成。
>
> 参考 Muse 的左右气泡、紧凑输入和选择文字的方式。两套配色共用同一内容、布局、组件和读序：一种试偏蓝灰的暗环境与暖纸，另一种试偏暖墨的暗环境与同类暖纸；最终色值待评审。以 A-U002 的静谧光比和细线、A-P003 的局部微光、A-S031 的资料读序与 B-C001 的收笔为研究线索。十四行诗只用原创小符号。避免常驻大题签、游戏素材和重复「查看待确认操作」。只展示确有用的行内附件和决定。进度默认一行，按需打开详情。
>
> 让「确认替换一次」和「拒绝」就地可用；拒绝无执行，第 03 版被新版本取代时旧授权失效，双击只得一个演练结果。「待处理」与原位使用同一个审批。低频操作至少用复制消息验证触摸长按、右键和键盘菜单；普通点击、快速滑动与选字不能误触。交付 320/390/430 px 手机、1280 px 桌面的同内容 A/B 截图，并附一条可操作流程与错误用例记录。主要文字、弱文字、主要按钮、焦点与风险在各自底色清楚；优先满足交接的 4.5:1 文字、3:1 关键非文字指标。
>
> 使用当前 React、TypeScript、TanStack Start 和现有组件。数据只接 Mock 适配器；不用 Supabase/另建后端，不碰认证、真实数据、系统文件、生产设置、依赖或锁文件，不发布或写 `main`。设计图只作私有参考，运行时及 GitHub 产物不包含游戏图片、角色签名或用户反馈原图。若当前可用，优先使用 Claude Opus。

**拟随派工交付的输入（本次未发送）：**

- [同一候雨亭样例](../sonetto-round-2-coordination/houyuting-mock-s1.json)；现有 [HTTP 合成应答](./docs/lovable-handoff/api/mock-data/examples.json) 用于核对形状。原应答中的任务、审批和 PDF 属于不同演练记录，本次不把它们拼成一条已经验过的旅程。
- [视觉要求](./docs/lovable-handoff/02-visual-design-guidelines.md)、[原图和批注](./docs/lovable-handoff/03-reference-image-index.md)、[交互验收](./docs/lovable-handoff/07-interaction-guidelines.md)、[HTTP 契约](./docs/lovable-handoff/06-api-contract.md) 的首条旅程相关摘录。素材附 A-U002、A-P003、A-S031、B-C001 和 [Muse 对话参考及退稿](./docs/lovable-handoff/assets/README.md)；不足再补。送出后只在同一私有项目内核对可见性。
- 文本原件、来源、回合与审批 ID 在样例内固定；`02/03/04` 是展示版号，接口实际使用不透明版本。现有审批写入传 `{sessionId,version,decision}`；`approved` 只是决定已记录，最终执行看该操作的回执。文件读取用 `file.id + file.version`；待处理的带前缀 ID 不作为审批写入 ID。样例里的演练编排、显示对象/目标版本字段是展示用，真实契约在 B2 另行确认。现有 `GET /v1/sync` 用轮询游标；不虚构 SSE、WebSocket、生产端点。

**验证预算与停止线。** 后端工作按批准后的验收包逐项执行。Lovable 消息与预算在达到交接门槛后按实际范围确认。经理按前端交付的准确 SHA 核对差异，检查构建、测试和 Lint，在浏览器操作主线及拒绝、过期、旧版、双击、断网和同版下载。

## 放行、集成与用户决定

| 门槛 | 决定与下一步 |
| --- | --- |
| S4 开工 | 用户明确启动三级体系，Windows 完整重建基线已校对，后端首包已派发。 |
| 后端交接与 F1 视觉评审 | 后端首版满足交接门槛后开 Lovable 任务。之后由用户在同内容预览里确认阅读面、抽象符号与是否保留局部高光。 |
| B2 规格 | 第一条链路按单任务实现。第二个任务的归属、结果是否必须先打开同版试用才可确认，只有准备制定相关规则且会影响交付时才需要决定；第一条先沿用现有试用/确认语义。 |
| F2 组合通过 | 经理核对后端验收提交和前端候选，审查调用链、回执、版本、并发、失败、恢复和读序。本机组合通过后，正式前端通过 `lovable-dev → main` PR 集成。合并后核对实际目标 SHA 与必要检查。 |
| 真实接入与发布 | 实际需要时才决定远程入口、账号/设备、提醒恢复和发布目标。Windows 或备用机 `partial` 的结果不替代 `full` Linux；没有真实授权与隔离时不执行真实命令，不连接生产数据，也不发布。 |

当前证据只证明接手基线。最终完成以组合版运行证据、用户已接受的偏差、目标分支准确提交和一次对抗式自审为准。结束前核对执行方已停写、无遗留进程和待对账的回执，写入资源与集成队列均已释放。



</details>
