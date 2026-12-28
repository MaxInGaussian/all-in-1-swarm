<p align="center">
  <a href="README.md">English</a> · <strong>简体中文</strong>
</p>

<div align="center">
  <h1>🐝 all-in-1-swarm</h1>
  <p><strong>一条斜杠命令，把 Antigravity 原生 <code>/swarm</code> 变成一支多模型工程团队 —— 直接复用你已有的订阅：OpenAI Codex、Claude Max、Grok（xAI / SuperGrok）、Cursor Agent CLI、Devin CLI、GLM、MiniMax、DeepSeek、Kimi、通义千问、小米 MiMo、腾讯混元 Hy4、OpenRouter 以及任意自定义 Provider。零 OAuth 中转，零 npm 依赖。</strong></p>
</div>

<p align="center">
  <a href="https://github.com/MaxInGaussian/all-in-1-swarm/actions/workflows/validate.yml"><img src="https://github.com/MaxInGaussian/all-in-1-swarm/actions/workflows/validate.yml/badge.svg" alt="CI 状态"></a>
  <a href="https://github.com/MaxInGaussian/all-in-1-swarm/releases"><img src="https://img.shields.io/github/v/release/MaxInGaussian/all-in-1-swarm?color=blue" alt="最新版本"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-green" alt="MIT 许可证"></a>
  <img src="https://img.shields.io/badge/npm%20deps-0-brightgreen" alt="零 npm 依赖">
  <a href="https://github.com/MaxInGaussian/all-in-1-swarm/stargazers"><img src="https://img.shields.io/github/stars/MaxInGaussian/all-in-1-swarm?style=social" alt="GitHub Stars"></a>
</p>

<p align="center">
  <img src="assets/demo-swarm.svg" alt="all-in-1-swarm 分屏多模型协同实时演示" width="900">
  <br>
  <em>左侧：<code>/all-in-1-swarm</code> 终端实时流程 · 右侧：<code>agy</code> 指挥官蜂调度并行 Provider 工蜂与跨模型交叉验证</em>
</p>

## 安装前准备

安装 Git 和 Node.js 20+，登录需要的 CLI。调用模型可能计费。Codex 的 read-only 使用厂商沙箱，Coding 的 readonly 可能只通过工具限制或规划模式约束操作。请在操作系统级沙箱内运行不可信代码。飞书全局权限默认关闭，需主动开启。

远程安装将源码放在 ~/.local/share/all-in-1-swarm/source/，同级 state/{evolve,feishu}/ 保存运行状态。首次复制旧状态并保留原件。本地源码保持原位。Evolve 用自适应岛群探索不同机制，Optimize 围绕满足发布条件的当前最佳方案调整修改范围。设置 config.schema_version 为 3 启用新策略。飞书支持 /evolve 和 /optimize 的 status、log、report、why、budget、stop、resume、apply 子命令。

两种桥接默认均为只读。编辑时，Codex 需显式设置 `sandbox: "workspace-write"`，coding-bridge 需设置 `mode: "edit"`。初始化示例包含新生成的私密协调密钥，应保存在仓库外。请先完成访谈并替换示例评测器、哈希与预检信息，再执行 plan。

```sh
all-in-1-swarm doctor
all-in-1-swarm version
all-in-1-swarm refresh-binaries
all-in-1-swarm-evolve doctor
all-in-1-swarm-evolve schema init
all-in-1-swarm-evolve example --mode optimize
all-in-1-swarm-evolve plan --input /path/to/private-init.json
all-in-1-swarm-evolve log --run ID --tail 5
all-in-1-swarm-evolve report --run ID
# all-in-1-swarm uninstall --keep-state
```

## ⚡ 30 秒快速开始

**macOS / Linux：**

```bash
curl -fsSL https://raw.githubusercontent.com/MaxInGaussian/all-in-1-swarm/main/install.sh | bash
```

**Windows（PowerShell）：**

```powershell
irm https://raw.githubusercontent.com/MaxInGaussian/all-in-1-swarm/main/install.ps1 | iex
# 或从本地克隆目录运行（加上 -AddToPath 可将 %USERPROFILE%\.local\bin 写入用户 PATH）：
.\install.ps1 -AddToPath
```

1. **通过官方 CLI 登录** —— ChatGPT Plus/Pro 执行 `codex login`，Claude Pro/Max 执行 `claude login`，Grok（xAI / SuperGrok 订阅）执行 `grok login`（先安装官方 `grok` CLI：`curl -fsSL https://x.ai/cli/install.sh | bash` 或 `npm install -g @xai-official/grok`；无头机器用 `grok login --device-auth`），Cursor 订阅执行 `cursor-agent login`（官方 `cursor-agent` / `agent` CLI），Devin 订阅执行 `devin auth login`（Cognition 官方 `devin` CLI）；其余模型把 API Key 填进 `~/.config/coding-bridge.env`（`chmod 600`）。
2. **重启 / 重新加载 Antigravity**，让插件与蜂群技能被发现。
3. **召唤蜂群：**

```text
/all-in-1-swarm 重构鉴权与计费模块，补齐单元测试，并生成一张 1536x1024 的登录页主视觉 assets/login-hero.png
```

想手动指定分工？直接点名工蜂：

```text
/all-in-1-swarm Codex 负责后端，Claude 审查安全，GLM 做前端 UI
```

安装脚本会安装两个桥接插件、写入 `node` / `codex` / `claude`（检测到 `grok` / `cursor-agent` / `devin` 时一并）的二进制绝对路径、生成 `~/.local/bin/{codex-bridge,coding-bridge}` 和 `~/.local/bin/all-in-1-swarm-evolve` CLI 垫片、
安装演化引擎、为三个蜂群技能建立软链接，并以 `0600` 初始化 `~/.config/coding-bridge.env` —— **绝不覆盖**已有凭据。

### 首次运行你将获得

- **真正异构的团队** —— Codex、Claude、Grok（xAI / SuperGrok OAuth）、Cursor Agent CLI（单个 Cursor 订阅切换多家族模型）、Devin CLI（单个 Devin 订阅调用 SWE 系列与前沿模型）、GLM、MiniMax、DeepSeek、Kimi、通义千问、MiMo、Hy4、OpenRouter、原生 Gemini，以及你之后添加的任意自定义网关。
- **真正的并行** —— 每个编码工蜂都在各自隔离的 `workspace: "share"` 工作副本中编辑，并通过实时 Swarm 消息看板汇报。
- **对抗式验证** —— 由独立评审者审查 diff 并运行真实测试。其他模型家族已就绪且能带来额外价值时可跨家族评审，也可使用同一家族的独立样本。
- **专业化路由** —— 网页搜索固定走 Antigravity 原生 Google 搜索；位图生成优先交给 Codex `image_gen`。
- **优雅降级与原生 `/swarm` 回退** —— 每次调用都会实时预检，严格跳过未登录 OAuth 或未配置 API Key 的后端（绝不派发未就绪的工蜂）；当所有外部模型都未登录/未配置时，自动无缝回退到 Antigravity 原生 `/swarm`。

## 🚀 v2.2 核心升级 —— 统一 `/all-in-1-swarm:<子功能>` 入口、全模式 Rolecast 与交互式槽位管理

`v2.x` 将所有子能力统一收口到 `/all-in-1-swarm:<子功能>` 命名空间（完整向后兼容旧版 `/all-in-1-swarm-evolve` 与 `/all-in-1-swarm-optimize`），首创跨 **Swarm / Evolve / Optimize** 的 **Rolecast** 可复用多模型分工记忆，新增 `/all-in-1-swarm:list-rolecast` 占位一览与交互式原地编辑（`/all-in-1-swarm:edit-rolecast`）、**非阻塞异步桥接任务**（`codex_start`/`coding_agent_start` + `*_jobs`/`*_log`/`*_cancel`）、`/swarm` 外部模型工蜂 CLI 启动器直连，并确保原生 **Swarm UI**（`swarm_pane` + `open_board` + `@monitor`）与升级目录始终干净可用。

| 统一入口 | 作用 |
| :--- | :--- |
| `/all-in-1-swarm <任务>` | 拉起多模型原生 Swarm 与实时 Swarm UI 看板 |
| `/all-in-1-swarm:allocate-rolecast [编号] <分工>` | 将多阶段 / 并行工蜂分工保存至编号槽位（`1..999`，省略编号自动选最小空位） |
| `/all-in-1-swarm:list-rolecast` *（别名 `:rolecasts`）* | 查看当前所有已占用的 Rolecast 槽位、作用域、分工链与下一个空闲编号，并可直接点选进一步编辑 |
| `/all-in-1-swarm:edit-rolecast <编号\|别名> [修改说明]` | 原地编辑已存 Rolecast 的阶段、模型、推理强度、护栏、别名、作用域、`profile` 或迁移槽位 |
| `/all-in-1-swarm:<N> <任务>` *（或 `/all-in-1-swarm:rolecast<N> <任务>`）* | 一键复刻 Rolecast `#N` 的阶段、模型、推理强度与护栏来执行 `<任务>` |
| `/all-in-1-swarm:deallocate-rolecast <编号\|别名>` | 移除指定槽位（绝不重排其他编号） |
| `/all-in-1-swarm:evolve <目标>` *（或 `:evolve:<N>`，兼容 `/all-in-1-swarm-evolve`）* | 基于冻结基线的带评分多岛群演化探索（支持 Rolecast 记忆） |
| `/all-in-1-swarm:optimize <目标>` *（或 `:optimize:<N>`，兼容 `/all-in-1-swarm-optimize`）* | 围绕可用基线的聚焦信赖域精调优化（支持 Rolecast 记忆） |

## 🎭 Rolecast —— 可复用的多模型分工记忆（真正实现 `1 + 1 > 2`）

<p align="center">
  <img src="assets/demo-rolecast.svg" alt="Rolecast 可复用多模型分工演示：neon-astra-5step 5 阶段接力实现 1 + 1 &gt; 2" width="900">
  <br>
  <em>左侧：<code>/all-in-1-swarm:allocate-rolecast 1</code> 一次保存（或自然语言分工自动记忆），随时 <code>/all-in-1-swarm:1</code> 一键复刻 · 右侧：<code>neon-astra-5step</code> Neon × Astra 五阶段接力与“仅阻塞性 bug”审稿护栏（<code>1 + 1 &gt; 2</code>）</em>
</p>

**Rolecast**（*Role + Cast*，`all-in-1-swarm` 原创概念）把你验证过好用的多模型协作编排 —— 包括串行阶段、并行泳道、模型与推理强度、读写权限以及**阶段级行为护栏** —— 持久化保存在本地槽位（`1..999`，存放于 `state/rolecasts.json`，升级自动保留），下次只需输入 `/all-in-1-swarm:<N>` 即可秒级复刻。

### 为什么需要 Rolecast？官方实测最佳性价比范例：`neon-astra-5step`（`1 + 1 > 2`）

即使公认最强的单一编码模型，也并非在研发的每个环节都是最优解。官方实测下来，用 **GPT-6.3-Astra + Gemini 4 Neon** 组合协作，在**最终产出质量与耗时/额度性价比上双双超越单用 GPT-6.3-Astra**：

- **Gemini 4 Neon (High)** 抓重点极快、搭架构和写清晰紧凑的方案非常顺手，但直接手写复杂生产代码的稳定性不如 GPT-6.3-Astra；
- **GPT-6.3-Astra (High)** 写代码极稳、Bug 极少，但让它从零写方案初稿时容易过度抠细节、写得又长又散；审稿时如果没有明确护栏，也很容易钻牛角尖、连续打回十几轮去打一堆低性价比的微补丁；
- **编排成 Rolecast #1（`neon-astra-5step`）后，让每个模型只做自己最擅长的环节，并用护栏锁死审稿粒度，实现真正的 `1 + 1 > 2`**：

| 阶段 | 角色 | 执笔模型 | 阶段护栏 / 价值 |
| :---: | :--- | :--- | :--- |
| 1 | **方案初稿** | `Gemini 4 Neon (High)` | 抓重点快，架构清晰不发散 |
| 2 | **方案审查** | `GPT-6.3-Astra (High)` | **护栏：“没有阻塞性 bug 就放行，不抠细枝末节”** |
| 3 | **方案定稿** | `Gemini 4 Neon (High)` | 精准吸收真正阻塞点，快速拍板定稿 |
| 4 | **代码实现** | `GPT-6.3-Astra (High)` | 写代码稳、边界完备、少 Bug |
| 5 | **独立验收** | `Gemini 4 Neon (High)` | 客观抽检、全量测试与验收放行 |

一次定义，以后任意任务一键复刻：

```text
/all-in-1-swarm:allocate-rolecast 1 用 Neon (high) 写方案初稿，Astra (high) 审方案（没有阻塞性 bug 就放行，不要抠细节），Neon (high) 定稿，Astra (high) 实现代码并跑测试，Neon (high) 独立验收
/all-in-1-swarm:1 给登录鉴权加上并发安全的 Token 刷新机制并补齐单测
/all-in-1-swarm:list-rolecast
/all-in-1-swarm:edit-rolecast 1 把第 2 阶段审稿模型改为 Claude Opus (high)，作用域改为 all
/all-in-1-swarm:rolecast1
/all-in-1-swarm:deallocate-rolecast 1
```

- **占位一览与交互式编辑（`/all-in-1-swarm:list-rolecast` & `:edit-rolecast`）**：随时输入 `/all-in-1-swarm:list-rolecast` 查看当前所有在占位的 Rolecast 槽位（编号、别名、作用域 `swarm`/`evolve`/`optimize`/`all`、分工链、最近使用时间及下一个空闲槽位），并在桌面端直接点选任意已有 Rolecast 进行详情查看或原地修改（改阶段、换模型/推理强度、调护栏、改别名/作用域/`profile` 或迁移槽位，底层走原子化 `all-in-1-swarm rolecast edit`，自动保留创建时间与最近使用记录）；也可直接一行编辑 `/all-in-1-swarm:edit-rolecast <编号|别名> <修改要求>`（同样支持 `:evolve:list-rolecast`、`:optimize:list-rolecast`）。

- **智能 Rolecast 快捷选单**：当你直接发送 `/all-in-1-swarm <任务>`（或 `/all-in-1-swarm:evolve <目标>` / `/all-in-1-swarm:optimize <目标>`）且未临时指定分工时，若当前会话上下文已使用或定义过兼容的 Rolecast，将自动沿用该配置；若是新会话且本地已有对应模式的 Rolecast，则会**跟随你的输入语种**弹出询问，列出该模式下**最近使用过的 3 个 Rolecast**（默认将最近用过的排在首位 `(Recommended)`，并附带自动路由选项），一点即用。
- **零打扰自动记忆体验**：当你用自然语言显式为当前任务（或 Evolve / Optimize 的提案工蜂与盲审验证官）指定了一套新的多模型分工时，蜂群会**先不打断地直接执行**，完成后自动查重并**跟随你的输入语种**弹出保存提议（例如中文输入就用中文问你是否保存为 `Rolecast #n`，并直接给出下次复刻命令）。在飞书或无头模式下，提议会附在最终回复末尾，仅在你明确回复确认后才写入。
- **Evolve 与 Optimize 同步支持 Rolecast**（`--scope evolve`、`--scope optimize` 或跨模式 `--scope all`）：可记住提案工蜂分工（`structural_rewrite`、`reflective_diff`、`pareto_explore` + `focus_metric`、`research`）、独立盲审验证官席位以及 `profile` 默认配置（`slots`、`research_mode`、`verifier_seats`），同时每次运行依然独立执行实时 preflight 与基线/评估冻结：

```text
/all-in-1-swarm:evolve:allocate-rolecast 2 Codex (high) 负责 structural_rewrite 与 reflective_diff，Neon (high) 负责按需 research，Claude OAuth 任独立盲审 verifier（2 并发槽位）
/all-in-1-swarm:evolve:2 提高量表准确率并保持延迟不变
/all-in-1-swarm:optimize:allocate-rolecast 3 Codex (high) 做聚焦 reflective_diff + Claude 盲审 verifier（1 槽位）
/all-in-1-swarm:optimize:3 降低解析器 p95 延迟且输出完全一致
/all-in-1-swarm:evolve:list-rolecast
/all-in-1-swarm:evolve:edit-rolecast 2 将并发槽位调到 3 并增加第 2 个独立盲审 verifier 席位
```

- 单独发送 `/all-in-1-swarm:<N>`、`/all-in-1-swarm:evolve:<N>` 或 `/all-in-1-swarm:optimize:<N>`（不带任务/目标）仅查看分工详情，不会启动任务或占用 Run ID。别名、作用域、并发锁与 CLI 用法见 [Rolecast 协议](skills/all-in-1-swarm/references/rolecast-protocol.md)。

## 带评分的演化与优化

用 `/all-in-1-swarm:evolve` *（或 `/all-in-1-swarm-evolve`）* 探索多种改进方案。用 `/all-in-1-swarm:optimize` *（或 `/all-in-1-swarm-optimize`）* 在已可用的基线上做针对性改进，默认搜索预算更紧凑。

```text
/all-in-1-swarm:evolve 探索如何改进提示词模板，提高量表评分并保持输出结构
/all-in-1-swarm:evolve:2 用已保存的 Evolve Rolecast #2 执行探索（也可用 `--rolecast 2`）
/all-in-1-swarm:optimize 降低解析器的中位延迟，保持输出一致并遵守内存限制
/all-in-1-swarm:optimize:3 用已保存的 Optimize Rolecast #3 收紧解析器延迟
```

首轮提案前，先通过苏格拉底式访谈明确基线、可修改范围、评估器、硬性约束和预算。16 项检查要求总歧义 `A <= 0.20`、评估歧义 `Eval <= 0.25`，并补齐所有必备条件。桌面端逐题提问。飞书、无头模式和 `--fast` 批量提问，采用相同门槛。

**ShinkaEvolve × GEPA × Swarm** 结合搜索档案与父代选择、基于公开样例和诊断信息的反思，以及异构蜂群工蜂。本地引擎支持确定性评估、配对统计评估和量表评估。候选必须通过重放验证，并获得当前验证小组全员通过，才能进入档案。最终候选还需通过封存的发布评估。用户明确请求 `apply` 后，才将发布包写入仓库。

| 子操作 | 用途 |
| --- | --- |
| `/all-in-1-swarm:evolve status --run ID` | 查看持久化状态、预算、待补证据和发布状态。 |
| `/all-in-1-swarm:evolve resume --run ID` | 刷新模型就绪状态并继续。遇到僵局时，需要澄清存在争议的规则。 |
| `/all-in-1-swarm:evolve stop --run ID` | 暂停运行，可在之后恢复。 |
| `/all-in-1-swarm:evolve apply --run ID` | 检查仓库是否发生变动，并应用确切的待发布包。 |

`/all-in-1-swarm:optimize`（以及旧版 `/all-in-1-swarm-evolve` / `/all-in-1-swarm-optimize`）支持同样的子操作。在飞书中，`feishu-bridge` 已支持完整的演化/优化闭环：多轮纯文本批量访谈、按会话自动追踪活跃 `runId`（`status`/`resume`/`stop`/`apply` 可省略 `--run ID`，显式传入同样生效）、实时分轮评分进度卡片（基线 → 当前最佳分数与增幅、入围/否决摘要与预算）、僵局/校验器告警卡片，以及最终总结与最佳方案卡片（完整 64 位 `content_sha256`、变更文件路径与显式 `apply` 确认指令，绝不自动应用）。单独发送 `/status`、`/resume` 或 `/stop` 管理飞书会话（`/status` 会同时展示当前演化进度）。如果要在回合进行中暂停运行，先发送 `/stop` 中止当前回合，再发送 `/all-in-1-swarm:evolve stop [--run ID]`（或对应的 optimize 命令）持久化暂停引擎运行。

两个技能都使用零 npm 依赖的 `all-in-1-swarm-evolve` CLI，支持 Node 20 及以上版本。优化模式在初始化时设置 `config.mode: "optimize"`。在运行所属仓库下，可用 `all-in-1-swarm-evolve status --run ID --json` 或 `all-in-1-swarm-evolve report --run ID --json` 查看进度和报告。如果初始化时指定了 `--state-dir`，后续调用需使用同一目录。源码入口为 `node evolve-engine/bin/all-in-1-swarm-evolve.mjs`。配置细节和完整命令见[访谈协议](skills/all-in-1-swarm-evolve/references/interview-protocol.md)和[引擎参考](skills/all-in-1-swarm-evolve/references/algorithm-spec.md)。

## 为什么不只用原生 `/swarm`？

| 能力 | 原生 `/swarm` | **`all-in-1-swarm`** |
| :--- | :--- | :--- |
| **模型多样性** | 仅 Gemini 家族 | **15 个内置外部 Provider（`codex` + 14 个 `coding-bridge` 内置 Provider）+ 原生 Gemini + 无限自定义 `<PREFIX>_*`** |
| **订阅复用** | 只消耗 Antigravity 额度 | 复用已有的 **ChatGPT Plus/Pro、Claude Pro/Max、Grok（xAI / SuperGrok）、Cursor Agent CLI、Devin CLI，以及国内 / 国际 Coding Plan** |
| **认证与官方 CLI 安全** | 不适用 | 直接调用官方本地 `codex`、`claude`、`grok`（`grok-build`）、`cursor-agent`（`agent`）与 `devin` CLI —— **无第三方 OAuth 反向代理，无 Token 抓取** |
| **跨模型评审** | 同一模型家族自我评审 | **独立的 `@verifier` 修复闭环**，适合时跨家族评审，基于真实 diff 与真实测试 |
| **专业化路由** | 一个模型包打天下 | 网页搜索固定走 **Antigravity 原生 Google 搜索**；位图生成优先走 **Codex `image_gen`** |
| **子工蜂 MCP 兼容** | 子工蜂内 MCP 被禁用 | **双模式 MCP + `~/.local/bin/{codex-bridge,coding-bridge}` CLI 垫片**，透明绕开子工蜂 MCP 限制 |
| **移动端 IM 控制** | 仅桌面 CLI / IDE | **内置飞书（`lark-cli`）移动端桥接** —— `/new`、`/resume` 会话选择器、自然对话续聊与实时分色工蜂看板卡片 |
| **运行时体积** | — | **零 npm 依赖** —— 纯 Node.js 标准库，单文件 ESM 桥接 |

原生能力一个不少：实时 Swarm 看板、Graph 回放、`workspace: "share"` 并行隔离、`@monitor` 卡死恢复、
多轮 `thread_id` 修复闭环。你只是不再被锁死在单一模型家族上。

## 🐝 认识蜂群

<p align="center"><img src="assets/banner.png" alt="all-in-1-swarm Q 版多模型蜂群横幅" width="840"></p>

**15 个内置外部 Provider** —— `codex`（ChatGPT OAuth）+ **14 个 `coding-bridge` 内置 Provider** —— 再加上
原生 Gemini 与 Google 搜索，以及无限量的自定义 `<PREFIX>_*` 端点：

| Provider | 认证方式 | 默认模型 | 擅长 |
| :--- | :--- | :--- | :--- |
| `codex` | ChatGPT OAuth | Codex CLI 配置的默认模型（例如 `gpt-6.2-sol`） | 深度编码、严格评审、位图生成 |
| `claude-oauth` | Claude Pro/Max | CLI 默认 | 超长上下文架构与审计 |
| `grok-oauth` | xAI / SuperGrok OAuth（`grok login`） | CLI 默认 *（或 `GROK_OAUTH_MODEL`）* | 架构、编码与调试，推理快 —— 不走 API Key 计费 |
| `cursor-oauth` | Cursor OAuth（`cursor-agent login`） | CLI 默认 *（或 `CURSOR_OAUTH_MODEL` / 按调用切换模型）* | 单个 Cursor 订阅下调度多家族模型编码与跨模型评审 |
| `devin-oauth` | Devin OAuth（`devin auth login`） | CLI 默认 *（或 `DEVIN_OAUTH_MODEL`）* | 单个 Devin 订阅下调用 SWE 系列与前沿模型，擅长智能体式编码、仓库级重构与独立评审 |
| `anthropic` | API Key | `claude-opus-5-5` | 硬核推理、方案撰写 |
| `xai` | API Key（`XAI_API_KEY`，按量付费） | `grok-4.7` | 快速迭代、覆盖面广 |
| `glm` | API Key | `glm-5.4` | 国内 / 国际 Coding Plan 主力 |
| `minimax` | API Key | `MiniMax-M4` | 并行 UI 与功能赛道 |
| `deepseek` | API Key | `deepseek-flash` | 低成本快速生成测试 |
| `kimi` | API Key | `kimi-k3.1-pro` | 超大上下文重构 |
| `qwen` | API Key | `qwen4-max` | 多语言文档与代码 |
| `mimo` | API Key | `mimo-v2.6-pro` | Token Plan 高吞吐 |
| `hy4` | API Key | `hy4` | 腾讯云套餐任务 |
| `openrouter` | Bearer | `anthropic/claude-sonnet-5.5` | 按需接入任意模型 slug |
| `gemini` | 原生 | Antigravity 默认 | 搜索、编排、Shell 工蜂 |

所有 Provider 都以 `@<provider>-worker` 工蜂的形式暴露给协调者。API 类 Provider 的配置从 `~/.config/coding-bridge.env`
热加载（改完即生效，无需重启），并按配置指纹缓存 `POST <BASE_URL>/v1/messages` 探测验证；OAuth 类 Provider
则直接复用官方 CLI 的登录态（`claude-oauth` 看 `claude auth status`，`grok-oauth` 看 `grok models`，`cursor-oauth` 看 `cursor-agent status`，`devin-oauth` 看 `devin auth status`），完全不需要 API Key。

## 🇨🇳 国内 Coding Plan / Anthropic 兼容端点速查表

| 厂商 | 国内 Anthropic 兼容端点 | 默认模型 | 环境变量前缀 |
| :--- | :--- | :--- | :--- |
| 智谱 GLM | `https://open.bigmodel.cn/api/anthropic` | `glm-5.4` | `GLM_*` |
| MiniMax | `https://api.minimaxi.com/anthropic` | `MiniMax-M4` | `MINIMAX_*` |
| DeepSeek | `https://api.deepseek.com/anthropic` | `deepseek-flash` | `DEEPSEEK_*` |
| Kimi（月之暗面） | `https://api.moonshot.cn/anthropic` | `kimi-k3.1-pro` | `KIMI_*` |
| 通义千问 Qwen | `https://dashscope.aliyuncs.com/apps/anthropic` | `qwen4-max` | `QWEN_*` |
| 小米 MiMo | `https://token-plan-cn.xiaomimimo.com/anthropic` | `mimo-v2.6-pro` | `MIMO_*` |
| 腾讯混元 Hy4 | `https://tokenhub.tencentmaas.com/plan/anthropic` | `hy4` | `HY4_*` |

> ⚠️ **国内 Key 必须配国内端点、国际 Key 必须配国际端点（混用会报 401）。**
> 智谱、MiniMax、Kimi、通义千问的国内站与国际站是**两套独立账号体系**，Key 不通用；
> 端点必须与 Key 的签发平台一致。

在国际端点与套餐端点请查阅下方完整的 Provider 参照表。完整注释模板见
[`coding-bridge.env.example`](coding-bridge.env.example)。

显式分工始终优先于自动路由；不写分工时，协调者会依据能力、上下文规模与当前负载，从已验证的
Provider 列表中挑选工蜂。更多示例：`把仓库迁移到 ESM 并让第二个模型逐个 diff 复核`、
`Kimi 重构解析器 + DeepSeek 写特征测试 + Codex 审查安全`、`先调研 OAuth 设备流规范再实现并出主视觉`。

---

<details>
<summary><strong>全部 15 个内置 Provider、默认模型与国内 / 国际端点</strong></summary>

<br>

| Provider *(别名)* | 认证模式 | 默认模型 | 国际端点 | 国内 / 套餐端点 |
| :--- | :--- | :--- | :--- | :--- |
| **`codex`** | ChatGPT OAuth（`codex login`） | Codex CLI 配置的默认模型（例如 `gpt-6.2-sol`） | 本地 Codex CLI | — |
| **`claude-oauth`** *(claude)* | 原生 `claude login` | Claude CLI 默认 *(或 `CLAUDE_OAUTH_MODEL`)* | Anthropic 第一方 | — |
| **`grok-oauth`** *(grok-build, xai-oauth)* | 原生 `grok login`（xAI / SuperGrok 订阅） | `grok` CLI 默认 *（或 `GROK_OAUTH_MODEL`）* | 本地 `grok`（`grok-build`）CLI | — |
| **`cursor-oauth`** *(cursor, cursor-agent, cursor-cli)* | 原生 `cursor-agent login`（Cursor 订阅） | Cursor CLI 默认 *（或 `CURSOR_OAUTH_MODEL`）* | 本地 `cursor-agent`（`agent`）CLI | — |
| **`devin-oauth`** *(devin, devin-cli)* | 原生 `devin auth login`（Devin 订阅） | Devin CLI 默认 *（或 `DEVIN_OAUTH_MODEL`）* | 本地 `devin` CLI | — |
| **`anthropic`** *(claude-api)* | `api_key`（`--bare`） | `claude-opus-5-5` | `https://api.anthropic.com` | — |
| **`xai`** *(grok)* | `api_key`（`--bare`，`XAI_API_KEY` 按量付费） | `grok-4.7` | `https://api.x.ai` | — |
| **`glm`** *(zai, zhipu)* | `api_key`（`--bare`） | `glm-5.4` | `https://api.z.ai/api/anthropic` | 国内 `https://open.bigmodel.cn/api/anthropic` |
| **`minimax`** | `api_key`（`--bare`） | `MiniMax-M4` | `https://api.minimax.io/anthropic` | 国内 `https://api.minimaxi.com/anthropic` |
| **`deepseek`** | `api_key`（`--bare`） | `deepseek-flash` | `https://api.deepseek.com/anthropic` | — |
| **`kimi`** *(moonshot)* | `api_key`（`--bare`） | `kimi-k3.1-pro` | `https://api.moonshot.ai/anthropic` | 国内 `https://api.moonshot.cn/anthropic` |
| **`qwen`** *(dashscope)* | `api_key`（`--bare`） | `qwen4-max` | `https://dashscope-intl.aliyuncs.com/apps/anthropic` | 国内 `https://dashscope.aliyuncs.com/apps/anthropic` |
| **`mimo`** *(xiaomi)* | `api_key`（`--bare`） | `mimo-v2.6-pro` | `https://api.xiaomimimo.com/anthropic` | 套餐 `https://token-plan-{cn,sgp,ams}.xiaomimimo.com/anthropic` |
| **`hy4`** *(hunyuan, tencent)* | `api_key`（`--bare`） | `hy4` | `https://tokenhub.tencentmaas.com/plan/anthropic` | — |
| **`openrouter`** *(or)* | `bearer` | `anthropic/claude-sonnet-5.5` | `https://openrouter.ai/api` | — |

**说明**

- **`claude-oauth`**：只要 `claude auth status` 返回 `loggedIn: true` 就会自动启用，可与 `anthropic`（API Key）Provider 在同一支蜂群中共存。如需退出，设置 `CLAUDE_OAUTH_ENABLED=false`。
- **`grok-oauth`**（别名 `grok-build`、`xai-oauth`；工蜂 `@grok-oauth-worker`）通过官方 `grok`（`grok-build`）CLI 复用你的 **xAI / SuperGrok 订阅** —— 不需要 API Key，也不产生 API Key 计费。只要找到 `grok` 可执行文件（`~/.grok/bin/grok`、`~/.local/bin/grok` 或 `PATH`；可在桥接服务器环境中用 `GROK_BIN` 覆盖 —— `install.sh` 会固定检测到的路径）且 `grok models` 执行成功（在未设置 `XAI_API_KEY` 的情况下），它就会自动启用。安装：`curl -fsSL https://x.ai/cli/install.sh | bash` 或 `npm install -g @xai-official/grok`；认证：`grok login`（无头机器用 `grok login --device-auth`）；`grok logout` 清除登录态。热加载配置项：`GROK_OAUTH_ENABLED=false` 退出、`GROK_OAUTH_MODEL`（例如 `grok-4.6`；未设置则用 CLI 默认）、`GROK_OAUTH_MODEL_EFFORT` / `GROK_OAUTH_EFFORT`（`none`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`）以及 `GROK_OAUTH_ROLE`。桥接会从每个 `grok-oauth` 子进程中剥离 `XAI_API_KEY` / `GROK_API_KEY`，确保始终使用 `~/.grok/auth.json`；而 `grok` 这个别名仍然指向 `xai`（API Key）Provider —— 因此 **`grok-oauth`（订阅 OAuth）与 `xai`（`XAI_API_KEY` 按量付费）可以同时配置、并行使用**。
- **`cursor-oauth`**（别名 `cursor`、`cursor-agent`、`cursor-cli`；工蜂 `@cursor-oauth-worker`）通过官方 `cursor-agent`（`agent`）CLI 复用你的 **Cursor 订阅** —— 单个订阅即可调用多个前沿模型家族（Claude、GPT、Grok、Kimi、GLM、DeepSeek 等），无需额外申请各家 API Key。只要检测到 `cursor-agent` 或 `agent` 可执行文件（`~/.local/bin`、`~/.cursor/bin` 或 `PATH`；可在桥接服务器环境中用 `CURSOR_BIN` / `CURSOR_AGENT_BIN` 覆盖 —— `install.sh` 会固定检测到的路径）且 `cursor-agent status` 确认已登录（剥离 `CURSOR_API_KEY` / `GROK_BUILD_API_KEY`），即自动启用。`coding_bridge_status` 还会通过 `cursor-agent models` 自动发现 `available_models`，方便同一 Cursor 订阅通过单次调用的 `"model"` 参数把不同模型家族分别派给并行工蜂与跨模型 `@verifier`（推理强度直接编码在模型 slug 中，如 `claude-opus-4-8[effort=high]` 或 `gpt-6.2-sol-high`）。热加载配置项：`CURSOR_OAUTH_ENABLED=false`、`CURSOR_OAUTH_MODEL`（或 `CURSOR_AGENT_MODEL`）与 `CURSOR_OAUTH_ROLE`。
- **`devin-oauth`**（别名 `devin`、`devin-cli`；工蜂 `@devin-oauth-worker`）通过 Cognition 官方本地 `devin` CLI 复用你的 **Devin 订阅** —— 无需 API Key。只要检测到 `devin` 可执行文件（`~/.local/bin/devin`、`PATH`，或用 `DEVIN_BIN` 覆盖 —— `install.sh` / `install.ps1` 会固定检测到的路径）且 `devin auth status` 显示 `Logged in`，即自动启用；用 `devin auth login`（或交互式启动一次 `devin`）登录，`devin auth logout` 清除登录态。`coding_bridge_status` 还会给出账号邮箱 / 套餐等级与 `available_models`（来自 `devin models` 的模型家族，如 `swe-2.1`、`swe-2`、`claude-opus-5.5`）。可在 `~/.config/coding-bridge.env` 中热加载的配置项：`DEVIN_OAUTH_ENABLED=false`（关闭）、`DEVIN_OAUTH_MODEL`（`devin models` 中的家族或变体 slug，如 `swe-2-1-high`；留空则用 CLI 默认）、`DEVIN_OAUTH_ROLE`，以及需显式开启的 `DEVIN_OAUTH_RESPECT_WORKSPACE_TRUST=false`。推理强度编码在模型变体 slug 中（与 Cursor 相同），因此通用的 `effort` 参数会被忽略并返回 `effort_note`；不支持 `ephemeral` 会话。
- **区域账号**：智谱 / Z.ai、MiniMax、月之暗面 / Kimi、阿里云 / 通义千问的国内站与国际站使用彼此独立的 Key，`*_BASE_URL` 必须与 Key 的签发平台一致，否则返回 `401`。
- **`openrouter`**：使用 `bearer` 模式（`Authorization: Bearer`，`ANTHROPIC_API_KEY=""`）。可通过 `OPENROUTER_MODEL` 传入任意 OpenRouter slug，例如 `x-ai/grok-4.7`、`deepseek/deepseek-v4.1-flash`。**不要**在 `https://openrouter.ai/api` 后面追加 `/v1`。
- 所有 API 类 `*_BASE_URL` 必须实现 Anthropic Messages API（`POST <BASE_URL>/v1/messages`），**不能**是 OpenAI 的 `/v1` Chat 端点。
- 完整注释模板见 [`coding-bridge.env.example`](coding-bridge.env.example)。

</details>

<details>
<summary><strong>添加任意自定义 <code>&lt;PREFIX&gt;_*</code> Provider（零代码改动）</strong></summary>

<br>

在 `~/.config/coding-bridge.env` 末尾追加一段大写前缀配置，下一次工具调用即被识别 —— **无需重启、
无需改代码** —— 并自动成为 `@<prefix>-worker` 工蜂：

```dotenv
CORP_GW_BASE_URL=https://llm-gateway.internal.example.com/anthropic
CORP_GW_API_KEY=sk-your-key
CORP_GW_MODEL=my-internal-coder
CORP_GW_MODEL_EFFORT=high
CORP_GW_AUTH_MODE=api_key
CORP_GW_ROLE=Internal codebase auditing and compliance verification
```

| 后缀 | 必填 | 说明 |
| :--- | :---: | :--- |
| `<PREFIX>_BASE_URL` | 是 | Anthropic 兼容基础地址（服务端会追加 `/v1/messages`）。 |
| `<PREFIX>_API_KEY` | 是 | 通过 `x-api-key`（`api_key`）或 `Authorization: Bearer`（`bearer`）发送。 |
| `<PREFIX>_MODEL` | 是 | 映射到 Claude Code 内部所有模型槽位的模型 ID。 |
| `<PREFIX>_MODEL_EFFORT` | 否 | `low`、`medium`、`high`、`xhigh`、`max`（也接受 `<PREFIX>_EFFORT`）；单次调用的 `effort` 优先级更高。 |
| `<PREFIX>_AUTH_MODE` | 否 | `api_key`（默认，`claude --bare` + `x-api-key`）或 `bearer`。 |
| `<PREFIX>_ROLE` | 否 | 供协调者做自动任务路由的专长提示。 |

**首次运行的 `/v1/messages` 缓存探测。** 启动时 `/all-in-1-swarm` 会调用
`coding_bridge_status(verify_new: true)`：

1. 新配置和缓存过期的 API 会收到一次 16 token 的 `POST <BASE_URL>/v1/messages` 探测。缓存按服务商、认证模式、地址、模型、凭据和 CLI 版本区分。
2. 只有返回 HTTP `2xx` 成功状态且响应体是合法 Anthropic Messages 结构（`type: "message"` 或 `content` 数组）的 Provider 才会进入 `ready_providers`。OpenAI 风格的 `choices` 响应、`401`、错误模型 ID 都会立刻失败并给出可操作的诊断信息。
3. 已验证的指纹会缓存到 `~/.gemini/antigravity/plugin_data/coding-bridge/probe-cache.json`（`0600`），成功记录有效期为 12 小时，失败记录为 20 秒。传入 `force_verify: true` 可重新测试。

</details>

<details>
<summary><strong>架构、双模式 MCP + CLI 执行与安全</strong></summary>

<br>

```text
用户：/all-in-1-swarm <任务>
  │
  ▼
Antigravity 原生 Swarm 协调者（当前会话主模型）
  ├── 共享消息看板 + Overview 面板 + @monitor 卡死恢复
  │
  ├── @codex-worker / @codex-assets        [Shell 工蜂 | workspace: "share"]
  │     └── codex-bridge  （Node.js 标准库，0 npm 依赖）
  │           └── 本地 Codex CLI：exec / resume / review / 内置 image_gen
  │                 └── 官方 ChatGPT OAuth（`codex login`）
  │
  ├── @grok-oauth-worker   [Shell 工蜂 | workspace: "share"]
  │     └── coding-bridge  （Node.js 标准库，0 npm 依赖）
  │           └── 本地官方 `grok`（grok-build）CLI 子进程：`grok -p <prompt> --output-format json --cwd <PATH>`
  │                 └── 官方 xAI / SuperGrok OAuth（`grok login` → `~/.grok/auth.json`；环境中的 API Key 已剥离）
  │
  ├── @cursor-oauth-worker   [Shell 工蜂 | workspace: "share"]
  │     └── coding-bridge  （Node.js 标准库，0 npm 依赖）
  │           └── 本地官方 `cursor-agent`（`agent`）CLI 子进程：`cursor-agent -p --output-format json --workspace <PATH> --trust`（经 stdin 传入 prompt）
  │                 └── 官方 Cursor OAuth（`cursor-agent login`；已剥离 `CURSOR_API_KEY`/`GROK_BUILD_API_KEY`；支持单次调用 `--model` 切换多家族模型）
  │
  ├── @devin-oauth-worker   [Shell 工蜂 | workspace: "share"]
  │     └── coding-bridge  （Node.js 标准库，0 npm 依赖）
  │           └── 本地官方 `devin` CLI 子进程：`devin -p --prompt-file <TMPFILE> --permission-mode <MODE> --export <TMPFILE>`（cwd = 目标目录）
  │                 └── 官方 Devin OAuth（`devin auth login`；已剥离 `DEVIN_API_KEY` / `DEVIN_ORG_ID` 等；支持单次调用 `--model` 切换模型）
  │
  ├── @glm-worker / @minimax-worker / @<custom>-worker   [Shell 工蜂 | workspace: "share"]
  │     └── coding-bridge  （Node.js 标准库，0 npm 依赖）
  │           └── 隔离的 `claude -p` 子进程（逐进程环境变量注入）
  │                 └── 任意 Anthropic Messages API 端点（`POST <BASE_URL>/v1/messages`）
  │
  ├── @web-researcher   [原生 Antigravity | workspace: "inherit"]
  │     └── 原生 Google 搜索 + 浏览器 → 结论发布到看板（`#seq`）
  │
  └── @verifier   [跨模型只读 diff 审计 + 真实测试套件]
```

**能力路由默认值**

| 能力 | 默认引擎 | 原因 |
| :--- | :--- | :--- |
| **网页搜索与实时文档** | Antigravity 原生 `@web-researcher` | 搜索质量最佳，结论经看板只共享一次；`coding-bridge` 对 Claude 系 Provider 默认禁用 `WebSearch`/`WebFetch`，对 `grok` CLI 默认传 `--disable-web-search`，让外部工蜂专注本地代码。 |
| **位图生成 / 编辑** | Codex `codex_generate_image` | 基于 ChatGPT OAuth 的原生 `image_gen` —— 无需 `OPENAI_API_KEY`，支持真实透明通道、最高 4K、通过 `thread_id` 迭代修改。 |
| **并行编码、长上下文与交叉评审** | Codex + Grok OAuth + Cursor OAuth + Devin OAuth + GLM + MiniMax + 自定义 `<PREFIX>_*` | 隔离的 `workspace: "share"` 编辑 + 跨模型 `@verifier` 审计。 |

**双模式 MCP + CLI。** Antigravity 在 Swarm 子工蜂会话内会限制 MCP 服务器访问。因此两个桥接既以
**stdio MCP 服务器**形式运行（普通对话与协调者使用），也以**本地 CLI 可执行文件**形式运行 ——
`~/.local/bin/codex-bridge` 与 `~/.local/bin/coding-bridge`，由 `install.sh` 安装。每个工蜂都能以
真正的并行度独立驱动外部模型，且不会向用户暴露任何 MCP 权限错误。

**`claude --bare -p` 隔离。** 只有 `api_key` 模式在 `--bare` 下运行，它会忽略你的系统钥匙串、
Claude OAuth 会话、全局 Hook、插件、LSP、自动记忆与 `CLAUDE.md`。逐子进程注入的环境变量包括
`ANTHROPIC_BASE_URL`、`ANTHROPIC_API_KEY`、`ANTHROPIC_MODEL`、
`ANTHROPIC_DEFAULT_{HAIKU,SONNET,OPUS}_MODEL`、`CLAUDE_CODE_SUBAGENT_MODEL`、
`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`，同时删除 `ANTHROPIC_AUTH_TOKEN`、
`CLAUDE_CODE_OAUTH_TOKEN` 以及 Bedrock / Vertex / Foundry 相关变量。你的个人 Claude Code 账号
不会被污染。

Bearer 模式设置 `ANTHROPIC_AUTH_TOKEN` 并清空 `ANTHROPIC_API_KEY`。Bearer 和 Claude OAuth 都省略 `--bare`，使用严格的 MCP 配置和空的 `--setting-sources`。运行不受信任的代码仍需操作系统沙箱。

API 派发需要有效的成功探测记录。用 `coding-bridge status --args '{"verify_new":true}'` 授权 API 探测。命令行状态查询仅在显式设置 `verify_new` 或 `force_verify` 为 true 时才会发起新的 API 探测。v3 每次预检要求所有工蜂和评审者都带有 `state:"READY"`。未签名的 v3 快照仅供查看，请保留原件并新建运行。

向 `coding-bridge status` 传入管道数据 `{"verify_new":false}` 可跳过新 API 探测。输入有延迟时请加 `--stdin`。`doctor` 默认离线。只有工作区评审包含未被忽略的未跟踪文件内容。完整评审按文件拆分，最多 16 份，每份 80,000 字节。覆盖不全时须在本地核对全部变更。

**`grok -p` 隔离（`grok-oauth`）。** `coding-bridge` 把官方 `grok`（`grok-build`）CLI 直接作为本地子进程运行
—— 零第三方 OAuth 中转 —— 形如 `grok -p <prompt> --output-format json --cwd <PATH> [-m <MODEL>] [--reasoning-effort <LEVEL>]`，
并通过 `-r <sessionId>` 恢复会话。桥接会从子进程环境中删除 `XAI_API_KEY` 与 `GROK_API_KEY`，因此认证始终来自
CLI 自己的 `~/.grok/auth.json`（`grok login`），绝不会回落到 API Key 计费。所有模式默认都会传 `--disable-web-search`
（网页搜索仍留在原生 Antigravity）。在 `readonly` 与 `review` 模式下，`grok` 还会加上
`--sandbox read-only --permission-mode plan --tools "read_file,grep,list_dir" --disable-web-search`
—— OS 级 Seatbelt/Landlock 只读文件系统约束 + 网络封锁 + 仅读/搜/列目录的工具白名单 —— 由于该模式下终端不可用，
桥接会把请求的 git diff 直接内联提供给评审（工作区评审包含未跟踪文件的内容）。

**`cursor-agent -p` 隔离（`cursor-oauth`）。** `coding-bridge` 直接以本地子进程调用官方 `cursor-agent`（`agent`）CLI，形如 `cursor-agent -p --output-format json --workspace <PATH> --trust [--model <SLUG>] [--resume <SESSION_ID>]`，并通过 `stdin` 传入 prompt（避免长提示词或大 diff 触碰操作系统 `argv` 长度上限）。桥接会从子进程环境中删除 `CURSOR_API_KEY` 与 `GROK_BUILD_API_KEY`，确保始终使用本地 Cursor 订阅登录态（`cursor-agent login`）；传入 `--trust` 可避免在 Swarm 新建的 `workspace: "share"` 隔离副本中触发 `Workspace Trust Required` 报错。在 `readonly` 与 `review` 模式下使用 `--trust --mode plan`（不传 `--force`）并内联提供请求的 git diff；`accept-edits` 使用 `--trust --force --sandbox enabled`；`edit` 使用 `--trust --force`。

**`devin -p` 隔离（`devin-oauth`）。** `coding-bridge` 直接以本地子进程调用官方 `devin` CLI，cwd 设为目标目录，形如 `devin -p --prompt-file <TMPFILE> --permission-mode <MODE> --export <TMPFILE> [--model <M>] [--resume <SESSION_ID>]`。prompt 写入权限为 `0600` 的临时文件（用后删除），因此长提示词或大 diff 不会触碰操作系统 `argv` 长度上限；stdout 即最终消息，`session_id`（如 `sable-beauty` 这类可读 ID）与 Token 用量来自导出的 ATIF JSON，`coding_agent_reply` 通过 `--resume` 续接会话。桥接会从子进程环境中删除 `DEVIN_API_KEY`、`DEVIN_ORG_ID`、`DEVIN_PERMISSION_MODE`、`WINDSURF_API_KEY` 与 `CODEIUM_API_KEY`，确保认证始终来自 CLI 自己的 `devin auth login` 凭据（`~/.local/share/devin/credentials.toml`），不会回退到 API / 组织 Token 计费。`edit` 映射为 `--permission-mode dangerous`（自动批准所有工具 —— 仅用于隔离的 `workspace: "share"` 副本），`accept-edits` 映射为 `accept-edits`，`readonly` 与 `review` 映射为 `normal` —— 在非交互的 `-p` 模式下，任何需要确认的工具调用（写文件、Shell、联网）都会被自动拒绝，读取则被允许；评审时桥接会内联提供请求的 git diff（工作区评审包含未跟踪文件的内容）。Devin 没有关闭联网搜索的开关，因此非 `readonly` 运行会附带明确的「不要使用 web search/fetch」指令，除非传入 `allow_web_search: true`（联网搜索仍交给 Antigravity 原生）。`devin -p` 会拒绝在未信任的目录中运行（例如 Swarm 新建的工作树）：请在该目录交互式运行一次 `devin` 完成信任，或显式设置 `DEVIN_OAUTH_RESPECT_WORKSPACE_TRUST=false` 选择跳过（传入 `--respect-workspace-trust false`；默认不设置，保留 CLI 的工作区信任保护）。`accept-edits` 会自动放行文件写入 / 编辑类工具调用，但非交互模式下仍会拒绝 Shell 命令，因此需要运行构建或测试的工蜂应在其隔离的 `workspace: "share"` 副本中使用 `edit`。

**权限模式与蜂群角色映射**

| `mode` | Claude CLI 参数（API 与 `claude-oauth`） | Grok CLI 参数（`grok-oauth`） | Cursor CLI 参数（`cursor-oauth`） | Devin CLI 参数（`devin-oauth`） | 适用角色 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `"edit"` | `--permission-mode bypassPermissions --allow-dangerously-skip-permissions` | `--always-approve` | `--trust --force` | `--permission-mode dangerous` | 在隔离 `workspace: "share"` 副本内工作的编码工蜂 |
| `"accept-edits"` | `--permission-mode acceptEdits --permission-prompts none` | `--permission-mode acceptEdits` | `--trust --force --sandbox enabled` | `--permission-mode accept-edits` | 以编辑为主 / 启用沙箱的工蜂 |
| `"readonly"` *(默认)* | `--permission-mode dontAsk --allowedTools Read Grep Glob "Bash(git status*)" "Bash(git diff*)" "Bash(git show*)" "Bash(git log*)" --disallowedTools Edit Write NotebookEdit` | `--sandbox read-only --permission-mode plan --tools "read_file,grep,list_dir" --disable-web-search` | `--trust --mode plan` | `--permission-mode normal` | 只读调查员与 `@verifier` |

**安全。** 不做 Token 抓取，也不用第三方 OAuth 反向代理：`codex-bridge` 直接调用官方本地 Codex
CLI，`claude-oauth` 直接使用官方 `claude login` 会话，`grok-oauth` 直接使用官方 `grok`（`grok-build`）CLI
及其内置的 `grok login` OAuth，`cursor-oauth` 直接使用官方 `cursor-agent`（`agent`）CLI 及其内置的
`cursor-agent login` OAuth，`devin-oauth` 直接使用官方 `devin` CLI 及其内置的 `devin auth login` OAuth。`grok-oauth` 会剥离 `XAI_API_KEY` / `GROK_API_KEY`，`cursor-oauth` 会剥离
`CURSOR_API_KEY` / `GROK_BUILD_API_KEY`，`devin-oauth` 会剥离 `DEVIN_API_KEY` / `DEVIN_ORG_ID` / `DEVIN_PERMISSION_MODE` / `WINDSURF_API_KEY` / `CODEIUM_API_KEY`。凭据只存在于 `~/.config/coding-bridge.env`（`0600`）、逐子进程环境变量，
以及官方 CLI 自己的认证存储（`~/.codex/`、`~/.claude/`、`~/.grok/`、Cursor CLI 认证存储、Devin CLI 认证存储）中。威胁模型与披露流程见
[SECURITY.md](SECURITY.md)。

</details>

<details>
<summary><strong>📱 飞书移动端控制（<code>lark-cli</code> 桥接与实时工蜂看板卡片）</strong></summary>

<br>

直接通过本地官方 `lark-cli` 在**手机飞书**里提交、迭代并实时监控 `all-in-1-swarm` 任务 —— 无需 Webhook、无需公网服务器、零 npm 依赖。

**一步交互式向导配置（无需手动编辑 `.env`）**

```bash
./setup_feishu.sh
# 或执行 ./install.sh 后在任意目录运行：
all-in-1-swarm-feishu setup
```

向导会自动完成全部引导与写入：

1. 检查本地飞书机器人状态（`lark-cli whoami` / `lark-cli auth status`），若尚未创建则自动引导扫码建机器人（`lark-cli config init --new`），并自动获取机器人 `open_id`。
2. 若当前未登录个人用户身份（如 `whoami` 显示 `bot`），自动拉起扫码登录（`lark-cli auth login --domain contact,im`）。
3. 自动执行 `lark-cli contact +get-user --as user` 获取你的 `open_id` 填入白名单。
4. 交互式提问确认默认工作目录（`FEISHU_DEFAULT_CWD`）、允许远程切换的工作区根目录、是否开启群聊与工蜂卡片推送粒度，以 `0600` 权限安全写入 `~/.config/feishu-bridge.env`，自动执行 `all-in-1-swarm-feishu doctor` 体检并可直接启动监听。

```bash
all-in-1-swarm-feishu doctor   # 随时复查配置与 lark-cli 就绪状态
all-in-1-swarm-feishu start    # 实时监听飞书消息并推送 Swarm 卡片
```

**移动端指令** *（兼容全角 `／` 与中文别名）*

| 指令 | 中文别名 | 说明 |
| :--- | :--- | :--- |
| `/new [--cwd <path>] [任务]` | `/新任务` | 开启新的 `/all-in-1-swarm` 会话（单独发 `/new` 进入 10 分钟待命态，下一条消息自动启动） |
| `/all-in-1-swarm-evolve <目标>` 或 `/all-in-1-swarm-optimize <目标>` | — | 发起带评分的搜索（批量访谈 → 实时分轮评分卡片 → 最佳方案确认）；`status`/`resume`/`stop`/`apply` 自动追踪活跃运行，`--run ID` 可选。 |
| `/resume [序号 \| ID前缀]` | `/继续` | 发送编号会话选择卡片（按 `.db` 修改时间倒序 + Swarm 元数据），或切换到指定会话 |
| `/sessions` | `/会话` | 查看最近可恢复会话列表 |
| `/status` | `/状态` | 查看当前会话、排队状态与工蜂花名册 |
| `/board [N]` | `/看板` | 查看最近 `N` 条 `board.jsonl` 工蜂看板消息 |
| `/stop` | `/停止` | 终止当前回合进程组并清空队列（会话仍可继续恢复） |
| `/cancel` | `/取消` | 仅取消排队中的下一条消息，不中断当前运行 |
| `/cwd [path]` | `/目录` | 查看或切换工作目录（仅在配置 `FEISHU_ALLOWED_WORKSPACES` 后允许） |
| *直接发纯文本* | — | 在当前选中会话中持续补充 / 优化需求（忙碌时默认排队 1 条） |

**实时工蜂卡片体验**

请在私聊中发起 Evolve 或 Optimize 访谈。以下完整内容仅在私聊展示。群聊仅展示进度与分数，隐藏工作区、任务、工蜂消息、审批内容、完整回复和超长补发。只有明确请求应用预览时才会列出待修改的路径。

- **实时总览看板卡片**：原地 Patch 刷新（节流合并 + 哈希去重 + 24 KB UTF-8 体积保护），展示目标、状态色、耗时、工蜂花名册与最新看板摘要。
- **分工蜂看板消息卡片**：按模型/角色分色（`codex`、`claude`、`grok`、`glm`、`minimax`、`verifier` 等），以话题回复归档在任务消息下（默认 `FEISHU_STREAM_BRIEFS=compact` 推送 `[done]`、审批、`@verifier`、阻塞、报错与提问，减少刷屏）。
- **完成 / 报错汇总卡片**：展示协调者结论、耗时、Token 用量与会话短 ID；正文超卡片上限时自动补发一条 Markdown 消息。
- **无头审批提醒**：`agy --print` 采用基于策略的无头审批，无法在回合中途从 Antigravity UI 交互式放行；若触发权限拒绝或交互提问（`ask_permission` / `ask_question`），桥接会推送橙色 `ACTION NEEDED` 提醒卡片，方便你调整审批策略、在 Antigravity 中继续或发送 `/stop`。

</details>

<details>
<summary><strong>手动克隆安装、验证与故障排查</strong></summary>

<br>

**前置条件**

1. **Google Antigravity**（应用或支持 `/swarm` 的 `agy` CLI）
2. **Node.js `>= 20`** —— `node --version`
3. **OpenAI Codex CLI** —— `npm install -g @openai/codex && codex --version`
4. **Claude Code CLI** —— `npm install -g @anthropic-ai/claude-code && claude --version`
5. **xAI Grok CLI**（*可选 —— 用于 `grok-oauth`*）—— `curl -fsSL https://x.ai/cli/install.sh | bash`（安装到 `~/.grok/bin/grok` 并软链接 `~/.local/bin/grok`）或 `npm install -g @xai-official/grok`，然后执行 `grok login`（浏览器 OAuth）或 `grok login --device-auth`（无头 / 设备码）。用 `grok models` 确认 —— 在未设置任何 `XAI_API_KEY` 的情况下它必须能列出模型。
6. **Cursor Agent CLI**（*可选 —— 用于 `cursor-oauth`*）—— `curl https://cursor.com/install -fsS | bash`（将 `cursor-agent` / `agent` 安装到 `~/.local/bin`），然后执行 `cursor-agent login`。用 `cursor-agent status` 与 `cursor-agent models` 确认登录态和可用模型列表。
7. **Devin CLI**（*可选 —— 用于 `devin-oauth`*）—— 安装 Cognition 官方 Devin CLI，使 `devin` 位于 `PATH` 中（如 `~/.local/bin/devin`），然后执行 `devin auth login`（或交互式启动一次 `devin`）。用 `devin auth status`（须显示 `Logged in`）与 `devin models` 确认登录态和可用模型。

> 两个桥接彼此独立。只有 Codex CLI 也能让 `codex-bridge` 独立工作；只有 Claude Code CLI 加
> Anthropic 兼容 Key —— 以及已登录 OAuth 的官方 `grok`、`cursor-agent` 或 `devin` CLI —— 也能让 `coding-bridge` 独立工作。后端未配置时 `/all-in-1-swarm` 会优雅降级。

**克隆并安装**

```bash
git clone https://github.com/MaxInGaussian/all-in-1-swarm.git
cd all-in-1-swarm
./install.sh
```

`install.sh` 会把两个插件复制到 `~/.gemini/config/plugins/`，把 `node` / `codex` / `claude` 的
绝对路径（检测到 `grok` / `cursor-agent` / `devin` CLI 时一并写入 `GROK_BIN` / `CURSOR_BIN` / `DEVIN_BIN`）写入已安装的 `mcp_config.json`，生成 `~/.local/bin` CLI 垫片，把
演化引擎安装到 `~/.gemini/config/evolve-engine/`，三个蜂群技能软链接到 `~/.gemini/config/skills/`，以 `0600` 初始化
`~/.config/coding-bridge.env`（不覆盖已有 Key），并在存在 `agy` 时执行
`agy plugin validate --strict` 校验。

升级先在临时目录验证再替换运行时和命令入口。旧版本保存在带 `.previous-` 后缀的路径中。请保留迁移前的工作目录供已发出的任务使用。运行 `all-in-1-swarm refresh-binaries` 同步更新 MCP 配置和命令入口，再用 `all-in-1-swarm doctor` 检查。

引擎的 `status --brief` 与 `status --compact` 等价。`byProvider` 和 `byBillingPool` 按合约币种统计开销。`billingPool` 仅用于归集费用，默认使用服务商名称。引擎执行全局预算和单次派发上限，不单独限制各池。

**手动复制 / 软链接**

```bash
mkdir -p ~/.gemini/config/plugins ~/.gemini/config/skills ~/.gemini/config/evolve-engine ~/.config ~/.local/bin
cp -R plugins/codex-bridge   ~/.gemini/config/plugins/codex-bridge
cp -R plugins/coding-bridge  ~/.gemini/config/plugins/coding-bridge
cp -R evolve-engine/. ~/.gemini/config/evolve-engine/
chmod +x ~/.gemini/config/plugins/codex-bridge/scripts/codex-mcp-server.mjs
chmod +x ~/.gemini/config/plugins/coding-bridge/scripts/coding-mcp-server.mjs
chmod +x ~/.gemini/config/evolve-engine/bin/all-in-1-swarm-evolve.mjs
ln -sfn ~/.gemini/config/evolve-engine/bin/all-in-1-swarm-evolve.mjs ~/.local/bin/all-in-1-swarm-evolve
ln -sfn "$(pwd)/skills/all-in-1-swarm" ~/.gemini/config/skills/all-in-1-swarm
ln -sfn "$(pwd)/skills/all-in-1-swarm-evolve" ~/.gemini/config/skills/all-in-1-swarm-evolve
ln -sfn "$(pwd)/skills/all-in-1-swarm-optimize" ~/.gemini/config/skills/all-in-1-swarm-optimize
if [ ! -e ~/.config/coding-bridge.env ] && [ ! -L ~/.config/coding-bridge.env ]
then
  (umask 077; set -C; cat coding-bridge.env.example > ~/.config/coding-bridge.env)
fi
```

*在 macOS GUI 应用中，若 `/opt/homebrew/bin` 不在默认 launchd `PATH` 上，请把已安装
`mcp_config.json` 中的 `"command": "node"` 替换为 `which node` 的结果。*

**验证**

```bash
# 严格插件校验
agy plugin validate --strict ~/.gemini/config/plugins/codex-bridge
agy plugin validate --strict ~/.gemini/config/plugins/coding-bridge

# 直连 stdio JSON-RPC 冒烟测试
printf '%s\n%s\n%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"test","version":"1"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"coding_bridge_status","arguments":{"verify_new":true}}}' \
  | node ~/.gemini/config/plugins/coding-bridge/scripts/coding-mcp-server.mjs
```

随后在新的 Antigravity 对话中运行：

```text
调用 codex_status 与 coding_bridge_status(verify_new=true)，汇总所有就绪模型、默认 effort 与工蜂名称。
```

**故障排查**

- **保护密钥** —— 切勿提交 `~/.config/coding-bridge.env`，保持 `0600` 权限。
- **速率限制** —— 每个外部 Provider 并发工蜂数建议控制在 2–4。
- **工具 schema 未更新** —— 重启 MCP 服务器（**Customizations → Installed → MCP Servers → Restart**）或重新开关插件以刷新 `tools/list`。
- **探测返回 200 却失败** —— 多半填成了 OpenAI 兼容地址（`.../v1`）。请换成该厂商的 Anthropic Messages 端点（`.../anthropic`），再执行 `coding_bridge_status(verify_new: true)`。
- **国内 / 国际 Provider 报 `401`** —— 区域 Key 与端点必须匹配。
- **`grok-oauth` 不在 `ready_providers` 里** —— 在未设置 `XAI_API_KEY` 的情况下执行 `grok models`。若输出 `You are not authenticated.`，执行 `grok login`（或 `grok login --device-auth`）。若 CLI 装在非标准位置，请在桥接服务器环境中设置 `GROK_BIN=/abs/path/to/grok`，或重新执行 `./install.sh` 以固定检测到的路径。`GROK_OAUTH_ENABLED=false` 可彻底关闭该 Provider。
- **`cursor-oauth` 不在 `ready_providers` 里** —— 在未设置 `CURSOR_API_KEY` 的情况下执行 `cursor-agent status`（或 `agent status`）。若未登录，执行 `cursor-agent login`。若 CLI 装在非标准位置，请在桥接服务器环境中设置 `CURSOR_BIN=/abs/path/to/cursor-agent`，或重新执行 `./install.sh`。`CURSOR_OAUTH_ENABLED=false` 可彻底关闭该 Provider。
- **`devin-oauth` 不在 `ready_providers` 里** —— 在未设置 `DEVIN_API_KEY` 的情况下执行 `devin auth status`。若未登录，执行 `devin auth login`。若 CLI 装在非标准位置，请在桥接服务器环境中设置 `DEVIN_BIN=/abs/path/to/devin`，或重新执行 `./install.sh`。`DEVIN_OAUTH_ENABLED=false` 可彻底关闭该 Provider。
- **`devin-oauth` 报「untrusted workspace」** —— `devin -p` 会拒绝在未信任的目录中运行（例如 Swarm 新建的工作树）。请在该目录交互式运行一次 `devin` 完成信任，或在 `~/.config/coding-bridge.env` 中显式设置 `DEVIN_OAUTH_RESPECT_WORKSPACE_TRUST=false`。
- **Grok 计费疑问** —— `grok-oauth` 走的是订阅路径（`~/.grok/auth.json`）；桥接会从其子进程中剥离 `XAI_API_KEY` / `GROK_API_KEY`。如果你想要按量付费的 API 计费，请改用独立的 `xai` Provider。
- **macOS GUI 报 `ENOENT`（`node` / `codex` / `claude` / `grok` / `cursor-agent` / `devin`）** —— 在正常 Shell 中重新执行 `./install.sh`，以便写入绝对路径。
- **图片任务派错工蜂** —— 直接说明：`让 codex 生成主视觉图`。

**卸载（macOS / Linux）**

```bash
rm -rf ~/.gemini/config/plugins/codex-bridge ~/.gemini/config/plugins/coding-bridge ~/.gemini/config/feishu-bridge
rm -rf ~/.gemini/config/evolve-engine
rm -f  ~/.gemini/config/skills/{all-in-1-swarm,all-in-1-swarm-evolve,all-in-1-swarm-optimize}
rm -f  ~/.local/bin/{codex-bridge,coding-bridge,all-in-1-swarm-feishu,all-in-1-swarm-evolve,all-in-1-swarm}
# 可选：rm -f ~/.config/coding-bridge.env ~/.config/feishu-bridge.env
# 可选：rm -rf ~/.gemini/antigravity/plugin_data/coding-bridge ~/.local/share/all-in-1-swarm/state/feishu
# 可选清理演化运行记录和工蜂工作区。
# rm -rf ~/.local/share/all-in-1-swarm/state/evolve ~/.local/share/all-in-1-swarm/state/evolve.workspaces
```

**卸载（Windows PowerShell）**

```powershell
Remove-Item -Recurse -Force "$env:USERPROFILE\.gemini\config\plugins\codex-bridge", "$env:USERPROFILE\.gemini\config\plugins\coding-bridge", "$env:USERPROFILE\.gemini\config\feishu-bridge", "$env:USERPROFILE\.gemini\config\evolve-engine" -ErrorAction SilentlyContinue
foreach ($s in @('all-in-1-swarm', 'all-in-1-swarm-evolve', 'all-in-1-swarm-optimize')) {
  $p = "$env:USERPROFILE\.gemini\config\skills\$s"
  if (Test-Path $p) { [System.IO.Directory]::Delete($p) }
}
Remove-Item -Force "$env:USERPROFILE\.local\bin\codex-bridge.cmd", "$env:USERPROFILE\.local\bin\coding-bridge.cmd", "$env:USERPROFILE\.local\bin\all-in-1-swarm-feishu.cmd", "$env:USERPROFILE\.local\bin\all-in-1-swarm-evolve.cmd", "$env:USERPROFILE\.local\bin\all-in-1-swarm.cmd" -ErrorAction SilentlyContinue
```

</details>

<details>
<summary><strong>仓库结构与开发者指南</strong></summary>

<br>

```text
all-in-1-swarm/
├── README.md                                        # 英文文档
├── README.zh-CN.md                                  # 简体中文文档
├── SECURITY.md                                      # 威胁模型与披露策略
├── CONTRIBUTING.md                                  # 贡献与校验指南
├── LICENSE                                          # MIT
├── install.sh                                       # macOS / Linux 通用安装脚本
├── install.ps1                                      # Windows PowerShell 原生安装脚本
├── coding-bridge.env.example                        # 内置 + 自定义 <PREFIX>_* 模板
├── feishu-bridge.env.example                        # 飞书移动端桥接配置模板
├── feishu-bridge/                                   # 零依赖飞书（lark-cli）移动端 IM 桥接
│   ├── bin/all-in-1-swarm-feishu.mjs                # CLI 入口（start / status / doctor）
│   ├── lib/                                         # 配置、指令、状态、agy、看板监听、卡片、lark 与编排
│   └── test/                                        # node --test 单元与端到端测试套件
├── evolve-engine/                                   # 带评分的搜索、重放验证与发布
│   ├── bin/all-in-1-swarm-evolve.mjs                # 演化与优化 CLI
│   ├── lib/                                         # 引擎实现
│   └── test/                                        # 引擎测试
├── assets/
│   ├── demo-swarm.svg                               # 分屏动态演示
│   ├── banner.png                                   # Q 版蜂群横幅
│   └── social-preview.png                           # Open Graph 分享卡片
├── .github/
│   ├── workflows/validate.yml                       # CI：插件与配置校验
│   ├── ISSUE_TEMPLATE/                              # Bug / 功能 / Provider 模板
│   └── PULL_REQUEST_TEMPLATE.md
├── skills/
│   ├── all-in-1-swarm/
│   │   ├── SKILL.md                                 # 开箱即用的 /all-in-1-swarm 协调技能
│   │   └── references/routing-and-briefs.md         # 可直接复制的工蜂任务书与路由启发式
│   ├── all-in-1-swarm-evolve/                        # 带评分的演化协调技能与参考资料
│   └── all-in-1-swarm-optimize/                      # 针对性优化技能
└── plugins/
    ├── codex-bridge/                                # OpenAI Codex OAuth MCP + CLI 插件
    │   ├── plugin.json
    │   ├── mcp_config.json
    │   ├── assets/logo.svg
    │   ├── scripts/codex-mcp-server.mjs             # 零依赖 stdio MCP + CLI 服务器
    │   └── skills/codex-swarm/SKILL.md
    └── coding-bridge/                               # Anthropic 兼容多模型 MCP + CLI 插件
        ├── plugin.json
        ├── mcp_config.json
        ├── assets/logo.svg
        ├── scripts/coding-mcp-server.mjs            # 零依赖 stdio MCP + CLI 服务器
        └── skills/coding-swarm/SKILL.md
```

**插件布局要点。** `mcp_config.json` 注册一个 stdio MCP 服务器，命名空间为
`<plugin-name>_<server-key>`。可用变量：`${PLUGIN_ROOT}`（插件绝对路径）与 `${PLUGIN_DATA}`
（`~/.gemini/antigravity/plugin_data/<plugin-name>`，适合存放 `probe-cache.json`）。
两个桥接插件的 MCP worker 默认可运行 6 小时，设置 `timeout_seconds: 86400` 可延长至 24 小时。宿主的 `timeoutSeconds` 为 `90000`（25 小时），为预检、执行与清理留出时间。CLI worker 默认不限时（`timeout_seconds: 0`）。Claude Code 的单次 API 请求默认至少可等待 24 小时，可在 `coding-bridge.env` 中通过 `API_TIMEOUT_MS` 覆盖。

**零依赖 stdio MCP 范式。** 在 `stdin`/`stdout` 上使用按行分隔的 JSON-RPC 2.0；所有诊断信息写到
`stderr`。实现 `initialize`（回显客户端 `protocolVersion`）、`ping`、`tools/list`、`tools/call`；
绝不回复通知（不带 `id` 的消息）。跟踪在途异步调用，仅当空闲时才在 `rl.on("close")` 时退出。每个
子进程都要做 `SIGTERM` → 30 秒宽限 → `SIGKILL` 的守护。

**编写你自己的桥接。** 参照 `plugins/coding-bridge/`：一个清单文件、一个 `mcp_config.json`、一个
在明暗主题下都清晰的 128×128 `logo.svg`、一个可执行（`0755`）单文件 ESM 服务器，以及一份渐进式
披露的 `SKILL.md`。随后用 `agy plugin validate --strict` 与上面的 stdio 冒烟测试验证。

</details>

## 贡献

欢迎贡献！请阅读 [CONTRIBUTING.md](CONTRIBUTING.md) 了解贡献准则、本地校验步骤与插件蓝图。

## 安全

请私下报告安全问题，并查阅 [SECURITY.md](SECURITY.md) 中的威胁模型。除你显式配置的 Provider
端点外，凭据不会离开你的机器。

## 社区友链与致谢

- [LINUX DO](https://linux.do/) —— 感谢 LINUX DO 社区的开源分享精神与技术交流氛围。

## 许可证

[MIT](LICENSE) © MaxInGaussian
