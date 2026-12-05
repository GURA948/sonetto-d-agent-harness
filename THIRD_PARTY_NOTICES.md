# 上游复用与许可

P1-A 直接依赖未修改的官方发布包，没有复制 Muse 反编译代码、Bot 候选源码或上游测试。自有配置、进程适配、mock 与回归测试是本地实现。完整版本与完整性散列见 `pnpm-lock.yaml`。

| 来源及复用范围 | 版本 | 发布包实际许可证 |
|---|---|---|
| [DeepSeek Harness CLI / Host](https://github.com/deepseek-ai/deepseek-harness)，`sdk-minimal` profile、Host 启动和会话执行 | `@deepseek-ai/dsh@0.2.2-rc.1` | MIT，Copyright (c) 2026 DeepSeek |
| 同仓库，LLM 服务、pi-ai 网关适配、SDK wire protocol | `@deepseek-ai/dsh-llm`、`dsh-llm-pi-ai`、`dsh-sdk-protocol` 各 `0.2.2-rc.1` | MIT，Copyright (c) 2026 DeepSeek |
| [官方 TypeScript SDK 发布物](https://registry.npmjs.org/@deepseek-ai/dsh-sdk-client/-/dsh-sdk-client-0.0.1-rc.1.tgz)，启动、run 和关闭 API | `@deepseek-ai/dsh-sdk-client@0.0.1-rc.1` | BSD-3-Clause，Copyright (c) 2026, DeepSeek |
| SDK 的旧版 invariant peer | `@deepseek-ai/dsh-invariants@0.0.1-rc.5` | BSD-3-Clause，Copyright (c) 2026, DeepSeek |
| 同官方仓库的 Cordis 插件 Context API | `@deepseek-ai/cordis@4.1.0` | MIT，Copyright (c) 2021-present Shigma |
| [TypeScript](https://github.com/microsoft/TypeScript)，编译器 | `5.9.3` | Apache-2.0 |
| [Context Attachment Manager](https://github.com/chipfighter/context-attachment-manager)，DSH 适配包（历史图卸载与按需取回）。产品图片开关开启时唯一的历史图卸载所有者 | 仓库 v0.13.1，提交 `0afe5ea`；适配包 `0.11.0` | MIT，Copyright (c) 2026 chipfighter（原文见 `vendor/cam-dsh/LICENSE`，试做副本在 `trial/vendor/cam-dsh/LICENSE`） |
| [DefinitelyTyped](https://github.com/DefinitelyTyped/DefinitelyTyped)，Node 类型 | `@types/node@24.12.2` | MIT |

已对照安装包 `package.json` 和包内 LICENSE 核对直接复用范围，保留 DSH、SDK 和 Cordis 原文于 `licenses/`。其他依赖的许可证、版权和 NOTICE 随官方 npm 包原样安装，不删改。

产品化图片输入把 CAM 的 4 个 DSH 适配文件从 `trial/vendor/cam-dsh` 原样复制到 `vendor/cam-dsh`，未改上游内容；只在 `MUSE_IMAGE_INPUT=1` 时通过运行时 overlay 禁用 DSH 自带 `image-offload` 并插入该包，确保单一卸载所有者。直接依赖 `@deepseek-ai/dsh-compaction-image-offload@0.2.2-rc.1` 是 DSH 官方包，用于 CAM 的投影与类型引用的本地解析；未修改其文件。

本地改动仅为 `package.json` 中旧 SDK 的 peer 版本 overrides 与 invariant dependency extension、`pnpm-workspace.yaml` 中的 Ubuntu glibc 选择，以及运行时生成的 profile overlay。没有改动 `node_modules` 内的上游文件，未引入源码 fork。

2026-11-13 对安装依赖执行 `pnpm licenses list --json`，声明包括 MIT、Apache-2.0、BSD、ISC、MPL-2.0 等。Host 图像依赖传递引入 `@img/sharp-libvips-linux-x64@1.3.4`（LGPL-3.0-or-later）；本包未修改或静态链接该库，也不提交其二进制。将来打包分发依赖或二进制时，应一并保留各包许可、NOTICE 及适用的源码获取材料。可在安装后用同一命令复核当前平台的实际依赖。

## P1-D 浏览器界面与离线 DOM 回归

| 来源及复用范围 | 固定版本 | 实际包内许可 |
|---|---|---|
| [React](https://github.com/facebook/react)，主聊、今天与审批页面；React DOM 生产客户端；scheduler 调度 | `react@19.2.7`、`react-dom@19.2.7`、`scheduler@0.27.0` | MIT，Copyright (c) Meta Platforms, Inc. and affiliates. |
| [DefinitelyTyped](https://github.com/DefinitelyTyped/DefinitelyTyped)，前端类型 | `@types/react@19.2.14`、`@types/react-dom@19.2.3` | MIT，Copyright (c) Microsoft Corporation. |
| [csstype](https://github.com/frenic/csstype)，类型依赖 | `3.2.3` | MIT，Copyright (c) 2017–2018 Fredrik Nicol |
| [mixmark-io/domino](https://github.com/mixmark-io/domino)，仅测试中执行页面 DOM 事件 | `@mixmark-io/domino@2.2.0` | BSD-2-Clause，Copyright (c) 2011 The Mozilla Foundation. |

已检查各实际发行包的 `package.json`、LICENSE 和依赖关系。原许可保留于 `web/licenses/`；React、React DOM 和 scheduler 的许可还由构建原样复制到浏览器可取得的 `/assets/licenses.txt`。未改上游文件、复制测试或引入 fork；`web/build.mjs` 只在固定生产文件外增加静态函数包装和缓存，把 TypeScript 编译结果与它们连接，不使用 eval 或第三方资源 CDN。图形、样式与产品代码是本地实现，Muse 仅为体验研究参照。公开 frontend-design skill 只作评估，未复制或安装。

## P2-A Open-Meteo 天气数据（2026-11-13 核对）

来源：[Open-Meteo Forecast API v1](https://open-meteo.com/en/docs)，服务方 OpenMeteo GmbH。仅通过 HTTPS GET 读取天气代码及当天最低/最高气温；未复制、修改或分发其服务端代码，也未引入其 TypeScript SDK 或新增 npm 依赖。`src/open-meteo.ts` 是本地协议适配；`test/fixtures/open-meteo-daily.json` 为本项目手写合成响应，非真实数据或上游测试。

API 数据按 [Open-Meteo 许可说明](https://open-meteo.com/en/licence)适用 [Creative Commons Attribution 4.0 International（CC BY 4.0）](https://creativecommons.org/licenses/by/4.0/)（[完整法律文本](https://creativecommons.org/licenses/by/4.0/legalcode)）。展示及导出时保留来源、许可链接与改动说明，不暗示上游背书。项目在 API 结果的 `attribution`、天气消息和持久早报中保留这些信息，Web 天气旁显示可点击链接：

> [Weather data by Open-Meteo.com](https://open-meteo.com/) · [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)
>
> 本地改动：按日选取最低/最高气温，WMO 天气代码转为中文。

免费服务另受[使用条款](https://open-meteo.com/en/terms)约束：仅非商业用途；每分钟少于 600 次、每小时少于 5,000 次、每天少于 10,000 次，条款表格另列每月 300,000 次限制。当前为个人助手的非商业使用，不接入付费或注册流程。数据许可允许的商业再使用不等于免费 API 可用于商业服务。服务不保证准确、完整或持续可用；本地失败处理保留缺项。以上是核对当日条款，具体接入与待实测边界见 `RESEARCH.md` P2-A。

## P2-C CSV parser adaptation

`src/csv.ts` adapts only `parseRows` / `token` from [d3-dsv 3.0.1 src/dsv.js](https://github.com/d3/d3-dsv/blob/v3.0.1/src/dsv.js), Copyright 2013–2021 Mike Bostock, ISC. Full notice: `licenses/D3-DSV-ISC.txt`. Local changes: TypeScript, physical row numbers, strict quote validation and record limits. No runtime dependencies from d3 are included; no object conversion or formatting code is copied. Regression cases are locally written against the upstream CSV behavior and project validation requirements.

## Windows controller lease

The controller uses [lickle-lock](https://github.com/Pingid/lickle-lock), pinned to `@lickle/lock@0.0.1` and its matching `@lickle/lock-win32-x64-msvc@0.0.1` prebuilt binary, as already used by the Sonetto phone backend at `1eed0b2`. The local adapter acquires and releases the lock on the controller's own file handle. The dependency is unmodified and its MIT notice is in `licenses/LICKLE-LOCK-MIT.txt`.
