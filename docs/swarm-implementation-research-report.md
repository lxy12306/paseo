# 蜂群模式（Swarm）实现调研与落地方案报告

> 调研主题：`request.json` → `{"approved":true,"values":{"topic":"蜂群模式的实现"}}`
> 报告日期：2026-12-20（UTC）；所有网页、Issue、star、release 均为 2026-12-20 快照。
> 本地基线：Paseo 仓库 `HEAD=29bcf526ca5d665a63e25726c97b2766c439c270`（2026-12-20）；`plugins/agent-orchestration/server/swarm.ts` 最后修改 `756a5de`（2026-11-29）；`runner.ts` 最后修改 `82a479bd`（2026-12-19）。
> 只读调研，未修改项目文件或 Git 状态。未核实内容均在文中标注“未实测 / 未评 / 待核实”。

---

## 1. 调研主题、范围与检索方法

### 1.1 主题与结论口径

本报告讨论的“蜂群模式”锁定为：

> **多个编码 Agent 在共享目标下并行工作，由中心协调者（lead/coordinator/architect）或脚本决定分工、汇总与验证的协作编排。**

范围包含：主从式 Agent 团队、脚本化并行 workflow、按条目 fan-out 的 wide research；handoff 作为“控制权交接/专家路由”的对照路线。
范围不包含：Docker SwarmKit（仅作控制平面脚注，不是编码 Agent 竞品）；Paseo `/swarm` 是主要落点案例，不是“蜂群模式”的定义本身。

**核心判断**：编码场景中真正落地的是主从团队与脚本 workflow；无中心 handoff 适合同一时刻单活跃 Agent 的顺序交接/专家路由，不是并行写代码的默认底座。竞争焦点已从“能并行跑多个 Agent”转向“可恢复、可预算、可验证、可介入的低监督交付”。

### 1.2 调研问题

1. 市面产品如何实现编码 Agent 的并行/团队/工作流？入口、隔离、验证、治理、边界分别是什么？
2. 社区失败模式与维护成本集中在哪里？哪些是已证实事实、哪些只是自述或推测？
3. 对 Paseo（现有 `/swarm` / `LiveSwarm` 与 `/run-workflow`）应优先补什么、按什么顺序落地、如何兼容与验证？

### 1.3 检索与证据方法

- **公开资料**：官方文档、官方博客、GitHub 仓库 README/源码、Issue/PR、Release/CHANGELOG、Hacker News、公开评测文章。
- **GitHub API**：仓库元数据、Issue/PR 状态、事件/评论、issues-only 与 `open_issues_count` 区分；快照时间 2026-12-20。
- **本地只读核查**：Paseo `plugins/agent-orchestration` 源码、`OVERVIEW.md`、`packages/client` 与 `packages/protocol` 的 usage/能力字段；命令与行号见第 6 节与附录。
- **三方独立调研 + 两轮交锋**：`research_a.md`（产品/采用）、`research_b.md`（技术架构）、`research_c.md`（社区痛点/维护成本）；`relay.md` 第 1–2 轮与 `consensus.json`（round 2, done=true）。
- **证据分级**：官方文档/源码/Issue 原文/可复现查询为强；官方建议与单例复盘为中；厂商/个人自述、估算、未实机验证为弱或未评。

### 1.4 限制

- 无同任务编码基准（单 Agent vs N worker 的 token/耗时/质量对照）；Anthropic 15× token、90.2% 研究评测提升、90% 时间缩短均来自研究型任务，不能直接外推到编码任务。
- Paseo 的“swarm 仅内存、无恢复路径”“verifier 看不到 worker 分支未提交改动”等为**代码路径推断**，未实机跑插件重载/daemon 重启集成测试。
- 真实留存、日运行量、付费转化、失败率未获取；npm 周下载与 GitHub stars 只是分发/热度代理。
- 闭源产品（Cursor、Devin、Copilot、GitHub Agent HQ）社区失败反馈未系统检索；Kimi Agent Swarm 未核实；均标“未评”。
- 目标平台分布为假设（macOS/Linux 60–70%、Windows/WSL 20–30%），无公开数据。

---

## 2. 市面现有功能对比表

> 日期列中“访问 2026-12-20”表示该时点读取官方文档/仓库；“快照 2026-12-20”表示 GitHub 数据为该日快照。星数只作热度参考，不代表采用或留存。

### 2.1 原生厂商 / 平台控制面

| 产品/项目                                         | 功能与形态                                                                                                                                                           | 实现方式                                                                                                                                                                                                                                              | 证据链接                                                                                                                                                                    | 日期/快照                                |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| **Claude Code Agent Teams**                       | lead + teammates；共享 task list + JSON mailbox；in-process 或 tmux/iTerm2 分屏；`claude agents` Agent View；hooks（TeammateIdle/TaskCreated/TaskCompleted）         | 独立 Claude Code 实例；`~/.claude/teams/{team}/inboxes/*.json` 邮箱；`~/.claude/tasks/{team}/` 任务；实验开关 `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1`；**队友不做 worktree 隔离**；不能按队友设权限模式；无嵌套团队；退出/恢复后 in-process 队友停止 | https://code.claude.com/docs/en/agent-teams                                                                                                                                 | 访问 2026-12-20；CHANGELOG 顶部 2.1.353  |
| **Claude Code Agent View / Dynamic Workflows**    | `claude agents` 一屏看 Needs input/Working/Completed，peek/reply/attach；`/workflows` 脚本化编排几十到几百 Agent，可恢复/交叉验证                                    | Agent View：每会话独立后台会话，编辑前移入 worktree；Workflows：JS 脚本由运行时执行，中间结果在脚本变量                                                                                                                                               | https://code.claude.com/docs/en/agent-view ; https://code.claude.com/docs/en/workflows ; https://code.claude.com/docs/en/agents                                             | 访问 2026-12-20                          |
| **Codex Subagents / Worktrees / Persistent mode** | 默认启用 subagent；`/subagents` 查看/切换；自定义 agent 文件、并发上限、模型/推理强度；worktree per chat 与 Local↔Worktree Handoff；Persistent mode 长时运行         | 父子线程；worktree 每聊天独立；并发/模型配置；Persistent mode 更耗 token、默认关闭                                                                                                                                                                    | https://learn.chatgpt.com/docs/agent-configuration/subagents ; https://learn.chatgpt.com/docs/environments/git-worktrees ; https://learn.chatgpt.com/docs/long-running-work | 访问 2026-12-20                          |
| **Cursor 2.0**                                    | 以 Agent 为中心的多 Agent 界面；git worktree 或远程机器并行；多模型尝试同一问题选最佳；改进 diff review 与浏览器测试                                                 | 官方博客描述多 Agent 并行与 review/test 为新瓶颈                                                                                                                                                                                                      | https://cursor.com/blog/2-0                                                                                                                                                 | 博客 2025-10-29；2026 当前能力未核实     |
| **GitHub Agent HQ**                               | mission control：单一指挥中心分配/引导/跟踪多个 Agent；接入 Anthropic/OpenAI/Google/Cognition/xAI 等；Git/PR/Issue 为原语                                            | 平台级控制面 + 企业治理/指标                                                                                                                                                                                                                          | https://github.blog/news-insights/company-news/welcome-home-agents/                                                                                                         | 博客 2025-10-28；当前可用范围/定价未核实 |
| **Devin Desktop 2.0 / CLI**                       | Agent Command Center 管理本地+云端会话；CLI 支持 foreground/background subagents、独立 conversation chain、profile 决定模型；background 未批准 tool 自动拒绝；可嵌套 | 本地 Agent + 云端 VM；ACP 运行第三方 Agent；通知/复制会话探索                                                                                                                                                                                         | https://docs.devin.ai/desktop/agent-command-center ; https://docs.devin.ai/cli/subagents                                                                                    | 访问 2026-12-20                          |
| **Manus Wide Research**                           | 主 Agent 拆条目，每条目独立上下文并行，结果汇总为表格/报告；适合 10+ 同质条目；不适合顺序依赖/实时交互/单次深度分析                                                  | 批量 fan-out；无 peer 讨论/独立 verifier 角色                                                                                                                                                                                                         | https://manus.im/docs/zh-cn/features/wide-research                                                                                                                          | 访问 2026-12-20                          |

### 2.2 第三方工作台 / 控制中心 / 插件

| 产品/项目                                | 功能与形态                                                                                                                                                                                                                                                               | 实现方式                                                                                                                                                                                                                                                                                                                                                  | 证据链接                                                                          | 日期/快照                                                                                                 |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| **OpenHands Agent Canvas**               | 自托管开发控制中心；运行 OpenHands、Claude Code、Codex、Gemini、Pi、OpenCode 或 ACP Agent；本地/远程/云后端；自动化                                                                                                                                                      | 多后端控制面；报告/自动化/issue 拆解                                                                                                                                                                                                                                                                                                                      | https://github.com/OpenHands/OpenHands                                            | 访问 2026-12-20；95,900 stars                                                                             |
| **Multica**                              | Agent 作为团队成员进共享看板；分配/领取 issue、评论、diff 审阅；runtime、成功率、定时/webhook、自托管                                                                                                                                                                    | 连接多 CLI Agent；Agent 自己领取 issue；团队 Agent pool                                                                                                                                                                                                                                                                                                   | https://github.com/multica-ai/multica                                             | 访问 2026-12-20；60,992 stars                                                                             |
| **OpenRig**                              | YAML 定义团队；`rig up` + Studio（Home/Needs you/Work/Agent）；Claude Code + Codex 同队；持久团队/上下文                                                                                                                                                                 | YAML 角色/团队；lead 协调 specialists；Needs you 收件箱                                                                                                                                                                                                                                                                                                   | https://github.com/mvschwarz/openrig                                              | 访问 2026-12-20；9,133 stars                                                                              |
| **Gas Town / Gas City**                  | Mayor/Rigs/Polecats；多 repo Rigs；git-backed hooks + Beads ledger；mailboxes/identities/handoffs；持久工作状态；Gas City 支持 Claude/Codex/Gemini、tmux/subprocess/ACP/Kubernetes                                                                                       | 持久化工作区与成员；Gas Town README 推荐迁移 Gas City                                                                                                                                                                                                                                                                                                     | https://github.com/gastownhall/gastown ; https://github.com/gastownhall/gascity   | 访问 2026-12-20；Gas Town 19,156 stars（403 issues + 152 PRs）；Gas City 1,681 stars；维护/迁移关系待核实 |
| **Vibe Kanban**                          | kanban + 每 workspace 一 branch/terminal/dev server；diff inline comment、浏览器 preview、10+ coding agent、PR/merge                                                                                                                                                     | 本地 kanban + worktree 管理器；2026-04-10 关停公司，项目转社区维护                                                                                                                                                                                                                                                                                        | https://github.com/BloopAI/vibe-kanban ; https://www.vibekanban.com/blog/shutdown | 关停公告 2026-04-10；29,054 stars；说明独立看板商业化难（单例）                                           |
| **Claude Squad**                         | 终端 TUI 多 Agent 管理器；每任务独立 git workspace；review changes、checkout/push、auto-accept                                                                                                                                                                           | tmux + git worktree；无团队消息/verifier/workflow 语义                                                                                                                                                                                                                                                                                                    | https://github.com/smtg-ai/claude-squad                                           | 访问 2026-12-20；9,001 stars                                                                              |
| **OpenAI Symphony**                      | 监控 Linear 看板派生 Agent；每任务 isolated implementation run；proof of work：CI 状态、PR review、复杂度分析、walkthrough 视频；人工接受后 land PR                                                                                                                      | 参考实现 + 规范；low-key engineering preview                                                                                                                                                                                                                                                                                                              | https://github.com/openai/symphony                                                | 访问 2026-12-20；28,539 stars                                                                             |
| **OpenCode Swarm**                       | OpenCode 插件；`/swarm status`、`/swarm evidence`；architect 规划 → 专门 Agent 执行；写代码与 review 分离；测试/审查通过才算完成；状态在 `.swarm/`                                                                                                                       | hub-and-spoke；证据可查；非 architect 激活时 gates 可被绕过                                                                                                                                                                                                                                                                                               | https://github.com/ZaxbyHub/opencode-swarm                                        | 访问 2026-12-20；568 stars                                                                                |
| **claude-swarm**                         | Python CLI + TUI；任务依赖图；并行执行；文件冲突检测；`--budget`；Opus Quality Gate；成本统计；会话回放                                                                                                                                                                  | Claude Agent SDK；偏 Claude 单 provider；项目很新（2026-02 创建，3 次提交同日）                                                                                                                                                                                                                                                                           | https://github.com/affaan-m/claude-swarm                                          | 访问 2026-12-20；536 stars；pushed_at 2026-02-11（停更/原型风险待核实）                                   |
| **oh-my-claudecode**                     | Claude Code 插件 + `omc` CLI；`/team` 用 Claude 原生 team；`omc team N:codex/...` 启 tmux 多 CLI worker；staged pipeline plan→prd→exec→verify→fix                                                                                                                        | 多 CLI/tmux；活跃修复 worker 启动确认、Git drain 截止、重启未合并提交对账、Windows supervisor、多路复用后端                                                                                                                                                                                                                                               | https://github.com/Yeachan-Heo/oh-my-claudecode                                   | 访问 2026-12-20；41,403 stars；13 open issues + 75 open PRs（含 PR 88）                                   |
| **Ruflo（原 claude-flow）**              | MCP server + hooks + daemon；98 agents、60+ commands、30 skills；hierarchical/mesh/adaptive 拓扑、queen-led；Raft/Byzantine/Gossip 共识源码；HNSW AgentDB；Federation（mTLS/ed25519）                                                                                    | 真实共识源码与测试，但默认单进程 `LocalTransport`，多机需 `FederationTransport`；HNSW benchmark 脚本存在未独立运行；SQLite schema 迁移/冷启动问题；PR #1828 30-bug overhaul 仍 open                                                                                                                                                                       | https://github.com/ruvnet/ruflo ; https://github.com/ruvnet/ruflo/pull/1828       | 访问 2026-12-20；84,774 stars；344 open issues + 325 open PRs                                             |
| **Paseo Orchestration 插件（本地基线）** | `/swarm`、`/run-workflow` 从已有对话启动；Command Center Orchestration；CLI `paseo swarm` / `run-workflow`；移动端；coordinator + worker/verifier/monitor；`@name/@group/@all`；共享 board/mention graph；混合 provider/model；worktree；每组最多 4 worker 配 1 verifier | `LiveSwarm` 在插件进程内存：`seats` Map + `revision`；board 在 `ctx.run.posts`；launch/finish/publish 未见 `store.save`；无 swarm 恢复分支；有创建幂等键（`runner.ts:1951/1989`）与进程内重名拒绝（`swarm.ts:45-49`）；无 token/turn/cost 预算，有 `maxParallel=6`/`maxTasks=18`/turn timeout；`swarmMember` 仅 workspace placement，无 cwd/repo/权限字段 | 本地代码；`plugins/agent-orchestration/OVERVIEW.md`                               | HEAD 29bcf526（2026-12-20）；swarm.ts 756a5de（2026-11-29）；28,456 stars                                 |

### 2.3 框架 / 编排库 / 脚注

| 产品/项目                               | 功能与形态                                                                                                                                                           | 实现方式                                                                                                                                                                         | 证据链接                                                                                                                                   | 日期/快照                                                                                             |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| **OpenAI Swarm → Agents SDK**           | Swarm：轻量 Agent + handoff，无状态、调用方保存 messages；Agents SDK：Runner 循环、handoff tool、sessions/RunState、guardrails、tracing、MCP                         | Swarm 已被 Agents SDK 取代；Agents SDK handoff 默认传完整历史，`nest_handoff_history` 为 opt-in beta；存在 MCP credential 不随 handoff 变化（#6215）、历史一致性修复（PR #5954） | https://github.com/openai/swarm ; https://github.com/openai/openai-agents-python ; https://openai.github.io/openai-agents-python/handoffs/ | Swarm README 访问 2026-12-20；Agents SDK releases v0.28.0（2026-12-18）、v1.0.0-alpha.7（2026-12-14） |
| **LangGraph Swarm**                     | `SwarmState` 增加 `active_agent`；`create_handoff_tool` 返回 `Command(goto=..., graph=PARENT, update=...)`；默认传完整历史；依赖 LangGraph checkpointer/store 做恢复 | 图路由 + 条件边；handoff 与普通工具并行调用存在丢结果/死循环问题（#82 open）；#85/#23 为版本/schema 兼容问题                                                                     | https://github.com/langchain-ai/langgraph-swarm-py ; https://github.com/langchain-ai/langgraph-swarm-py/issues/82                          | release 0.1.0（2025-12-04）；访问 2026-12-20                                                          |
| **AutoGen → Microsoft Agent Framework** | AutoGen 已归档、不再维护；MAF 提供 sequential/concurrent/handoff/group workflows、checkpointing、HITL、time-travel、OpenTelemetry、A2A/MCP                           | 新项目建议迁 MAF；迁移成本视定制深度（未实测估算）                                                                                                                               | https://github.com/microsoft/autogen ; https://github.com/microsoft/agent-framework                                                        | AutoGen archived，最后 push 2026-11-12；访问 2026-12-20                                               |
| **CrewAI**                              | Crews（role-based 自主协作）+ Flows（事件驱动、精确控制，可内嵌 Crews）；商业 AMP 控制平面提供 tracing/governance                                                    | 角色协作 + 流程控制；开源/商业边界需核实                                                                                                                                         | https://github.com/crewAIInc/crewAI                                                                                                        | 访问 2026-12-20；约 62k stars                                                                         |
| **Docker SwarmKit（脚注）**             | manager/worker；Raft 强一致状态；Service 声明期望状态、Task 调度；mTLS、证书轮换                                                                                     | 容器调度控制面；对单机编码 Agent 属过度设计，仅借“期望状态 + reconciler + 租约”思想                                                                                              | https://github.com/moby/swarmkit                                                                                                           | 访问 2026-12-20；约 3.6k stars                                                                        |

**对比结论**：

- 原生厂商（Claude/Codex/Cursor/GitHub/Devin）赢在默认集成、零安装、模型/权限/计费一体；但绑定自家生态、团队语义仍早期，跨仓库/权限/成本控制不完整。
- 第三方工作台（Paseo、OpenHands、Multica、OpenRig、Gas Town）赢在跨 provider/统一控制面；代价是 provider 差异、权限、生命周期与运维复杂度，且用户不愿再多一个目的地。
- 插件（OpenCode Swarm、claude-swarm、OMC）赢在低摩擦和垂直 workflow，但绑定单一宿主、易被原生功能覆盖。
- **Paseo 的准确差异化是组合**：对话内低摩擦启动 + 跨 provider 角色/模型 + 独立 verifier/revision 门禁 + board/mention graph + 移动端随时审批 + 可恢复的持久团队状态。跨 provider 并非唯一（OpenRig/Multica/OpenHands/Gas City 也有多运行时），不能把“多 Agent 并行”或“跨 provider”单独当护城河。
- **独立看板不是护城河**：Vibe Kanban 29,054 stars 仍于 2026-04-10 关停公司；这是单例风险提示，但足以提醒不要先做“另一个 Kanban”。

---

## 3. 多轮交锋与争议结论

三方（A 产品/采用、B 技术架构、C 社区痛点/维护成本）经过两轮交锋，B 第 2 轮被工具截断的 §8.3–§8.8 已在第 3 轮恢复并补充 §11–§13；`consensus.json` 记录 round 2, done=true。

### 3.1 已证实（强证据，可作决策基础）

1. **范围与选型判据已锁定**：编码 Agent 以主从/编排型蜂群为主；Paseo `LiveSwarm` 为主要落点；handoff/脚本 workflow 为对照；Docker SwarmKit 仅脚注。handoff 适合顺序控制权转移/专家路由，lead-worker 适合可独立并行、共享看板/验证的编码任务，脚本 workflow 适合确定性 DAG/批量/迁移，wide research 适合同质条目（Manus 建议 ≥10 项）。
2. **Paseo 当前代码事实（同一 commit 交叉核对）**：
   - `LiveSwarm` 的 `seats`/`revision` 在实例内；board 在 `ctx.run.posts`；`runner.ts:1146` 新建、`:1315` finishSwarm、`:2145` publish 均未见 `store.save`；`restoreSaved` 无 swarm 分支 → **swarm run/board/members/revision 仅在插件进程内存，插件重载/daemon 重启预计丢失（代码推断，未实机实测）**。
   - structured/Python workflow 落盘到插件 `dataDirectory/runs/<uuid>/run.json`（`workflow-store.ts:307-309,629-640`），有 `store.save`/checkpoint（`runner.ts:1442/1470/1481/1494`、`structured-workflow.ts:119`）。A 原“状态保存在 daemon”已精确为插件数据目录。
   - 有创建幂等键（`runner.ts:1951/1989`）与 `LiveSwarm.add` 重名拒绝（`swarm.ts:45-49`）；缺跨重启稳定 run id、持久化成员注册/对账。
   - 无 token/turn/cost/usage 预算（`swarm.ts`/`runner.ts`/`contracts.ts` grep 0 命中；`execution.ts:32-38` `turn(): Promise<string>` 丢弃 usage）；有 `maxParallel=6`/`maxTasks=18`（`contracts.ts:11`）与 turn timeout。
   - `swarmMember` 仅 `name/brief/group/kind/provider/profile/model/workspace`（`contracts.ts:45-59`），无 `cwd/repo/readOnly/permissionMode/mcp`；`LiveSwarm.reserve` 调 `ctx.create` 只传 `key/workspace/provider/type/model`（`swarm.ts:87-92`）；`worker-config.ts:52-58` 的 `readOnly` 仅对 codex 设 `sandbox_mode: "read-only"`，且 live swarm 未传；`piWorkspaceSandbox` 仅 macOS（`execution.ts:104-105`）。
   - `finish()`（`swarm.ts:203-212`）在 `success && !workers.length` 时抛错；代码事实成立，是否产品门禁待产品确认。
   - verifier 默认继承 coordinator 模型/父 workspace（`swarm.ts:68-80,103-117`）；worker 用 `workspace:"branch"` 时 verifier 可能看不到未提交改动（代码推断，需实测）。
   - board 无分页/长度上限（`board()` 返回全量 posts；`postInput.text` 仅 trim/min(1)，无 max；`swarm.ts:33-35,125-131`、`contracts.ts:85-88`）。
3. **Claude Code Agent Teams 状态**：官方仍 experimental、默认关闭；文档明确队友不做 worktree 隔离、不能按队友设权限模式、无嵌套团队、lead 固定、恢复后 in-process 队友停止、任务状态可能滞后。关键 Issue 状态：
   - #55586（单次 spawn 产生 10–151 重复 worker）：2026-08-25 由 `github-actions[bot]` 以 `not_planned`（inactive）关闭；issue 列 3 种机制（within-turn、post-compaction membership loss、blocking-induced suspected），exact layer 未完全确定；2026-08-31 仍有用户称仍存在；修复未确认。
   - #33045（`isolation:"worktree"` 对 team agent 无效）：2026-07-16 stale bot `not_planned` 关闭；2026-06-09 评论称 v2.1.168 仍复现；与官方“设计不隔离”叠加，不能把 Agent Teams 当有 worktree 隔离。
   - #64664（dynamic workflow 中 swarm 上下文溢出/限流终止）：2026-07-06 stale bot `not_planned` 关闭；无 checkpoint、已完成输出丢失；修复未确认。
   - #23620（lead 压缩后团队丢失）：仍 open（2026-12-20）。
   - #22239（任务认领竞态）：2026-02-04 duplicate 关闭；当前文档称 Task claim 用文件锁，但运行时保证未证。
   - #61795（Kanban swarm 递归硬删除清空 7 个项目目录）：2026-05-27 duplicate 关闭；单案例自述，保留为破坏性操作护栏反例。
4. **成本证据分级**：Anthropic 多 Agent 研究博客（2025-06-13）披露多 Agent 约 15× chat token、单 Agent 约 4×、内部 research eval +90.2%、复杂查询时间最多 -90%；均为研究任务，不可当编码收益承诺。Claude 官方文档称 token 随活跃 teammate 线性增长、3–5 人建议、in-process teammate 默认 5 分钟 prompt cache（1h 写入更贵）。Codex #9748（6 并发 subagent 耗尽 Pro 5 小时配额）与 HN 成本估算为个案/自述。
5. **Ruflo**：`v3/@claude-flow/swarm/src/consensus/{raft,byzantine,gossip}.ts` 有真实源码与测试；但 `raft.ts` 未传 transport 时走 legacy 单进程 `peers` map，`consensus/index.ts` 默认 `LocalTransport`，多机需 `FederationTransport`；是否被具体 hive-mind/swarm CLI 默认启用未按命令实测。HNSW benchmark 脚本 `scripts/benchmark-intelligence.mjs` 存在未独立运行；PR #1828 仍 open；#662 以 `completed` 关闭并有维护者 triage（#701/#702），未独立复现。定位：概念/架构参考，非可靠性基线。
6. **维护成本口径**：Claude Code CHANGELOG 固定 commit `fbe9d926ef1009f0e584ff97c4c9126771349f2c`（2026-12-18，顶部 2.1.353），`teammate|agent teams?|swarm` 命中 103 行、68 个版本段落（可复现脚本见 research_c）；这是变更频率代理，不是缺陷总数或维护工时。issues-only 统计（2026-12-20）：Claude Code ≈12,02x（`open_issues_count=12,627` 含 PR）；ruflo 344 issues（`open_issues_count=669` 含 PR）；Gas Town 403 issues（含 PR 555）；OMC 13 issues（含 PR 88，即 75 open PRs）。
7. **框架更迭**：OpenAI Swarm 已被 Agents SDK 取代；AutoGen 已归档（2026-11-12 最后 push）；LangGraph Swarm #82（handoff 与普通工具并行调用丢结果/死循环）自 2025-06-11 仍 open；Agents SDK #6215（handoff 后 MCP credential 不随当前 agent 变化）、PR #5954（跨 checkpoint/handoff 历史一致性）为活跃修复区；v0.28.0 与 v1.0.0-alpha.7 并行存在版本选择风险。

### 3.2 存在分歧（已收敛为取舍或措辞）

| 争议点                     | 各方立场/证据                                                                                                                         | 收敛结论                                                                                                                                                                                                              |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 成本是否“首要阻力”         | A 初稿写“首要阻力”，C 指出 Codex #9748 是个案、Claude #16157/#38335 非 Agent Teams 专属、Anthropic 15× 是研究任务                     | 统一为“**主要阻力之一 / 强风险信号**”，不写普适因果；成本收益在编码任务未验证                                                                                                                                         |
| 3–5 vs 10–15 agents        | Claude 官方建议多数流程 3–5 teammate；C 引 HN 运营者日常 10–15 agents（n=1）                                                          | **3–5 是默认建议，不是普遍规律**；规模任务相关，默认 2–4 worker + 1 verifier，verifier/monitor 计入总 agent 数与预算                                                                                                  |
| 跨仓库是否市场空白         | A 初稿说跨仓库是缺口/机会；C 补 Gas Town Rigs 多 repo；A 复核后修正                                                                   | 跨仓库不是全市场空白，是 **Claude/Paseo 的缺口**；Gas Town/Gas City 已有 Rigs/多 repo；Paseo 缺 per-member repo/cwd 配置，两者不是同一能力                                                                            |
| 跨 provider 是否核心差异化 | A 初稿强调跨 provider；C 指出 OpenRig/Multica/Gas City/OpenHands 也有多运行时；A 修正                                                 | 跨 provider **非唯一**；Paseo 差异化是“对话内入口 + 跨 provider + 独立 verifier + board + 移动端”的组合                                                                                                               |
| 独立 verifier 是否可信     | C 指出同模型/同上下文 verifier 可能只是另一个 LGTM；HN 称多 Agent 汇报常“sanitised and dangerously optimistic”；A 纳入证据化 verifier | 代码事实：当前 verifier 默认继承 coordinator 模型/父 workspace、可从 JSON 推断批准（`swarm.ts:279-288`）；必须补只读、跨 provider/模型可配、证据 schema、branch 可见性、人工仲裁/超时，不能把现有 verifier 当天然可信 |
| worktree 隔离语义          | 官方文档说 Agent Teams 设计不做 worktree 隔离；#33045 报告参数被静默忽略且 stale 关闭                                                 | 两者叠加；不能引用为“Agent Teams 有 worktree 隔离”；#33045 修复未确认                                                                                                                                                 |
| handoff 是否更简单         | B 将 handoff 列为两大路线之一；C 指出复杂度转移到历史/凭证/版本/并发工具互斥（#6215/#5954/#82）                                       | 对称看待：handoff 省 mailbox/task，但增加历史压缩/凭证身份/版本/并行工具互斥成本；v1 主从团队不依赖 handoff                                                                                                           |
| Ruflo 是否可直接采用       | A/B 认为功能面大、自述指标待核实；C 举 344 open issues、PR #1828、冷启动/schema 问题                                                  | 定位为 **概念/架构参考，不作可靠性基线、不直接嵌入**；若直接采用需 pin 版本、裁剪 MCP 工具、自备 smoke/回归                                                                                                           |
| B 第 2 轮回应截断          | 第 2 轮 `research_b.md` 停在 §8.2 并残留读工具截断标记；第 3 轮已恢复 §8.3–§8.8 并补 §11–§13                                          | **流程缺口已修复**；成本外推、安全数据模型、编码反例现已在 B 第 3 轮给出，但运行时结论仍是代码推断未实测                                                                                                              |
| 两份方案草案的分歧         | Proposal A：per-member 仓库 P0、Needs me P0、安全 P1；Proposal B：跨仓库 P2、Needs me P1、安全 P0、Task/lease P2、专用 SwarmStore     | 见第 4.2 节合并取舍；原则：**P0 最小可靠与可信闭环，跨仓库/完整 Task/全量安全策略后移**                                                                                                                               |

### 3.3 待核实 / 未评（必须随结论保留）

1. **Paseo 运行时恢复未实测**：`LiveSwarm` 无 `store.save`/恢复分支是代码路径推断；插件 reload/daemon restart 真实行为需集成测试。
2. **verifier 与隔离 worker 可见性未实测**：worker `workspace:"branch"` 时 verifier 默认父 cwd，可能看不到未提交改动；需真实 git repo 测试并定“commit/共享 ref”策略。
3. **`finish()` 0-worker 语义未定**：是“成功签收至少需 1 worker”的产品门禁，还是缺陷；需产品确认。
4. **编码任务成本/质量基准缺失**：单 Agent vs 2/4/8 workers（无/有 verifier）可复现对照尚未做；Anthropic 15×/90.2%/90% 仅研究任务。
5. **安全/prompt injection 未实现**：Proposal 的 `source/trust/taint/permissionSnapshot`/路径白名单/审批审计为建议，当前 Paseo 无这些字段；跨 agent 不可信输出影响 verifier/lead 的传播未实测。
6. **真实采用/留存/付费/失败率未获取**：stars、npm 周下载（如 `@getpaseo/cli` 62,063、`@getpaseo/client` 155,729，2026-12-12 至 12-18 快照，含 CI/镜像/自动更新）只是代理；不能推出留存或付费。
7. **闭源产品社区反馈/当前能力未评**：Cursor 2.0 为 2025-10-29 博客；GitHub Agent HQ 为 2025-10-28 发布愿景；Devin/Copilot 社区失败反馈未系统检索。
8. **Kimi Agent Swarm 未评**：未稳定核实官方文档/当前可用性。
9. **平台分布是假设**：macOS/Linux 60–70%、Windows/WSL 20–30% 无公开数据；若 Windows 占比更高，`readOnly`（仅 codex）、`piWorkspaceSandbox`（仅 darwin）、路径/文件锁/worktree CI 矩阵需扩大。
10. **Ruflo 细节待核实**：Raft/Byzantine/Gossip 是否被具体 CLI 默认启用；HNSW benchmark 未独立运行；`#662` 修复声明未独立复现。
11. **Gas Town/Gas City 维护/迁移关系待核实**：Gas Town README 推荐迁移 Gas City；Gas City 2,043 `open_issues_count`（含 PR）。
12. **Agent Teams 文档时效**：Claude Code 高频发版（2.1.353），限制可能变化；引用需带访问日期/版本。
13. **B 的工期估算未实测**：Phase 0–3 约 19–31 人日为 1 人假设、含最小适配与单测、不含评审/部署/运维/UI，不是承诺。

### 3.4 证据强弱一览

| 强度    | 内容                                                                                                                                                                                                                          |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 强      | Paseo 本地代码行号/commit（A/B/C 交叉核对）；Claude 官方文档与 Issue 状态（A/C 独立核对）；CHANGELOG 固定 commit 统计；GitHub issues-only 查询；OpenAI Swarm 被取代/AutoGen 归档；Ruflo 源码/PR 状态；本地 SDK usage/能力字段 |
| 中      | 选型判据与适用边界（官方建议，无受控实验）；Anthropic 研究评测数字（官方但研究任务）；维护成本方向（密度代理，非工时）；平台权重（A 假设 + C 推论）；Paseo 代码路径推断（未实测）                                             |
| 弱/未评 | 编码任务成本收益基准；真实采用/留存/付费；闭源产品可靠性；安全/prompt injection 跨 agent 传播；Kimi Agent Swarm；Paseo 运行时实测；Ruflo benchmark/CLI 默认路径；Gas Town/Gas City 维护状态；工期估算                         |

---

## 4. 推荐方案：合并 Proposal A 与 Proposal B

### 4.1 两份草案的一致点

两份独立方案（`proposal_a.md` 产品/采用视角，`proposal_b.md` 技术架构视角）在以下核心决策完全一致：

1. **主线**：以 Paseo `LiveSwarm`（coordinator + worker + 独立 verifier + monitor）为唯一 v1 主线；先做“可放心托管”的编码 Agent 团队运行时，不做无中心 peer mesh、重 Kanban、最大 Agent 数营销。
2. **P0 核心**：持久化/恢复、跨重启幂等、预算与用量、成员能力/权限（至少同仓库 + verifier 只读）、证据化 verifier、Needs me/收件箱、board 治理/安全最小落点。
3. **架构**：复用现有 `LiveSwarm`/`Orchestration`/`WorkflowStore`/`PaseoAgentHandle`；v1 不引入 Raft/Docker SwarmKit、不先上 SQLite/外部数据库；采用**追加式事件日志 + 周期快照 + 原子写 + 单写者 + schemaVersion + 惰性迁移/GC**。
4. **成本**：`Execution.turn()` 需采集 usage（当前返回 `Promise<string>` 丢弃 usage）；协议已有 `AgentUsage`/`lastUsage`/`providers.listUsage`（`providerUsageList` 能力门控）；预算维度 tokens/costUsd/maxTurns/deadline；订阅配额窗口与 API 美元/缓存语义需区分；缺失显示“未采集/不支持”，不显示 0。
5. **验证**：verifier 默认同 coordinator 模型/父 workspace 是当前代码事实；v1 支持显式配置 verifier provider/model（推荐跨 provider/不同模型，不可用则明示）；结构化 verdict + 证据（diff/commit/测试输出/CI/未验证项）；revision 绑定；worker branch 需提交/共享 ref 供 verifier 检查；人工仲裁/超时降级；禁止无证据 JSON 隐式批准。
6. **安全/治理**：消息 `source/trust/taint`、权限由宿主判定（不信任 agent 消息“已批准”）、Post 限长、board 分页、路径白名单、破坏性操作审批/快照备份、审批审计。
7. **兼容**：新字段全部可选；旧 `run.json`/旧 `swarm_*` 工具参数向后兼容；旧 host 缺能力时显式降级；旧 live swarm 未落盘、升级后无法恢复历史 run，需在升级说明写明。
8. **优先级与路线**：先可靠性/成本/验证，再模板/路由/基准，最后跨 provider 能力矩阵/共享自托管/handoff/peer swarm/wide research；默认 2–4 worker + 1 verifier（总计 3–5，任务相关）。
9. **不先做**：去中心 peer mesh、另一个独立看板、嵌套团队/lead 转移、Raft/Docker SwarmKit、先上 SQLite、兼容 Claude Teams 内部 `~/.claude/teams` 文件协议、把“最大 Agent 数”当卖点。

### 4.2 两份草案的分歧点与取舍理由

| 分歧点                               | Proposal A                                                    | Proposal B                                                                                                                          | 取舍与理由                                                                                                                                                                                                                                                                           |
| ------------------------------------ | ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **per-member 跨仓库/上下文**         | P0-4 把 `repo/cwd`、规则、MCP、权限一起列 P0                  | P0-4 只做同仓库能力快照（`readOnly/permissionMode/toolsAllow/Deny/mcpServers`），跨仓库 `cwd/repo` 放 P2-1                          | **拆分**：P0 做同仓库成员能力快照 + 权限/只读/MCP 透传；**P1** 做 per-member repo/cwd/规则/MCP。理由：`runner.ts:1971-1990` 始终从 `parent.cwd` branch-off，跨仓库 worktree 语义需另设计；A 也承认是缺口，但 B 的收敛范围更适合 v1 可靠性闭环。                                      |
| **Needs me 收件箱优先级**            | P0-6 统一“需要我”收件箱（含 workflow wait-for-input、移动端） | P1-1 基础 needs-me（P0 先做安全/board 治理）                                                                                        | **折中**：P0 做 **swarm 基础 needs-me**（待审批/待签收/失败/verifier 超时聚合 + 持久化 + 面板/移动端 peek/reply/approve）；P1 做 workflow/agent attention 的统一收件箱。理由：verifier/权限流程若无可介入入口会卡住 `finish()`；全量聚合可后移。                                     |
| **安全/信任模型优先级**              | P1-2 安全/信任模型（P0 先做核心功能）                         | P0-6 安全护栏 + board 治理（路径白名单、删除审批/备份、trust/taint、Post 限长/分页）                                                | **以 B 为主**：P0 做最小安全闭环（board 限长/分页、`source/trust/taint` 字段、宿主权限判定基础、路径白名单/删除审批/快照备份）；完整权限策略/taint 传播/工具白名单策略放 P1。理由：#61795 数据丢失、#55586 不可见重复、HN 汇报美化是实际风险；但完整安全模型可与 P1 能力矩阵一起做。 |
| **Task 模型/原子 claim/租约**        | Member schema 含 `lease`，P0 体系包含租约                     | 显式 Task 依赖/原子 claim/租约放 P2-2；v1 定位“board 协调、无任务依赖”                                                              | **以 B 为主，保留扩展字段**：v1 不新增 Task 工具/任务状态机；Member schema 预留可选 `lease`/`generation`；P2 按需加 Task/claim/租约。理由：当前 `LiveSwarm` 无 Task 模型，v1 优先补持久化/幂等/验证；避免同时引入任务依赖复杂度。                                                    |
| **持久化文件命名/布局**              | `runs/<uuid>/run.json` 快照 + `events.ndjson`                 | 新增 `SwarmStore`：`events.jsonl` + `snapshot.json`（+`snapshot.prev.json`），不改变现有 `run.json` 语义，可扩展或新建 `swarm.json` | **采用 B**：`dataDirectory/runs/<runId>/events.jsonl` + `snapshot.json` + `snapshot.prev.json`；现有 workflow `run.json` 保持原语义；`schemaVersion` 惰性迁移；避免与 `WorkflowStore` 现有 `run.json` 冲突。                                                                         |
| **verifier 跨 provider 默认策略**    | 默认跨 provider 优先（若可用），否则提示同 provider/同模型    | 当前同 coordinator 模型是事实；v1 支持显式配置，推荐跨 provider/不同模型；不可用则明示                                              | **一致化**：可配置 `verifierProvider/verifierModel`；可用时默认推荐跨 provider/不同模型；不可用时 UI/文档明确“同 provider/同模型/未强制只读”，不静默当独立验证。                                                                                                                     |
| **团队默认规模**                     | 3–5 个 teammate 默认                                          | 2–4 worker + 1 verifier（`ceil(workers/4)`）                                                                                        | **统一**：默认 2–4 worker + 1 verifier（总计 3–5，任务相关）；verifier/monitor 计入总 agent 数与预算；不把 3–5 当普遍规律。                                                                                                                                                          |
| **工作量表达**                       | 相对规模 L/L/M/M；不采用 B 的人日估算                         | 给出 Phase 0–3 约 19–31 人日（1 人假设、含最小适配与单测、不含评审/部署/运维/UI，未实测）                                           | **并列保留**：以 B 的粗估作排期参考并显著标“未实测、非承诺”；A 的相对规模作为范围大小校验。                                                                                                                                                                                          |
| **needs-me 与安全/board 治理的先后** | 先 Needs me，后安全                                           | 先安全/board 治理，后 Needs me                                                                                                      | 已按上表折中：P0 同时做“最小安全/board 治理”与“swarm 基础 needs-me”，两者都是 P0 闭环必需；完整安全策略/统一收件箱 P1。                                                                                                                                                              |

### 4.3 推荐方案总览（按优先级）

**推荐定位**：

> 在 Paseo 对话里直接组队，跨 provider 分工，独立 verifier 用证据签收，人可以在面板或手机上随时介入；团队状态可恢复、成本可预算、权限/隔离可核对。

#### P0：v1 必须完成（“敢放心托管”）

| 优先级                                 | 可落地设计                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | 涉及模块/接口/数据                                                                                                                                                                                                                                                                  | 验收                                                                                                                                                                                 |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **P0-0 基线可测与产品决定**            | 为 `LiveSwarm` 补单元/集成测试（reload、幂等、0-worker、verifier branch 可见性）；产品确认 0-worker 是否合法；加 usage/事件日志埋点                                                                                                                                                                                                                                                                                                                                                                                          | `server/swarm.ts`、`server/runner.ts`、测试；现有测试未见 swarm 专项                                                                                                                                                                                                                | 测试能复现当前缺口；0-worker 行为有明确用例/文档                                                                                                                                     |
| **P0-1 持久化与恢复**                  | 新增 `SwarmStore`：`runs/<runId>/events.jsonl` 追加事件 + `snapshot.json` 周期快照 + `snapshot.prev.json`；`schemaVersion`；原子 rename/fsync；每 run 单写者；启动从 snapshot+events 重放；恢复 members/board/revision/verdict/inbox；按 `agentId/sessionId` 重挂 handle，缺失标“需重建”保留摘要/证据                                                                                                                                                                                                                        | 新增 `server/swarm-store.ts`（参考 `workflow-store.ts:300-309,629-640`）；`runner.ts:1144-1154` launch、`:1315-1323` finishSwarm、`:2145-2148` publish 接入保存；`runner.ts:199-279` restore 扩展；`contracts.ts` Run/Member 可选字段                                               | 运行中模拟插件 reload 与 daemon restart，连续 10 次不丢 `board/members/revision/verdict/inbox`、不重复 spawn；崩溃注入（写事件后未写快照、写快照中途）可幂等重放；旧 `run.json` 可读 |
| **P0-2 跨重启幂等与对账**              | 稳定 `runId` + `memberId` + `generation`；复用并持久化现有 `idempotencyKey`（`orchestration:${run.id}:${role}:${config?.key ?? title}`，`runner.ts:1951/1989`）；`swarm_add` 同 memberId 返回现有成员；启动按 label（`agent-orchestration/run`、role、key）对账 Paseo agents；重复实例告警/停止；孤儿/失效成员明确状态与清理                                                                                                                                                                                                 | `runner.ts:1951/1989`、`swarm.ts:45-58`；`swarm_add` 工具参数；Member `generation`/`lease` 可选字段                                                                                                                                                                                 | 同 key 重放 20 次/重启后重放成员数不变；reload 后能按 label/key 找到现有 agent；无重复实例；对应 Claude #55586                                                                       |
| **P0-3 用量采集与预算/配额**           | `Execution.turn()` 从 `Promise<string>` 扩展为返回 `{text, usage?}`（或新增 `turnWithUsage` 保持兼容）；从 `agent.lastUsage`/`waitForFinish.final.lastUsage`/`usage_updated` 采集 `AgentUsage`（input/cached/output/totalCostUsd/contextWindow）；累计到 Member/Run；`providers.listUsage()` 查订阅窗口（`providerUsageList` 能力门控）；预算维度 tokens/costUsd/maxTurns/deadline；软阈值通知、硬阈值暂停新 turn/spawn、可加预算继续；缺失字段显示“未采集/不支持”；记录 cachedInputTokens，区分 cache 读写；UI/CLI 显示用量 | `server/execution.ts:32-38`、`runner.ts:2010-2064`、`swarm.ts`；`packages/client/src/index.ts:297-312,507,660,990`；`packages/protocol/src/messages.ts:572-579,1093,2247,7802,4622-4623`、`agent-types.ts:478-489,590-596`；Run/Member `budgets/usage` 可选字段；`swarm_*`/CLI/面板 | 设置 token/cost/turn/deadline 后超限暂停并通知，提高预算可继续；订阅窗口能力门控正确；缺 usage 的 provider 显式显示不支持/未采集，不显示 0                                           |
| **P0-4 成员能力/权限快照（先同仓库）** | `swarmMember` 增加 `readOnly`、`permissionMode`、`toolsAllow/toolsDeny`、`mcpServers`；`LiveSwarm.reserve()` 调 `ctx.create` 透传 `readOnly/tools/mcp`；spawn 前校验 provider 能力，不支持明确报错；verifier 默认只读（codex 实际 `sandbox_mode: "read-only"`，其他 provider 标“未强制”或实现能力校验）；同仓库 `workspace: branch/share`；跨仓库 `repo/cwd`/规则放 P1                                                                                                                                                       | `shared/contracts.ts:45-59`、`server/swarm.ts:87-92`、`server/worker-config.ts:52-58`；`PaseoAgentConfig`（`packages/client/src/index.ts:297-312`）透传 `mcpServers/toolPolicy/systemPrompt`；Member `capabilities` 快照                                                            | 两个同仓库成员可设不同只读/权限/MCP；verifier 只读生效（codex 实测，其他 provider 明示）；spawn 前不支持时明确报错；不把“能选”变成“能用”                                             |
| **P0-5 证据化 verifier**               | 结构化 verdict：`{approved, revision, checks:[{name, command, exitCode, outputRef}], diffRef, commitRef?, unverified:[...], notes}`；`swarm_review` 要求 evidence；无证据批准拒绝或标“未验证”；worker `workspace:"branch"` 需提交/给出 commit ref 或共享 workspace 供 verifier 检查；verifier 只读、可配 `verifierProvider/verifierModel`（推荐跨 provider/不同模型，否则明示）；revision 变更使旧批准失效；人工仲裁/超时进入 needs-me，不静默通过；记录谁审了哪个 revision/provider/model/证据                              | `server/swarm.ts:103-117,203-212,279-288`、`runner.ts`；`swarm_review` 工具/contracts Verdict/Evidence 可选字段；共享目录 artifact 引用                                                                                                                                             | verifier 能检查 worker 改动（明确 commit/ref 或共享 workspace）；无证据不能签收；JSON-only 批准被拒/标未验证；revision 变更旧批准失效；跨 provider/模型可配；超时进入 needs-me       |
| **P0-6 board 治理与最小安全护栏**      | `Post` 增加 `seq/source/trust/taint/sizeBytes/artifactRefs/idempotencyKey`；正文限长；`swarm_read_board` 支持 `{sinceSeq?, limit?}` 分页/摘要；大输出走 artifact 引用；路径白名单、破坏性操作审批/快照备份；消息用 `<agent-message from=... trust=... taint=...>` 边界包裹；宿主权限判定不信任 agent 消息“已批准”；审批审计绑定 revision/证据                                                                                                                                                                                | `contracts.ts:85-88`、`swarm.ts:33-35,125-131`；`swarm_post/swarm_read_board` 工具；插件共享目录/备份；contracts Post 可选字段                                                                                                                                                      | 1000 posts 时分页响应有界；Post 长度上限生效；路径白名单/删除审批/备份可用；注入样例不能直接改权限/签收；审批与权限决策可审计导出                                                    |
| **P0-7 基础 needs-me 收件箱**          | 聚合 swarm 待回答/待审批/待签收/失败阻塞/verifier 超时；持久化待办；面板与移动端 peek/reply/approve；超时提醒/升级；与 swarm `member.status="permission"`/`pendingPermissions` 对接                                                                                                                                                                                                                                                                                                                                          | `runner.ts:2049-2061` permission 状态；`contracts.ts` Run/Member/事件；`index.server.ts`；Command Center Orchestration 面板/CLI/移动端                                                                                                                                              | worker 失败/权限/待签收/verifier 超时出现在收件箱；面板/移动端可 reply/approve；状态同步、重启不丢待办                                                                               |
| **P0-8 `finish()` 边界**               | 产品确认 0-worker 是否合法：合法则调整 `swarm.ts:203-212` 条件并补测试；不合法则文档化错误信息并作为门禁                                                                                                                                                                                                                                                                                                                                                                                                                     | `server/swarm.ts:203-212`、`runner.ts:1315-1323`、测试                                                                                                                                                                                                                              | 0-worker 行为与文档/测试一致；`success:false` 不触发错误；verifier 未批准当前 revision 不可签收                                                                                      |

> P0 范围取舍说明：Proposal A 的 P0 六件事中，“per-member 跨仓库/仓库”拆成 P0 同仓库能力 + P1 跨仓库；“统一 needs-me”拆成 P0 swarm 基础收件箱 + P1 全量聚合；“安全/信任”按 Proposal B 提前到 P0 最小闭环。这样既保留 A 的“可放心托管”产品闭环，也避免 B 指出的 v1 范围膨胀。

#### P1：形成差异化与可运营

| 优先级                            | 功能                                                                                                                                                                                                                    | 设计要点                                                                                                           | 依据 |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ---- |
| **P1-1 per-member 跨仓库/上下文** | 成员级 `repo/cwd`、规则文件、MCP、权限模板；区分“同 repo 多 worktree”与“每成员不同 repo”；`runner.ts:1971-1990` 目前始终从 `parent.cwd` branch-off，需扩展 workspace 语义；跨仓集成验证                                 | Claude #23669；Gas Town/Gas City Rigs 多 repo 对照；Paseo `contracts.ts:45-59` 仅 workspace placement              |
| **P1-2 团队模板/模式路由**        | 保存角色、provider/model、权限、验证规则、默认组大小；内置 PR 审查组、跨层实现组、迁移/审计组、竞争假设组；入口提示单 Agent/subagent、`/swarm`、`/run-workflow`、wide research 的适用边界；默认 2–4 worker + 1 verifier | Claude 官方适用边界；Manus Wide Research 边界；Codex 读多写少建议；Paseo 已有 `/swarm` 与 `/run-workflow`          |
| **P1-3 完整安全/信任策略**        | 跨 agent 消息 taint 传播策略、工具白名单、权限快照/角色模板、破坏性操作沙箱/审批审计、外部内容 `external/untrusted`；provider 权限语义能力矩阵                                                                          | Claude #61795/#26479/#82418；Agents SDK #6215；C 指出三方此前未展开安全设计                                        |
| **P1-4 统一 needs-me 收件箱**     | 聚合 swarm + workflow wait-for-input + agent attention；持久化待办；移动端 peek/reply/approve；与审批记忆/通知一致                                                                                                      | Claude Agent View、Devin ACC、OpenRig Needs you；Paseo 移动端/审批基础                                             |
| **P1-5 编码基准**                 | 固定 repo/任务集，单 Agent vs 2/4/8 workers ×（无 verifier / 1 verifier），每组 3 次；测隐藏测试通过率、总 token/费用、wall-clock、人工介入、重复 spawn、冲突返工；公开原始数据/脚本；在此之前“省时/省钱”只写“待验证”   | Anthropic 15× 仅研究任务；三方共同缺口；C 的 1.5 最小对照设计；A 的 P1-4                                           |
| **P1-6 Workflow 联动**            | 把已验证的 swarm 分工保存为 workflow 草稿；共享证据/预算/收件箱/run 报告；大任务/确定性 DAG 自动建议 `/run-workflow`；保留 Python/structured workflow 审批/恢复                                                         | Paseo 已有 `/run-workflow` 持久化/checkpoint；C 的 #64664 恢复缺口；A 的 P1-5                                      |
| **P1-7 GC/schema 迁移/备份完善**  | 保留策略（默认 7 天或 10k 事件，可配置）、快照压缩、终态 run 清理、`snapshot.prev.json`、惰性迁移、迁移失败保留原文件并显式报错；长跑 100 runs 无膨胀/可迁移                                                            | Gas Town #4869、OMC #3873、ruflo #662；`WorkflowStore` 无 run GC、`Run` 无 schemaVersion（`contracts.ts:110-148`） |

#### P2：生态与规模化

- **跨 provider 能力矩阵 UI**：展示 readOnly/tools/setModel/workspace/MCP/usage/审批支持；spawn 前校验，缺失显式降级（`readOnly` 仅 codex、`piWorkspaceSandbox` 仅 darwin、`AgentUsage` 全 optional）。
- **显式 Task 依赖/原子 claim/租约**：若产品需要任务状态机，新增 Task 实体与 `swarm_task_*` 工具；否则明确 v1“board 协调、无任务依赖”。依据 Claude #22239、官方文件锁声明未证。
- **共享/自托管**：参考 Multica/OpenHands/Gas City；共享 Agent pool、定时/webhook、审计导出。
- **可选 handoff/peer swarm**：仅实验；强制 handoff 为终止性动作，避免与普通工具并发丢结果（LangGraph #82）；记录历史/凭证/版本成本（Agents SDK #6215/#5954）。
- **Wide research**：同质条目 ≥10 按条目 fan-out；不混入主从团队默认。
- **公开案例/留存指标**：埋点首次结果时间、人工介入次数、团队模板复用率、成本/任务；与 Vibe Kanban 高 stars 关停对照；不把 stars/下载当留存。

### 4.4 涉及模块、接口与数据（汇总）

#### 4.4.1 模块与文件

| 模块/文件                                                                               | 建议变更                                                                                                                                                                                                                                                                                                                                             |
| --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `plugins/agent-orchestration/shared/contracts.ts`                                       | Run 增加可选 `schemaVersion/eventLogRef/budgets/usage/evidenceRefs/eventsSeq`；Member 增加可选 `generation/role/repo/cwd/access/capabilities/budget/usage/lease`；Post 增加可选 `seq/source/trust/taint/sizeBytes/evidenceRefs/idempotencyKey`；新增 Verdict/Evidence/NeedsMe 可选 schema；`postInput.text` 加 max；保留 `maxParallel=6/maxTasks=18` |
| `plugins/agent-orchestration/server/swarm.ts`                                           | 接入 SwarmStore 持久化/恢复；`swarm_add` 幂等/重名拒绝扩展；`finish()` 0-worker 决定；`board()`/`swarm_read_board` 分页/长度限制；verifier 只读/跨 provider/模型配置/证据 schema/branch 可见性；needs-me 事件；permission 状态事件                                                                                                                   |
| `plugins/agent-orchestration/server/runner.ts`                                          | `launch` swarm 分支（`:1144-1154`）落盘；`finishSwarm`（`:1315-1323`）保存终态/报告；`publish`（`:2145-2148`）保存事件；`restoreSaved`（`:199-279`）扩展 swarm 恢复；`turn`（`:2010-2064`）采集 usage；`create` idempotencyKey（`:1951/1989`）持久化；worktree（`:1971-1992`）支持同 repo/跨 repo 语义；label 对账                                   |
| `plugins/agent-orchestration/server/swarm-store.ts`（新增）                             | `dataDirectory/runs/<runId>/` 下 `events.jsonl` + `snapshot.json` + `snapshot.prev.json`；追加事件、周期快照、原子 rename/fsync、单写者队列、schemaVersion、惰性迁移、GC/备份                                                                                                                                                                        |
| `plugins/agent-orchestration/server/execution.ts`                                       | `turn()` 返回 `{text, usage?}` 或新增 `turnWithUsage`；保留 `Promise<string>` 兼容包装；usage 采集接入 provider                                                                                                                                                                                                                                      |
| `plugins/agent-orchestration/server/worker-config.ts`                                   | 透传 `readOnly/toolsAllow/toolsDeny/mcpServers/permissionMode`；readOnly 目前仅 codex，其他 provider 需能力校验或标注“未强制”                                                                                                                                                                                                                        |
| `plugins/agent-orchestration/server/workflow-store.ts`                                  | 保留现有 workflow `run.json` 语义；可与 SwarmStore 共用原子写工具；补 run GC/schema 迁移基础（P1）                                                                                                                                                                                                                                                   |
| `plugins/agent-orchestration/index.server.ts`                                           | `swarm_*` 工具参数向后兼容地增加可选字段；`swarm_read_board` 支持 `sinceSeq/limit`；`swarm_review` 支持结构化 evidence；restore 注册；needs-me 数据源                                                                                                                                                                                                |
| `plugins/agent-orchestration/OVERVIEW.md`                                               | 更新 swarm 状态持久化/恢复、预算、权限、证据、Needs me、0-worker 语义说明                                                                                                                                                                                                                                                                            |
| `packages/client/src/index.ts` / `packages/protocol/src/messages.ts` / `agent-types.ts` | 复用 `PaseoAgentConfig`（mcpServers/toolPolicy/systemPrompt）、`lastUsage`/`AgentUsage`/`providers.listUsage`/`providerUsageList` 能力门控；必要时新增可选字段并保持协议向后兼容                                                                                                                                                                     |
| Command Center / CLI / 移动端                                                           | 面板增加预算/成本/Evidence/Needs me/Roster 能力；CLI 增加 `--budget`、`--template`、`evidence`、`inbox`（建议）；移动端审批/回复                                                                                                                                                                                                                     |

#### 4.4.2 数据模型建议（新增字段全部可选）

```ts
Run {
  schemaVersion?: number
  eventLogRef?: string
  budgets?: { tokens?: number; costUsd?: number; maxTurns?: number; deadline?: string; wallClockMs?: number }
  usage?: { inputTokens?: number; cachedInputTokens?: number; outputTokens?: number; costUsd?: number; contextWindow?: number; quotaWindow?: string }
  swarm?: { revision?: number; notified?: boolean; monitored?: boolean }
  evidenceRefs?: string[]
  eventsSeq?: number
}

Member {
  id: string                 // 逻辑名/幂等键
  generation?: number
  role?: "coordinator" | "worker" | "verifier" | "monitor" | "integrator"
  provider?: string
  model?: string
  repo?: string
  cwd?: string
  access?: "read-only" | "write" | "integrate"
  capabilities?: { readOnly?: boolean; toolsAllow?: string[]; toolsDeny?: string[]; permissionMode?: string; cwd?: string; repo?: string; mcpServers?: unknown[]; provider?: string; model?: string }
  permissionSnapshotAt?: number
  rules?: string[]
  mcp?: string[]
  permissionProfile?: string
  budget?: { tokens?: number; turns?: number; wallClockMs?: number }
  usage?: { inputTokens?: number; cachedInputTokens?: number; outputTokens?: number; costUsd?: number; contextWindow?: number }
  lease?: { owner: string; epoch: number; expiresAt: number }
  status: ...
}

Post {
  seq?: number
  kind?: "text" | "review" | "evidence" | "system" | "handoff"
  source?: string
  trust?: "user" | "coordinator" | "worker" | "verifier" | "external"
  taint?: boolean
  sizeBytes?: number
  evidenceRefs?: string[]
  idempotencyKey?: string
}

Verdict/Evidence {
  revision: number
  approved: boolean
  checks: Array<{ name: string; command?: string; exitCode?: number; status?: "pass" | "fail" | "unverified"; outputRef?: string }>
  diffRef?: string
  commitRef?: string
  ciRef?: string
  unverified?: string[]
  reviewerMemberId?: string
  provider?: string
  model?: string
  notes?: string
  at: number
}
```

#### 4.4.3 接口/协议要点

- **工具兼容**：现有 `swarm_read_board/swarm_post/swarm_start/swarm_add/swarm_remove/swarm_model/swarm_review/swarm_finish` 参数保持；新增字段可选；旧客户端忽略。
- **事件协议**：`events.jsonl` 每行 `{seq, ts, type, payload}`；类型至少含 run.started、member.added、member.spawned、member.status、post.created、review.requested、review.submitted、budget.exceeded、permission.requested、member.retired、run.finished；带 `idempotencyKey`。
- **快照**：`snapshot.json` 含 `lastSeq/revision/schemaVersion`；启动从 snapshot + `seq > lastSeq` 事件重放；写事件后 fsync/原子 rename；每 run 单写者；跨进程用文件锁/原子创建。
- **Usage**：`Execution.turn()` 扩展或新增 `turnWithUsage`；provider 缺 usage 时显示“未采集/不支持”；订阅窗口按 `providerUsageList` 门控；API 计费 provider 用 `totalCostUsd` 或单价估算并标注。
- **Verifier**：`swarm_review` 支持结构化 evidence；无证据批准拒绝或标“未验证”；revision 绑定；跨 provider/模型可配；默认同模型事实在 UI/文档明示。
- **安全**：消息边界包裹 `<agent-message from=... trust=... taint=...>`；宿主判定权限，不信任 agent 消息中的“已批准”；审批审计绑定 revision 与证据；外部内容标 `external/untrusted`。

### 4.5 迁移与兼容策略

1. **新字段可选、协议向后兼容**：Run/Member/Post/Verdict 新字段全部 optional；旧客户端忽略；`swarm_*` 工具参数不窄化、不移除；新功能按 `server_info.features`/capability 门控。
2. **存储分层**：现有 workflow `runs/<uuid>/run.json` 保持原语义；swarm 使用新 `SwarmStore`（`events.jsonl/snapshot.json/snapshot.prev.json`）；两者共用插件 `dataDirectory`，不先引入 SQLite/外部数据库。
3. **旧 live swarm 升级说明**：旧 `LiveSwarm` 运行中不落盘，升级后无法恢复历史 run；需明确“旧 run 仅当前进程有效”，新 run 默认开启持久化。
4. **schema 版本与迁移**：`schemaVersion` 缺失按 v0；读取时纯函数惰性迁移并写回新版本；迁移失败保留原文件并显式报错；保留至少一个兼容窗口；`snapshot.prev.json` 支持回滚。
5. **降级与 kill switch**：默认开启持久化，保留 kill switch；写入/恢复失败时降级为内存态并提示，不阻塞启动；旧 host 缺 `providerUsageList` 时预算 UI 降级不报错；provider 缺 usage/readOnly/setModel 时显式降级/提示，不静默当 0 或已支持。
6. **平台兼容**：不依赖 tmux（Paseo `LiveSwarm` 用 `PaseoAgentHandle`）；`piWorkspaceSandbox` 仅 macOS、`readOnly` 仅 codex 需在能力矩阵中明示；插件数据目录跨平台路径（macOS/Linux/Windows/WSL）通过最小 smoke test；若 Windows 占比高于假设，扩大路径/文件锁/worktree/沙箱测试矩阵。
7. **不兼容 Claude Teams 内部协议**：只借概念/hook 思路，不兼容 `~/.claude/teams`/inbox 文件格式（无公开 schema/锁协议，#88332；实验特性高频变动）；Paseo 升级自有 board/inbox schema。
8. **Provider/宿主依赖**：要求 Paseo 0.17.6+（OVERVIEW 文档）；使用 `PaseoAgentHandle`、`providers.listUsage`（能力门控）、`lastUsage`/`AgentUsage`；provider 必须接受 Paseo agent tools；`workspace: branch/share` 要求 git repo 有 commit，否则抛错（`runner.ts:1971-1985`）。

### 4.6 风险与验证方式

| 风险                            | 证据/来源                                                                                                     | 影响                           | 缓解                                                                                 | 验证方式                                                                                                    |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| 重载/重启丢 swarm               | 本地 `runner.ts:1144-1154,199-279`（代码推断，未实测）                                                        | 团队全丢、无法交付             | P0-1 持久化 + 恢复；旧 run 说明                                                      | 模拟插件 reload/daemon restart 10 次；崩溃注入重放；`board/members/revision/verdict/inbox` 完整恢复         |
| 重复 spawn/不可见重复工作       | Claude #55586（stale `not_planned` 关闭，修复未确认；3 种机制）                                               | 10–151 倍 token/文件写入       | P0-2 幂等 key/稳定 runId/memberId/generation/启动对账/并发上限                       | 同 key 重放 20 次；重启后重放成员数不变；按 label/key 找到现有 agent；无重复实例                            |
| 预算/配额失控                   | Anthropic 15×（研究任务）；Codex #9748（个案）；Claude 官方文档 token 线性增长；本地 `turn()` 丢弃 usage      | 额度/账单快速耗尽              | P0-3 usage 采集 + 预算/暂停/通知；订阅窗口能力门控；cache 语义；缺失显示不支持       | 设置 token/cost/turn/deadline 超限暂停并通知；提高预算可继续；用量面板/CLI 正确；无静默超支                 |
| verifier 只是另一个 LGTM        | 当前 verifier 默认继承 coordinator 模型/父 workspace（`swarm.ts:68-80,103-117`）；HN 汇报美化自述             | 虚假通过、质量风险             | P0-5 证据包 + 跨 provider/模型可配 + 只读 + 人工仲裁/超时；无证据不能签收            | 无证据/JSON-only 批准被拒或标未验证；revision 变更旧批准失效；跨 provider 可配；超时进 needs-me             |
| verifier 看不到隔离 worker 改动 | verifier 默认父 workspace（代码推断，未实测）                                                                 | 审阅对象错误                   | 要求 worker commit/共享 ref 或 verifier 同 workspace；在 brief/协议写明              | 真实 git repo：worker `workspace:"branch"` 提交/未提交两种场景下 verifier 能定位 diff；记录未看到时标未验证 |
| 权限/隔离失效                   | Claude #33045/#26479/#23669；本地无 per-member 权限/只读；`readOnly` 仅 codex、`piWorkspaceSandbox` 仅 darwin | 主仓库被改、越权、跨仓上下文错 | P0-4 能力快照/只读/权限/MCP；spawn 前能力校验；启动验证隔离；失败拒绝                | 同仓库两成员不同权限/MCP；codex verifier 实际只读；其他 provider 明示“未强制”；跨仓 P1 双 repo 测试         |
| 破坏性操作/数据丢失             | Claude #61795（duplicate 关闭，单案例）；Paseo 无路径白名单                                                   | 项目目录被删/改                | P0-6 路径白名单、删除审批/快照备份、沙箱                                             | 删除需审批/可恢复；注入/破坏性操作测试；备份可回滚                                                          |
| 跨 agent prompt injection/越权  | 消息直接进 prompt、无 trust/taint；Claude #26479/#82418；Agents SDK #6215；三方此前未展开                     | 错误审批/越权/数据泄露         | P0-6 `source/trust/taint`、宿主权限判定、边界包裹、工具白名单、审批审计；P1 完整策略 | 注入样例不能直接改权限/签收；agent 消息不能授予权限；审批审计可导出                                         |
| 状态膨胀/GC/schema 迁移         | `WorkflowStore` 无 run GC、`Run` 无 schemaVersion；Gas Town #4869、OMC #3873、ruflo #662                      | 磁盘/查询膨胀、升级报错        | P0-1 schemaVersion/快照；P1-7 保留策略/压缩/迁移/备份；默认 7 天或 10k 事件可配      | 长跑 100 runs 无膨胀/可迁移；旧 `run.json` v0 可读；迁移失败保留原文件                                      |
| board/上下文膨胀                | `board()` 全量 posts；`postInput.text` 无 max（`contracts.ts:85-88`）                                         | token/延迟增长、注入体积       | P0-6 分页 `sinceSeq/limit`、正文限长、摘要、artifact 引用                            | 1000 posts 时 `swarm_read_board` 分页响应有界（目标值待基准）；长消息被截断/摘要                            |
| provider 能力不一致             | `readOnly` 仅 codex；`piWorkspaceSandbox` 仅 darwin；usage 字段 optional；`setModel` 同 provider              | “能选不能用”/误判              | 能力矩阵；spawn 前校验；显式降级/提示；P2 UI 展示                                    | 3 家 provider smoke test；缺能力时明确报错/显示“未强制/不支持”                                              |
| 估算/收益被当承诺               | 编码基准缺失；Anthropic 15× 为研究任务；B 19–31 人日为未实测粗估                                              | 预期落空                       | 标未实测/未评；P1-5 基准；验收用可测指标                                             | 基准脚本/原始数据公开；报告只用实测或标注待验证                                                             |
| 采用/留存未知                   | 真实留存/日运行/付费/失败率未获取；闭源反馈未评；Vibe Kanban 高 stars 关停                                    | 市场判断偏差                   | 标未评；埋点首次结果时间/介入次数/模板复用/成本；不把 stars/下载当留存               | 7 天/30 天指标看板；报告明确采用数据未获取                                                                  |

**v1 Definition of Done（合并 A/B 验收）**：

- **A 持久化与恢复**：reload/daemon restart 后 `board/members/revision/verdict/inbox` 完整恢复；连续 10 次 reload 不重复 spawn、不丢消息；崩溃注入可幂等重放；`schemaVersion` 迁移单测；旧 `run.json` 可读。
- **B 幂等与生命周期**：同 run 内重复 `swarm_add(name)` 只创建一个 agent；重载后按 label/key 对账找到现有 agent；孤儿/失效成员有状态与清理路径；0-worker 行为有测试/文档。
- **C 用量与预算**：提供 usage 的 provider 记录 input/cached/output/totalCostUsd/contextWindow；缺失显示“未采集/不支持”；超限暂停/通知；提高预算可继续；订阅窗口门控正确。
- **D 验证与证据**：verifier 能检查 worker 改动（commit/ref 或共享 workspace）；verdict 含 checks/证据/未验证项；revision 变更旧批准失效；默认同模型事实 UI/文档明示，支持跨 provider/模型；只读/权限按 provider 能力校验或明示“未强制”。
- **E 安全与治理**：untrusted 消息有 trust/taint 与边界包裹；agent 消息不能直接授予权限；Post 限长/board 分页生效；路径白名单/删除审批/快照可用；审批与权限决策可审计导出。
- **F 性能/成本可观测**：board 1000 posts 分页响应有界（具体目标需基准确定）；4 worker + 1 verifier 跑通固定任务；记录 token/耗时/人工介入/重复 spawn/冲突返工；恢复目标可参考 A 建议 P95 <2s（8 成员/500 posts，待实测确认）。
- **G 兼容性**：旧 host 缺 `providerUsageList` 预算 UI 降级不报错；provider 缺 usage/readOnly/setModel 显式降级；插件数据目录跨平台路径通过最小 smoke test；旧 `swarm_*` 工具/旧 workflow 审批恢复不回归。
- **H 基准（P1/P2 验收）**：固定 repo/任务集，单 Agent vs 2/4/8 workers（无/有 verifier），每组 3 次；公开原始数据/脚本；在此之前任何“省时/省钱”只写“待验证”。

### 4.7 分阶段实施计划（估算，未实测）

> 估算假设（来自 Proposal B）：1 名熟悉 TypeScript/Python 与 Paseo 插件的工程师；含最小适配与单测；不含评审/部署/运维/UI 设计；未实测、非承诺。Proposal A 的相对规模（L/L/M/M）可作范围校验。

| 阶段                        | 内容                                                                                                                                     | 粗估（未实测） | 退出条件                              |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | -------------- | ------------------------------------- |
| **Phase 0：基线/可测**      | 为 `LiveSwarm` 补单元/集成测试（reload、幂等、0-worker、verifier branch 可见性）；明确 0-worker 产品决定；加 usage/事件日志埋点          | 3–5 人日       | 测试能复现当前缺口；产品确认 0-worker |
| **Phase 1：可靠性底座**     | `SwarmStore`（`events.jsonl`+`snapshot.json`）、恢复、稳定 runId/成员注册/对账、board 分页/限长、schemaVersion/迁移基础                  | 5–8 人日       | 验收 A/B/E（board）/F（分页）通过     |
| **Phase 2：成本与验证**     | `turn()` 采集 usage、预算/暂停、`providers.listUsage` 订阅窗口；verifier 证据包、workspace/ref 对齐、跨 provider/模型配置；基础 needs-me | 5–8 人日       | 验收 C/D/F 通过                       |
| **Phase 3：能力/安全/体验** | `swarmMember` 能力快照/readOnly/MCP、权限宿主判定、trust/taint、路径白名单/删除审批；完整 needs-me 基础、团队模板基础                    | 6–10 人日      | 验收 E/D（权限）/G 通过               |
| **Phase 4：基准与扩张**     | 编码任务基准、跨仓库 cwd/MCP、Task/claim（按需）、跨 provider 能力矩阵 UI                                                                | 视范围         | 验收 H 与公开基准                     |

> Phase 0–3 合计约 19–31 人日（约 4–6 周，未实测粗估）；若只做最小 happy path 可更短，但不应把粗估当承诺。跨仓库/Task/基准/能力矩阵按 P1/P2 视验证结果排期。

---

## 5. 备选方案与否决理由

| 备选方案                                                                      | 内容                                                     | 否决/不优先理由（证据）                                                                                                                                                                                                                                                                                                                                       |
| ----------------------------------------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A1. 以去中心 peer swarm / handoff 为 v1 默认底座**                          | 无中心、Agent 间按专长交接或 peer 协作                   | 编码并行生产证据不足；OpenAI Swarm 已被 Agents SDK 取代；LangGraph Swarm #82（handoff 与普通工具并行丢结果/死循环）仍 open；Agents SDK #6215/#5954 显示历史/凭证复杂度；Anthropic 当前仍同步等待 subagent；handoff 适合顺序专家路由，不擅长并行写代码。可作为 P2 可选路线，但强制 handoff 为终止性动作。                                                      |
| **A2. 直接采用 Ruflo 作为运行时/嵌入依赖**                                    | 用 Ruflo 的 MCP/hooks/daemon/多拓扑/共识/记忆/Federation | 功能面过大；默认 `LocalTransport` 单进程，多机需 `FederationTransport`；Raft/Byzantine/Gossip 是否被具体 CLI 默认启用未实测；344 open issues + 325 open PRs；PR #1828 30-bug overhaul 仍 open；#662 schema 迁移、冷启动 >60s（#2286/#3154/#2969）；HNSW benchmark 未独立运行。定位为架构参考，不直接嵌入；若用需 pin 版本 + 裁剪 MCP 工具 + 自备 smoke/回归。 |
| **A3. 复刻 Claude Code Agent Teams 文件协议/tmux**                            | 兼容 `~/.claude/teams` inbox、tasks、tmux split pane     | 官方 experimental、高频变动（2.1.353）；inbox 无公开 entry schema/锁协议/写入失败行为（#88332），malformed entry 静默移除；tmux/iTerm2 依赖、孤儿 tmux、brew 升级 pane 挂（#77066/#72343）；worktree 隔离不生效（#33045）；权限不继承（#26479）；重复 worker（#55586）。Paseo 用 `PaseoAgentHandle` 不依赖 tmux，只借概念/hook 思路，不兼容内部文件格式。     |
| **A4. 先做另一个 Kanban/独立工作台**                                          | 重看板/共享 issue 列表作为主入口                         | Vibe Kanban 29,054 stars 仍于 2026-04-10 关停公司（绝大多数免费用户、商业模式未找到）；用户不愿再多一个目的地；Paseo 优势是对话内启动 + 移动端 + 跨 provider + verifier，重看板易滑向项目管理。                                                                                                                                                               |
| **A5. 引入 Raft/Docker SwarmKit/分布式共识**                                  | 用 Raft、Service/Task、mTLS 做调度控制面                 | Docker SwarmKit 面向容器调度，嵌入成本高、与 LLM 编排不同域；单机/单插件场景过度设计；仅借“期望状态 + reconciler + 租约”思想，v1 用文件事件日志 + 单写者/原子写即可。                                                                                                                                                                                         |
| **A6. v1 先上 SQLite/外部数据库**                                             | 用 SQLite/DB 替代文件事件日志                            | 引入 native 依赖/迁移/运维成本；现有 `WorkflowStore` 已用文件原子写，先复用可降低风险；等需要多 run 索引/查询时再评估 SQLite/JSON 索引。                                                                                                                                                                                                                      |
| **A7. 只做 workflow、不做交互式团队**                                         | 所有并行任务都用 `/run-workflow` 脚本/画布               | workflow 适合确定性 DAG/批量迁移/审计，但审查/竞争假设/运行中 steer/人工仲裁需要交互团队；Claude 官方首推 research/review 团队；Paseo 已有 verifier/board/@mention；两者应互补而非替代。                                                                                                                                                                      |
| **A8. 默认嵌套团队/lead 转移**                                                | 支持子团队、组长、lead 转移、DAG 多 tier                 | Claude Agent Teams 明确无嵌套团队、lead 固定、每 session 一 team；社区 PR #57880 仍 open；高级需求但增加状态机/恢复复杂度；v1 先做小组 + 组长 + verifier，P2 按需。                                                                                                                                                                                           |
| **A9. 把 Wide Research/批量 fan-out 混入 swarm 默认**                         | 用同一个 /swarm 处理所有批量任务                         | Manus 官方边界：不适合 <10 项、顺序依赖、实时交互、单次深度分析；wide research 无 peer 讨论/独立 verifier；应与主从团队分开，作为 workflow/fan-out 模式（P2）。                                                                                                                                                                                               |
| **A10. 以“最大 Agent 数/最大并发”为卖点**                                     | 追求更多 worker/更高并发                                 | Claude 官方建议 3–5 人、收益递减；token 随活跃 teammate 线性增长；Codex #9748 6 并发 subagent 瞬间耗尽配额；HN 10–15 agents 是 n=1 反例；协调开销/冲突/成本上升。默认 2–4 worker + 1 verifier，规模任务相关。                                                                                                                                                 |
| **A11. 直接采用 OpenAI Agents SDK/MAF/LangGraph Swarm 作为 Paseo 团队运行时** | 用外部框架替代 `LiveSwarm`                               | 这些框架强在 handoff/图编排/checkpoint/HITL，但 Paseo 已有 coordinator/worker/verifier/monitor、board/@mention、混合 provider、worktree、移动端；替换会丢失现有语义并引入 Python/框架依赖与迁移成本；handoff 复杂度（#82/#6215/#5954）不对称；可作为 P2 专家路由/可选实现参考。                                                                               |
| **A12. 用 OpenHands/Multica/OpenRig 替代 Paseo 自建**                         | 直接采用第三方控制中心/共享看板                          | 它们是“另一个目的地/控制台”，自托管/配置/运维成本较高；Paseo 差异化在对话内低摩擦 + 移动端 + 跨 provider + verifier + board 组合；可作为 P2 共享/自托管/多 repo 对照，而非替代。                                                                                                                                                                              |
| **A13. 先做 per-member 跨仓库 + Task 依赖/租约 + 全量安全策略**               | 把 A 的 P0 全部扩到跨仓库/Task/完整安全                  | `runner.ts:1971-1990` 始终从 parent.cwd branch-off，跨仓库需另设计；当前无 Task 模型；安全/taint 未实现；一次性做全会拉长 v1、延迟“可恢复/可预算/可信签收”闭环。故拆为 P0 最小闭环 + P1/P2 扩展。                                                                                                                                                             |

---

## 6. 参考来源清单

### 6.1 本地 Paseo 代码与文档（只读，同一 commit）

- `plugins/agent-orchestration/OVERVIEW.md`：`/swarm`、verifier 每组 ≤4 worker、monitor、插件进程状态说明。
- `plugins/agent-orchestration/server/swarm.ts`：`:19-20` seats/revision；`:33-35` board 返回 members/posts；`:45-58` 重名拒绝；`:68-92` provider/model 继承与 create；`:97` members；`:103-118` verifier 自动创建；`:125-131` posts；`:203-213` finish 0-worker 抛错；`:266` directory 来自 handle.cwd；`:279-288` verifier JSON 推断批准。
- `plugins/agent-orchestration/server/runner.ts`：`:66` turn timeout；`:199-279` restoreSaved；`:1144-1154` launch swarm 分支；`:1315-1323` finishSwarm；`:1442/1470/1481/1494` workflow `store.save`；`:1951/1989` 创建幂等键；`:1971-1994` worktree branch-off；`:2010-2064` turn；`:2049-2061` permission 状态；`:2145-2150` publish。
- `plugins/agent-orchestration/server/execution.ts`：`:32-38` `Execution.turn(): Promise<string>`；`:104-105` `piWorkspaceSandbox` 仅 darwin。
- `plugins/agent-orchestration/server/worker-config.ts`：`:52-58` readOnly 仅 codex 设 `sandbox_mode: "read-only"`。
- `plugins/agent-orchestration/server/structured-workflow.ts`：`:119` checkpoint；`:703` structured workflow 传 readOnly。
- `plugins/agent-orchestration/server/workflow-store.ts`：`:300-309,629-640` `WorkflowStore` 文件存储/原子写（`runs/<uuid>/run.json`）。
- `plugins/agent-orchestration/shared/contracts.ts`：`:11-12` `maxParallel=6/maxTasks=18`；`:45-59` `swarmMember`；`:61-80` `member`；`:85-88` `postInput`；`:110-148` `run` schema（无 schemaVersion）。
- `plugins/agent-orchestration/index.server.ts`：swarm\_\* 工具注册；`:34` 使用 `server.dataDirectory`。
- `packages/client/src/index.ts`：`:297-312` `PaseoAgentConfig`（mcpServers/toolPolicy/systemPrompt/options）；`:507` `lastUsage`；`:660,990` `providers.listUsage`。
- `packages/protocol/src/messages.ts`：`:572-579` `AgentUsage`；`:1093` `lastUsage`；`:2247,7802` `provider.usage.list.*`；`:4622-4623` `providerUsageList` 门控。
- `packages/protocol/src/agent-types.ts`：`:478-489,590-596` `usage_updated`/`AgentRunResult.usage`。
- 本 run 产物：`request.json`、`research_a.md`、`research_b.md`、`research_c.md`、`relay.md`、`consensus.json`、`proposal_a.md`、`proposal_b.md`（2026-12-20）。

### 6.2 官方文档 / 博客 / Release

- Claude Code Agent Teams：https://code.claude.com/docs/en/agent-teams
- Claude Code Run agents in parallel：https://code.claude.com/docs/en/agents
- Claude Code Agent View：https://code.claude.com/docs/en/agent-view
- Claude Code Dynamic Workflows：https://code.claude.com/docs/en/workflows
- Claude Code CHANGELOG（固定 commit `fbe9d926ef1009f0e584ff97c4c9126771349f2c`，2026-12-18，顶部 2.1.353）：https://github.com/anthropics/claude-code/blob/fbe9d926ef1009f0e584ff97c4c9126771349f2c/CHANGELOG.md
- Anthropic《How we built our multi-agent research system》（2025-06-13）：https://www.anthropic.com/engineering/multi-agent-research-system
- Codex Subagents：https://learn.chatgpt.com/docs/agent-configuration/subagents
- Codex Worktrees：https://learn.chatgpt.com/docs/environments/git-worktrees
- Codex Long-running work：https://learn.chatgpt.com/docs/long-running-work
- Cursor 2.0 博客（2025-10-29）：https://cursor.com/blog/2-0
- GitHub Agent HQ 博客（2025-10-28）：https://github.blog/news-insights/company-news/welcome-home-agents/
- Devin Agent Command Center：https://docs.devin.ai/desktop/agent-command-center
- Devin CLI Subagents：https://docs.devin.ai/cli/subagents
- Manus Wide Research：https://manus.im/docs/zh-cn/features/wide-research
- OpenAI Agents SDK handoffs：https://openai.github.io/openai-agents-python/handoffs/
- OpenAI Agents SDK releases（v0.28.0 2026-12-18、v1.0.0-alpha.7 2026-12-14）：https://github.com/openai/openai-agents-python/releases
- LangGraph Swarm release 0.1.0（2025-12-04）：https://github.com/langchain-ai/langgraph-swarm-py/releases/tag/langgraph-swarm%3D%3D0.1.0
- Microsoft Agent Framework 文档：https://learn.microsoft.com/en-us/agent-framework/overview/agent-framework-overview
- AutoGen → MAF 迁移指南：https://learn.microsoft.com/en-us/agent-framework/migration-guide/from-autogen/
- Vibe Kanban 关停公告（2026-04-10）：https://www.vibekanban.com/blog/shutdown

### 6.3 仓库

- anthropics/claude-code：https://github.com/anthropics/claude-code
- openai/codex：https://github.com/openai/codex
- openai/swarm：https://github.com/openai/swarm
- openai/openai-agents-python：https://github.com/openai/openai-agents-python
- langchain-ai/langgraph-swarm-py：https://github.com/langchain-ai/langgraph-swarm-py
- microsoft/autogen（archived）：https://github.com/microsoft/autogen
- microsoft/agent-framework：https://github.com/microsoft/agent-framework
- crewAIInc/crewAI：https://github.com/crewAIInc/crewAI
- ruvnet/ruflo（原 ruvnet/claude-flow）：https://github.com/ruvnet/ruflo
- gastownhall/gastown：https://github.com/gastownhall/gastown
- gastownhall/gascity：https://github.com/gastownhall/gascity
- OpenHands/OpenHands：https://github.com/OpenHands/OpenHands
- multica-ai/multica：https://github.com/multica-ai/multica
- mvschwarz/openrig：https://github.com/mvschwarz/openrig
- BloopAI/vibe-kanban：https://github.com/BloopAI/vibe-kanban
- smtg-ai/claude-squad：https://github.com/smtg-ai/claude-squad
- openai/symphony：https://github.com/openai/symphony
- ZaxbyHub/opencode-swarm：https://github.com/ZaxbyHub/opencode-swarm
- affaan-m/claude-swarm：https://github.com/affaan-m/claude-swarm
- Yeachan-Heo/oh-my-claudecode：https://github.com/Yeachan-Heo/oh-my-claudecode
- moby/swarmkit（Docker SwarmKit 脚注）：https://github.com/moby/swarmkit
- a2aproject/A2A：https://github.com/a2aproject/A2A
- getpaseo/paseo：https://github.com/getpaseo/paseo

### 6.4 Issue / PR（含状态说明）

**Claude Code（anthropics/claude-code）**

- #55586 重复 worker 10–151（2026-05-02；2026-08-25 stale bot `not_planned` 关闭，修复未确认）：https://github.com/anthropics/claude-code/issues/55586
- #33045 team agent `isolation:"worktree"` 被忽略（2026-03-11；2026-07-16 stale bot `not_planned` 关闭，v2.1.168 仍复现）：https://github.com/anthropics/claude-code/issues/33045
- #23669 per-teammate cwd/CLAUDE.md/MCP（2026-02-06，open）：https://github.com/anthropics/claude-code/issues/23669
- #26479 权限不继承（2026-02-18，open）：https://github.com/anthropics/claude-code/issues/26479
- #23620 lead 压缩后团队丢失（2026-02-06，open）：https://github.com/anthropics/claude-code/issues/23620
- #22239 任务认领竞态（2026-01-31；2026-02-04 duplicate 关闭）：https://github.com/anthropics/claude-code/issues/22239
- #64664 workflow/swarm 上下文/限流终止（2026-06-02；2026-07-06 stale bot `not_planned` 关闭）：https://github.com/anthropics/claude-code/issues/64664
- #61795 Kanban swarm 递归硬删除/7 项目目录丢失（2026-05-23；2026-05-27 duplicate 关闭，单案例）：https://github.com/anthropics/claude-code/issues/61795
- #76500 邮箱延迟 5–62 分钟/最终报告丢失（2026-07-10 关闭）：https://github.com/anthropics/claude-code/issues/76500
- #77300 后台事件不唤醒 idle teammate（2026-07-13，open）：https://github.com/anthropics/claude-code/issues/77300
- #88332 外部写 inbox 无 schema/锁协议（2026-08-20 关闭）：https://github.com/anthropics/claude-code/issues/88332
- #71709 完成后 agent 残留/tmux 命令展示（2026-06-26；2026-08-13 关闭）：https://github.com/anthropics/claude-code/issues/71709
- #72343 tmux/auto 模式非 TTY spawn 崩溃（2026-06-29 关闭）：https://github.com/anthropics/claude-code/issues/72343
- #77066 brew 升级后 tmux pane status 127（2026-07-13 关闭）：https://github.com/anthropics/claude-code/issues/77066
- #78234 plugin-scoped subagent 定义被忽略（2026-07-16 关闭）：https://github.com/anthropics/claude-code/issues/78234
- #82418 PermissionRequest hook 对 teammate 不触发（2026-07-29 关闭）：https://github.com/anthropics/claude-code/issues/82418
- #115486 workflow 运行中不能 nudge/queue/replan（2026-12-08，open）：https://github.com/anthropics/claude-code/issues/115486
- #16157 / #38335 用量快速耗尽讨论（open，非 Agent Teams 专属）：https://github.com/anthropics/claude-code/issues/16157 ; https://github.com/anthropics/claude-code/issues/38335
- PR #57880 社区提案 DAG/multi-tier/multi-head swarm-orchestrator（2026-05-10，open）：https://github.com/anthropics/claude-code/pull/57880

**Codex（openai/codex）**

- #9748 6 并发 subagent 耗尽 Pro 5 小时配额（2026-01-23；2026-02-02 关闭，个案）：https://github.com/openai/codex/issues/9748
- #15723 后台 subagent 完成不唤醒父 Agent（2026-03-25，open）：https://github.com/openai/codex/issues/15723
- PR #25112 持久化 subagent 生命周期状态（2026-05-29，closed）：https://github.com/openai/codex/pull/25112
- #31814 GPT-5.6 Sol 不能指定 subagent 模型（2026-07-09，closed）：https://github.com/openai/codex/issues/31814

**LangGraph Swarm（langchain-ai/langgraph-swarm-py）**

- #82 handoff 与普通工具并行丢结果/死循环（2025-06-11，open）：https://github.com/langchain-ai/langgraph-swarm-py/issues/82
- #85 升级后 `StateGraph.schema` 报错（2025-06-27，closed）：https://github.com/langchain-ai/langgraph-swarm-py/issues/85
- #23 `InvalidUpdateError("At key 'active_agent'")`（2025-03-06，closed）：https://github.com/langchain-ai/langgraph-swarm-py/issues/23
- #29 swarm 作为 subgraph 时 active agent 不被尊重（2025-03-14，closed）：https://github.com/langchain-ai/langgraph-swarm-py/issues/29

**OpenAI Agents SDK（openai/openai-agents-python）**

- #6215 handoff 后 MCP credential 不随当前 agent 变化（2026-11-24，closed）：https://github.com/openai/openai-agents-python/issues/6215
- PR #5954 跨 checkpoint/handoff 保留 native Python history（2026-11-13）：https://github.com/openai/openai-agents-python/pull/5954

**Ruflo（ruvnet/ruflo）**

- #662 `sessions has no column named swarm_name`（2025-08-16；2026-11-05 `completed` 关闭，维护者称 #701/#702 修复，未独立复现）：https://github.com/ruvnet/ruflo/issues/662
- PR #1828 “30-bug overhaul”（2026-05-07，open，43 评论）：https://github.com/ruvnet/ruflo/pull/1828
- #2286 冷启动 >60s/ONNX 初始化（2026-06-03）：https://github.com/ruvnet/ruflo/issues/2286
- #3154 冷缓存 npx 超时（2026-09-01，open）：https://github.com/ruvnet/ruflo/issues/3154
- #2969 打印版本后不退出（2026-08-11，open）：https://github.com/ruvnet/ruflo/issues/2969
- #927 V3 15-agent 并发 swarm（2026-01-04，closed）：https://github.com/ruvnet/ruflo/issues/927
- #108/#125 同日 not_planned 关闭（2026-11-05）：https://github.com/ruvnet/ruflo/issues/108 ; https://github.com/ruvnet/ruflo/issues/125

**Gas Town（gastownhall/gastown）**

- #503 `bd version` 校验 17+ session 超时阻塞（2026-01-14；2026-01-29 关闭）：https://github.com/gastownhall/gastown/issues/503
- #3538 Windows 不可用/tmux 硬依赖（2026-04-06；2026-05-01 关闭）：https://github.com/gastownhall/gastown/issues/3538
- #4179 brew 1.2.0/1.2.1 发布失败（2026-06-04，open）：https://github.com/gastownhall/gastown/issues/4179
- #4727 v1.2.1 与 beads schema 不兼容（2026-08-19，open）：https://github.com/gastownhall/gastown/issues/4727
- #4869 `gt compact` no-op / 22,582+ active wisps（2026-09-15，open）：https://github.com/gastownhall/gastown/issues/4869

**oh-my-claudecode（Yeachan-Heo/oh-my-claudecode）**

- #3873 非 git 目录状态根碎片化（2026-08-25；2026-08-27 关闭）：https://github.com/Yeachan-Heo/oh-my-claudecode/issues/3873
- #1390 原生 Windows 缺 tmux（2026-03-06；2026-03-09 关闭）：https://github.com/Yeachan-Heo/oh-my-claudecode/issues/1390
- #453 并发 subagent compaction error（2026-02-06；2026-02-08 关闭）：https://github.com/Yeachan-Heo/oh-my-claudecode/issues/453
- #5484 Simplification series（2026-12-14）：https://github.com/Yeachan-Heo/oh-my-claudecode/issues/5484
- PR #3588 worker startup acknowledgement durable（2026-07-29 关闭）：https://github.com/Yeachan-Heo/oh-my-claudecode/pull/3588
- PR #5329 enforce drain deadline for Git operations（2026-12-12，open）：https://github.com/Yeachan-Heo/oh-my-claudecode/pull/5329
- PR #5316 reconcile unmerged worker commits after restart（2026-12-10 关闭）：https://github.com/Yeachan-Heo/oh-my-claudecode/pull/5316
- PR #4479 native Windows worker supervisor（2026-10-21 关闭）：https://github.com/Yeachan-Heo/oh-my-claudecode/pull/4479
- PR #4836 Herdr multiplexer backend（2026-11-03 关闭）：https://github.com/Yeachan-Heo/oh-my-claudecode/pull/4836
- PR #5585 bump v5.11.0（2026-12-17 关闭）：https://github.com/Yeachan-Heo/oh-my-claudecode/pull/5585

### 6.5 社区评测 / 讨论

- HN “Lessons learned from running Claude Code swarms at scale”（2026-06-05，10 points，n=1 运营者）：https://news.ycombinator.com/item?id=48407998
- HN “Real-time dashboard for Claude Code agent teams”（2026-04-01，汇报美化/overly optimistic 讨论）：https://news.ycombinator.com/item?id=47602986
- HN Gas Town 讨论（2026-01-23，403 points/433 comments）：https://news.ycombinator.com/item?id=46734302
- Addy Osmani “Claude Code Swarms”（2026-02-05）：https://addyosmani.com/blog/claude-code-agent-teams/
- 生产事故调查实战复盘（2026-03-02，单例自述）：https://magarcia.io/using-claude-code-agent-teams-for-incident-investigation/
- 中文“Agent 蜂群模式（Swarm）解析”（2026-02-07）：https://juejin.cn/post/7603575399255949352
- npm 周下载代理（2026-12-12 至 2026-12-18）：https://api.npmjs.org/downloads/point/last-week/@getpaseo/cli （`@getpaseo/client` 155,729、`@getpaseo/cli` 62,063、`ruflo` 55,895、`oh-my-claude-sisyphus` 13,917、`@openrig/cli` 7,942、`vibe-kanban` 6,361、`openai-agents` 1,361、`claude-swarm` 28；含 CI/镜像/自动更新，不能推出留存/付费）

---

## 7. 决策摘要（一页）

- **做什么**：把 Paseo `/swarm` 升级为 **LiveSwarm v2**——可恢复、可预算、可验证、可介入的编码 Agent 主从团队运行时；以 coordinator + worker + 独立 verifier + monitor 为主线，保留对话内入口、跨 provider、board/mention graph、移动端审批。
- **先做什么（P0）**：① 持久化/恢复（`SwarmStore`：`events.jsonl` + `snapshot.json` + `snapshot.prev.json`，原子写/单写者/schemaVersion/GC）；② 跨重启幂等（稳定 runId/memberId/generation、复用并持久化现有 idempotencyKey、label 对账）；③ usage 采集与预算/配额（`turn()` 返回 usage、`AgentUsage`/`providers.listUsage` 能力门控、超限暂停/通知）；④ 同仓库成员能力/权限快照（readOnly/permissionMode/tools/MCP，verifier 只读；跨仓库 P1）；⑤ 证据化 verifier（结构化 verdict/证据、branch 可见性、revision 绑定、跨 provider/模型可配、人工仲裁/超时）；⑥ board 治理与最小安全护栏（分页/限长/trust/taint/路径白名单/删除审批/备份）；⑦ 基础 needs-me 收件箱（面板/移动端审批/回复）；⑧ 明确 0-worker 产品语义并补测试。
- **不要做什么**：不要把去中心 peer mesh/handoff 当 v1 默认底座；不要直接嵌入 Ruflo；不要复刻 Claude Teams 的 tmux/inbox 文件协议；不要先做另一个 Kanban/工作台；不要引入 Raft/Docker SwarmKit 或先上 SQLite；不要默认嵌套团队/lead 转移；不要把 Wide Research 混入主从团队默认；不要用“最大 Agent 数”做卖点。
- **如何证明**：Phase 0–3 约 19–31 人日（1 人假设、未实测粗估）；验收覆盖 reload/重启 10 次不丢状态/不重复 spawn、崩溃注入重放、同 key 重放 20 次、预算超限暂停、verifier 无证据不能签收、worker branch diff 可见、跨 provider 只读/能力降级、1000 posts 分页、旧 `run.json`/旧工具兼容；编码成本/质量基准（单 Agent vs 2/4/8 workers）在 P1/P2 补做，在此之前“省时/省钱”只写“待验证”。
- **必须保留的不确定性**：Paseo 运行时恢复/verifier branch 可见性未实测；0-worker 语义待产品确认；编码基准缺失；安全/prompt injection 仅设计未实现；真实留存/付费/失败率未获取；闭源产品反馈/Kimi 未评；平台分布是假设；B 的工期估算未实测。
