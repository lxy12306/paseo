# Agent 与人类协同：市场、协议、失败案例与 Paseo 落地方案调研报告

- 工作流：ff2734ef-5cb0-4e34-b945-4f7791273564
- 主题：agent 与人类协同（request.json：topic=「agent与人类协同」，comment=「agent 怎么和人类协同」）
- 检索与核验日：2026-12-19（UTC；三方统一口径）
- 输入：research_a.md / research_b.md / research_c.md（三轮交叉验证终稿）、relay.md、consensus.json（round=3, done=true）、proposal_a.md、proposal_b.md
- 性质：桌面公开调研 + 多轮中继交锋 + 两份独立方案合并；只读核查，未改项目文件或 Git 状态，未派生其他 Agent。

---

## 执行摘要

**一句话结论**：Agent 与人类协同的工程重心，不是给 agent 增加更多交互入口，而是把「人什么时候必须做决定、决定什么、决定如何生效、失败如何恢复」做成可靠、低成本、可审计的**人类决策吞吐系统**。

**给 Paseo 的核心建议**：

1. **定位**：在 Paseo daemon 中增加「人类决策层（Human Decision Layer）」——统一 pending decision、注意力状态机、可靠通知、批量评审与审计；不重做 agent、不重做云沙箱、不重做 Slack。
2. **P0 范围**：Durable Pending Decision 引擎 + Attention 状态机与可靠通知 + 决策队列/批量评审/风险摘要 + 单 provider adapter 与实际边界行为回归矩阵。目标函数是「人类决策吞吐」，注意力路由与降低单次评审成本同级 P0。
3. **交付次序（tie-break）**：若只能二选一，先做 durable pending decision + 审计；批量 diff review/风险摘要作为第一个降本功能。三方共识为「单 provider 引擎先行，canonical 最小公共语义与统一 UI/状态机从第一天起设计，Phase 1 用指标决定是否扩大统一」。
4. **技术基线**：canonical 模型对齐 ACP RequestPermissionRequest 字段集 + 本地加固（raw_input/raw_output 解析失败显式标记，不照抄 ACP#1979 的静默默认）；审批状态机采纳 OpenAI Agents SDK 服务端契约（reviewer 身份从会话取、决策与 run 绑定、防 replay、幂等 key、审批内容按不可信展示处理）；取消/晚到应答采用 ACP 三条规则 + 显式定义再取消/再应答幂等语义（A2A#2358 教训）。
5. **能力分层**：用 capability flags 标明 provider 差异；运行中纠偏分层承诺（ACP 只保证投递、steering 效果由 agent 定义；A2A/CLI 降级为排队到下一决策点）；P0 不承诺 Cursor 式 in-stack steering。
6. **明确不做/后置**：P0 不做完整团队聊天、wiki/drive、云沙箱、跨组织 RBAC、自动合并/自动部署、首发 auto-review 模型；团队任务/工件、聊天入口优先 P1/插件。

**关键量化依据（均带边界）**：dotnet/runtime 十个月实测（2026-03-23）显示 878 个 Copilot Coding Agent PR、535 merged、成功率 67.9%；52.3% 的 CCA PR 需非作者推 commit（人类 PR 10.3%）；merged CCA PR 平均 16.5 条评论 vs 人类 12.4；9 个 PR 制造 5–9 小时评审负债。该数据非随机分配、未量化 compute/CI、首月 41.7% 为无脚手架基线，67.9% 不可外推。

---

## 1. 调研主题、范围与检索方法

### 1.1 主题与问题

- 主题：agent 与人类协同；核心问题：agent 怎么和人类协同。
- 拆解为三条调研线：
  - **A（产品与工作流）**：市面产品形态、入口、审批/注意力/团队协作能力、Paseo 缺口与机会。
  - **B（协议与架构）**：MCP / ACP / A2A / LangGraph / Codex CLI / Claude Code 的数据模型、状态机、扩展机制、兼容与接入成本。
  - **C（社区与失败案例）**：高赞 Issue、事故、HITL 工程坑、升级/维护风险、真实团队采用数据。

### 1.2 范围与时间窗

- 覆盖：coding agent 控制面/远程协作、团队聊天中的 agent、共享任务/工件、HITL 基础设施、相关协议与 SDK；非 coding 仅作相邻案例（Fin.ai 客服 handoff）。
- 时间窗：检索与状态复核统一为 2026-12-19 UTC；历史 Issue/Release 以页面/API 日期为准。
- 未覆盖/局限：Windsurf 未覆盖；无 hands-on 互操作测试、无真实团队访谈；部分来源为厂商自述或标题级证据（详见第 3 节证据分级）。

### 1.3 检索方法

- GitHub REST/搜索 API：仓库元数据、Issue/PR 状态与 state_reason、releases、搜索 total_count。
- 官方文档/源码原文抓取：docs 站点、raw.githubusercontent.com、schema 文件、config reference、release notes、changelog。
- npm registry API：postmark-mcp 版本与 unpublished 时间。
- HN Algolia / HN 帖子、第三方博客（dotnet/runtime、Answer.AI、GitHub Blog）。
- 多轮交锋：三轮 relay 汇总，N1–N10 分歧逐项统一；两份独立方案（proposal_a / proposal_b）再合并。

### 1.4 证据分级（本报告统一口径）

- **强**：源码/规范/schema 原文、GitHub/npm API 可复核状态、官方 config reference、双人/双工具验证的 HEAD/API 结果。
- **中**：厂商官方文档/公告/Changelog 的行为描述（未实测）；第三方大样本纵向数据（有选择偏差）；厂商自述采用数字。
- **弱/待核实**：单方指控、标题级/报道级、报告者口径、交易细节、未独立打开的转引。

---

## 2. 市面现有功能对比表

> 说明：日期为证据日期或检索日（2026-12-19）；「实现方式」指可核对的机制，不等于体验可靠性。厂商文档/Changelog 属厂商自述，社区 Issue 属用户反馈。

| 产品/协议                            | 关键功能                                                                                                                                                | 实现方式                                                                                                                                                                                                                                                                             | 证据链接（日期）                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code                          | Remote Control/cloud sessions/share link/agent view/agent teams/projects；permission modes + allow/ask/deny 规则 + hooks；审批附 note；auto mode 分类器 | 本地或 cloud session；权限模式 manual/acceptEdits/plan/dontAsk/bypass/auto；规则 deny→ask→allow 首匹配；PreToolUse hook 可返回 allow/deny/ask；运行中可排队消息；v2.1.283+ auto mode 为交互会话起始默认                                                                              | https://code.claude.com/docs/en/permissions ；https://code.claude.com/docs/en/remote-control ；https://code.claude.com/docs/en/agents ；https://docs.claude.com/en/docs/claude-code/permission-modes.md （2026-12-17/18/19）                                                                                                       |
| GitHub Copilot                       | 跨 GitHub.com/Mobile、Copilot app、IDE、CLI 的 session；Slack Code channel；remote control 处理权限/问题/plan；Agent Merge；Copilot code review         | cloud sandbox/Actions runner；Slack 共享上下文用 app identity 建 PR（规则集可能多要 1 个 approval）；仅对全部 repo 有 write 权限者可触发/steer；code review 2026-06-01 起消耗 Actions minutes                                                                                        | https://docs.github.com/en/copilot/concepts/copilot-surfaces/copilot-on-github ；https://docs.github.com/en/copilot/how-tos/copilot-integrations/integrate-cloud-agent-with-slack ；https://github.blog/changelog/2026-04-27-github-copilot-code-review-will-start-consuming-github-actions-minutes-on-june-1-2026/ （2026-12-19） |
| Cursor / Grok Build                  | 2026-12-07 起 Cloud Agents 默认 multiplayer teamwork/steering；Slack/Teams @Build、GitHub PR @cursor；teammates 可加 context/steer；线程内权限          | 共享 surface 用 team-owned service account；按 steering 用户 auth/attribution/billing 计费；同 team+repo access 才可 view/steer；个人 secrets/files/skills 不加载；in-stack steering 为封闭栈能力                                                                                    | https://cursor.com/changelog/multiplayer-slack （2026-12-07）；https://cursor.com/ （2026-12-19）                                                                                                                                                                                                                                  |
| HumanLayer                           | Tasks 聚合 sessions/artifacts/worktrees；multiplayer prompting；artifact 评论驱动修订；@mention；组织级默认 task permission                             | 本地/cloud daemon + desktop/web/phone；2026-11-04 并入 Factory；Cloud 按 release notes 0.203.0（2026-11-22）关闭，转 Factory/开源自托管；当前稳定分发在 homebrew-humanlayer（riptide/electron v0.203.1，2026-11-23）                                                                 | https://factory.com/news/humanlayer （2026-11-04）；https://docs.humanlayer.com/release-notes （2026-11-22）；https://github.com/humanlayer/homebrew-humanlayer/releases （2026-11-23）                                                                                                                                            |
| Paradev                              | 并行 worktree；diff 选行给 agent 反馈；in-app browser Design mode；automations；手机 review/merge                                                       | 本地/cloud/remote；Slack/Linear/Sentry/webhook 触发 automation（Pro）；desktop/mobile/web/CLI/SDK/MCP                                                                                                                                                                                | https://github.com/ParadevAI/Paradev （2026-12-19）                                                                                                                                                                                                                                                                                |
| OpenHands                            | Agent Canvas 自托管控制中心；多 backend；Slack/GitHub/Linear automations；confirmation policy                                                           | AlwaysConfirm / NeverConfirm / ConfirmRisky(threshold, confirm_unknown)；拒绝带原因；V1 主仓库为 TS 前端，Python SDK 在 software-agent-sdk，agent-server 源码未公开（F08 文档记录 API 契约）                                                                                         | https://github.com/OpenHands/OpenHands ；https://github.com/OpenHands/software-agent-sdk ；https://docs.openhands.dev/sdk/guides/security （2026-12-19）                                                                                                                                                                           |
| Claude Tag                           | Slack channel/thread/DM 里 @Claude；channel 内 exchange 可见；checklist；ephemeral sandbox；channel memory                                              | 仅 Team/Enterprise 第一方服务；admin 管连接器/使用人/spend limit；按 usage balance 计费；Slack 用户不必有 Claude seat                                                                                                                                                                | https://claude.com/docs/claude-tag/overview （2026-12-15）                                                                                                                                                                                                                                                                         |
| Switch / AgentConnect / agentes.chat | 聊天中的 agent 同事/workspace 成员；角色、owner、预算、approval card；统一 inbox；tasks/wiki；agent 互调                                                | Switch channel-as-room + connectors/权限/self-host；AgentConnect 多 IM/issue tracker + self-host；agentes.chat 自托管 Slack 替代 + approval card + tasks/wiki + PR #2540 exchange composer                                                                                           | https://github.com/sandbox-quantum/switch ；https://github.com/agentconnect-md/agentconnect ；https://github.com/agentes-chat/agentes-chat （2026-12-19）                                                                                                                                                                          |
| Devin                                | Slack/Teams 线程 tag；web workspace 看 shell/IDE/browser 并接管；CLI /handoff 到 cloud；draft PR                                                        | cloud + local CLI；Linear/Jira/Slack/Teams 入口；权限/审批细节 intro 未展开                                                                                                                                                                                                          | https://docs.devin.ai/get-started/devin-intro （2026-12-19）                                                                                                                                                                                                                                                                       |
| LangGraph + Agent Inbox              | interrupt() 暂停并保存状态；Command(resume) 恢复；checkpointer；response_schema；Inbox accept/edit/respond/ignore                                       | 节点内首次 interrupt 抛 GraphInterrupt；恢复从节点开头重放（types.py L976–991 原文）；依赖 checkpointer；并行/子图中断有历史 bug（#6626 已 completed 2026-01-12；#5409 升级破坏先例）                                                                                                | https://github.com/langchain-ai/langgraph/blob/main/libs/langgraph/langgraph/types.py ；https://docs.langchain.com/oss/python/langgraph/interrupts ；https://github.com/langchain-ai/agent-inbox （2026-12-19）                                                                                                                    |
| OpenAI Agents SDK                    | tool needs_approval；审批 run-wide；RunState 序列化/长时审批/崩溃恢复                                                                                   | 文档明确：批准≠exactly-once；RunState 快照不认证 reviewer；需服务端存储/authz/防 replay/idempotency key；工具名与参数按 untrusted display content 处理                                                                                                                               | https://openai.github.io/openai-agents-python/human_in_the_loop/ （2026-12-19）                                                                                                                                                                                                                                                    |
| Codex CLI                            | AskForApproval；Guardian 风险分级；auto_review；approval presets；untrusted 策略退役                                                                    | CLI 默认 approvals_reviewer=user；desktop 默认 auto_review（可被设置/workspace policy 覆盖）；untrusted 2026-08-20 PR #39630 退役：旧配置报错、删配置落到 on-request、trust_level="untrusted" 保留严格但有附加代价                                                                   | https://developers.openai.com/codex/config-reference ；https://github.com/openai/codex/pull/39630 ；https://developers.openai.com/codex/agent-approvals-security （2026-12-19）                                                                                                                                                    |
| Cline                                | Plan/Act、Auto Approve、YOLO、Checkpoints、Cloud Agents/Kanban/Agent Teams 文档入口                                                                     | Auto Approve 按 tool call 判定；模型标记 requires_approval；YOLO 关闭全部确认；已知边界 bug：MCP 默认静默放行（#15817）、开关 OFF 仍执行（#10499）、全局覆盖局部（#15645）                                                                                                           | https://docs.cline.bot/features/auto-approve ；https://github.com/cline/cline/issues/15817 、/10499 、/15645 （2026-12-19）                                                                                                                                                                                                        |
| MCP                                  | elicitation/create：form/url；accept/decline/cancel；能力协商                                                                                           | 2025-06-18 引入 elicitation；2026-07-28 分 form/url mode；MUST 展示哪个 server、可 decline/cancel、敏感信息走 URL mode；协议层无 server 身份/签名/provenance；#3589 指出 accept 不证明人类确认                                                                                       | https://modelcontextprotocol.io/specification/2025-06-18/client/elicitation ；https://github.com/modelcontextprotocol/modelcontextprotocol/issues/3589 ；#630 （2026-12-19）                                                                                                                                                       |
| ACP（Agent Client Protocol）         | request_permission 结构化选项；elicitation；plan_update；subagents；运行中投递 prompt                                                                   | JSON-RPC 双向；options allow/reject × once/always + selected/cancelled outcome；选择≠批准；取消/晚到应答规范文本；prompt-lifecycle 定义运行中 held prompt（有序、不得拒绝），steering 效果由 agent 定义；#1979：raw_input/raw_output 的 DefaultOnError 写进导出 schema，静默丢失风险 | https://agentclientprotocol.com/protocol/v2/tool-calls ；https://raw.githubusercontent.com/agentclientprotocol/agent-client-protocol/main/docs/protocol/v2/prompt-lifecycle.mdx ；https://github.com/agentclientprotocol/agent-client-protocol/issues/1979 （2026-12-19）                                                          |
| A2A                                  | Task 状态 input-required/auth-required；同 taskId follow-up；审批链向上委托；poll/SSE/webhook 三通道                                                    | v1.0.0 2026-03-12/v1.0.1 2026-05-28；运行中 steering 未定义（#2125 扩展提案，TSC 刻意不入核心）；已取消任务再 Cancel 的返回在规范与 a2a-go/a2a-rs/a2a-python 间矛盾（#2358）                                                                                                         | https://a2a-protocol.org ；https://github.com/a2aproject/A2A/issues/2125 、/2358 （2026-12-19）                                                                                                                                                                                                                                    |
| Fin.ai（原 Intercom Fin）            | 客服 AI→人工 handoff，带完整客户上下文转人工；支持多 helpdesk                                                                                           | 厂商官网自述 12,000+ 客户、平均 76% resolution（部分 >85%）；审批/接管控制、价格未核实                                                                                                                                                                                               | https://fin.ai/ （2026-12-19，厂商自述）                                                                                                                                                                                                                                                                                           |
| Paseo（现状）                        | 多 agent 并行/worktree；agent 可建 worktree、启动其他 agent、互相通信；desktop/mobile/web/CLI 同一 daemon；插件可答权限；E2EE relay                     | daemon 语义权限（workspace.read/write/manage 等）；provider 自身权限桥接；已知问题：#7820/#3941/#4841/#2622 open；#8430 not_planned；#7104 completed 但主 PR #6510 未合并                                                                                                            | https://github.com/getpaseo/paseo ；https://github.com/getpaseo/paseo/issues/8430 、/7104 、/7820 、/3941 、/4841 、/2622 （2026-12-19）                                                                                                                                                                                           |

**对比要点**：

- 头部产品能力供给收敛到「任务/工件 + 审批策略 + 注意力路由 + 可介入共享执行」，但反例仍多：Aider（纯终端结对，#649 supervised mode reopened）、OpenAI Agents SDK（纯原语）、LangGraph（框架）、Cline Desktop（#15382 缺 Plan/Act 与 Auto Approve 控件）。
- 能力供给/默认值收敛 ≠ 体验收敛：Claude Code v2.1.283+ auto mode 默认、Codex desktop 默认 auto_review 是供给侧；用户侧边界 bug 仍 open（Cline #10499/#15645/#15817、claude-code #28240/#30519/#36168、codex #13476）。
- 协议覆盖度 ≠ 保真度 ≠ 实现可靠性：ACP 结构覆盖度高但有 #1979 schema 保真缺口；A2A 有 #2125/#2358 规范缺口；两者均无公开 conformance suite，实现可靠性未评。

---

## 3. 多轮交锋与争议结论

### 3.1 已证实（三方收敛，可作为事实引用）

1. **工程原语收敛为六类**：操作审批、信息征集、计划确认、排队/运行中消息、状态可见性、无人值守路径；协议派（MCP/ACP/A2A）建模为一等状态，框架派（LangGraph/MAF）为中断+检查点，产品派（Codex/Claude Code）为策略层（规则/模式/hook/分类器）。
2. **审批能力供给收敛、体验未收敛**：Claude Code/Codex/Cline/OpenHands 均提供策略+自动审查+异常人工；Claude Code v2.1.283+ 交互会话默认 auto mode；Codex CLI 默认 user、desktop 默认 auto_review（config reference 2026-12-19）。但边界实现仍回归：Cline #10499/#15645/#15817、claude-code #28240/#30519/#36168、codex #13476 均 open；Aider #649 reopened。
3. **Codex untrusted 退役**：PR #39630（merged 2026-08-20）移除 untrusted；显式旧配置报错失败（非静默）；删配置不迁移落到 on-request；可用 trust_level="untrusted" 保留严格，但有三附加代价（禁用项目本地配置、显式 on-request 覆盖 project-derived policy、managed allowed_approval_policies 须含 untrusted）。统一结论：破坏性迁移 + 可选严格路径 + 文档依赖的弱化路径。
4. **LangGraph 节点重放是模型属性**：types.py L976–991 原文说明恢复从节点开头重跑所有逻辑；需节点级+工具级双层幂等。OpenAI Agents SDK 文档明确批准≠exactly-once、RunState 无认证、需服务端 authz/防 replay/idempotency key/untrusted display content。
5. **ACP#1979 是 schema 层保真缺口**：v1.6.0 源码 raw_input/raw_output 使用 DefaultOnError，schemars 导出 x-deserialize-default-on-error；权限 subject 复用 ToolCallUpdate，审批 UI 无法区分「未提供」与「解析失败」；issue open、未修复（2026-12-19）；Rust 参考实现是忠实实现。
6. **A2A 规范缺口**：#2125 运行中 steering 未定义（原文 "Sending a message to a running task is currently undefined for interop"；TSC 刻意不入核心）；#2358 已取消任务再 Cancel 的返回在规范与 a2a-go/a2a-rs/a2a-python 间矛盾；a2a-rs#195 为转引。ACP 只定义运行中投递（held/有序/不得拒绝），不定义 steering 效果。
7. **MCP 信任边界**：elicitation MUST 只做交互层知情同意；协议层 server identity/provenance/签名未解（SEP-1913、#3639 均 open 提案）；#3589（open 2026-11-25）指出 accept 只证明 client 发消息、不证明人类确认。postmark-mcp：包存在、16 个版本、2025-09-25 全量 unpublished = npm registry 级证据；BCC payload 细节 = 报道级。
8. **HumanLayer 两条分发线**：主 repo releases 是旧 CodeLayer nightly（最新 2026-02-27）；当前稳定线在 humanlayer/homebrew-humanlayer（riptide-v0.203.1 / humanlayer-electron-v0.203.1，2026-11-23；CLI v0.40.7，2026-11-14）；官网 HEAD 302 → riptide-v0.203.1（2026-12-19 双验证）；2026-11-04 并入 Factory，Cloud 按 0.203.0 关闭；准确表述「活跃但转型中」。
9. **Paseo issue 状态**：#8430 state=closed、state_reason=not_planned、labels=[needs-more-info, triaged]、2026-11-15；#7104 state_reason=completed（2026-12-06）、labels 含 needs-more-info、主 PR #6510 未合并；#7820/#3941/#4841/#2622 open，关联 PR #8663/#12087/#8415/#9266 open。结论：修复在进行、落地未验证。
10. **AutoGen 归档**：最后 push 2026-11-12（pushed_at）、归档 2026-11-20（banner）、archived=true（2026-12-19）；继任 MAF 有 HITL ADR-0006，但 LTS 是厂商承诺、与 MCP 2026-07-28 locked elicitation 互操作未评。
11. **评审容量是独立约束**：dotnet/runtime 报告（2026-03-23，全文抓取）：878 CCA PR、535 merged、67.9%；52.3% 需非作者推 commit（人类 10.3%）；merged CCA PR 平均 16.5 评论 vs 12.4；9 PR→5–9 小时评审负债；284 评论者中 top10 占 61%、top2 占 36%。边界：非随机、compute/CI 未量化、65.7% 新增行是测试代码、首月 41.7% 为无脚手架基线、67.9% 不外推。
12. **Copilot code review 质量/控制/成本**：GitHub Blog 实际发布日 2026-07-10（A 已更正）：共享 CLI 工具让 review 成本升、有用评论降，重写 reviewer 指令后平均成本降约 20%；Actions minutes changelog 2026-04-27 正文确认 2026-06-01 起消耗 Actions minutes；Discussion #169148 日期 2025-08-07、内容标题级（无法关闭他人触发的 review）。

### 3.2 存在分歧或需取舍（已收敛为表述，但优先级/边界有保留）

1. **N6 优先级**：目标函数已统一为「人类决策吞吐」——注意力路由与降低单次评审成本同级 P0；交付顺序为单 provider 引擎先行、canonical 最小语义/统一 UI 从第一天起。**残余**：若只能二选一，A 主张先 durable pending decision + 审计、批量 review 作第一个降本功能；C 保留优先级未定但接受以四指标（time-to-unblock、边界回归率、评审吞吐、审批语义一致性）+ conformance harness 裁决。该残余不阻塞，本报告采用 A 的 tie-break，并保留指标推翻排序的空间。
2. **跨 provider 统一的节奏**：A 原主张先统一 pending decision/注意力；B/C 主张单 provider 先行、adapter 面晚收敛。三方收敛为「canonical 模型早定 + 单 provider 引擎先行 + 跨 provider 完整统一推迟到 Phase 1 指标判定」，取舍理由：provider 审批面根本不同构（Claude hooks 不能挂起等人、Codex app-server 私有事件、仅 ACP 有开放契约），全量统一成本 O(provider × 版本变更率)。
3. **运行中纠偏的可达成性**：Cursor 2026-12-07 multiplayer steering 是封闭栈能力；A 接受 B 的提醒——开放协议下 ACP 只定义投递、效果由 agent 定义；A2A 运行中 steering 未定义；Claude Code/Codex CLI 无投递面。因此 Paseo 近期只能做 capability 声明 + 降级排队，不能承诺同等体验。此点已收敛，但需在 roadmap 中明确区分「竞争门槛」与「可达成路径」。
4. **MAF 的定位**：MAF 是 AutoGen 官方继任、HITL 有 ADR-0006；但 production-ready/LTS 是厂商承诺，R6 框架寿命风险同样适用，且 ADR 引用 draft 版 MCP elicitation，与 locked 版互操作未评。推荐 MAF 时必须同条标注缺口。
5. **Devin 2026 可靠性**：明确无法收敛——仅 2025-01 Devin 1.x 的 Answer.AI 评测（20 任务 14 失败），2026 独立评测缺失，不得外推。

### 3.3 待核实 / 未评（不得写成结论）

| 项                                                                                          | 状态            | 说明                                                             |
| ------------------------------------------------------------------------------------------- | --------------- | ---------------------------------------------------------------- |
| A2A Linux Foundation 治理归属                                                               | 未核实          | 仓库文本仅见 tiered promotion process                            |
| OpenHands agent-server 源码                                                                 | 未核实          | org 公开列表无该仓库；API 契约有 software-agent-sdk F08 文档佐证 |
| MAF↔MCP 2026-07-28 locked elicitation 互操作                                                | 未评            | ADR-0006 引用 draft 版                                           |
| ACP/A2A 实现可靠性（系统性）                                                                | 未评            | 无公开 conformance suite；#1979/#2358 只是个别证据点             |
| Devin 2026 独立评测                                                                         | 无法收敛        | 仅 2025-01 数据                                                  |
| Replit 删库细节                                                                             | 单方/无官方复盘 | Lemkin 单方指控；只使用社区红线共识（不接生产库写权限等）        |
| postmark BCC payload 细节                                                                   | 报道级          | npm registry 仅证明包存在/版本/撤下；The Register 反爬           |
| Cursor/Replit/Grok Build 交易细节                                                           | 标题级          | 仅 TechCrunch 标题；产品行为由 Cursor changelog 核实             |
| HumanLayer legacy-final tag、CodeLayer→riptide 改名、0.203.1 是否最后独立版、Factory 时间表 | 未核实          | 不推测改名历史                                                   |
| Fin.ai 12,000 客户/76%、审批/接管控制、价格                                                 | 厂商自述/未核实 | 仅作相邻案例                                                     |
| AgentConnect/agentes.chat 采用与留存                                                        | 无公开数据      | 早期项目，stars≠采用                                             |
| 价格/套餐/地区/数据驻留                                                                     | 未核对          | 只记录入口                                                       |
| Paseo 关联 PR 合并/发布                                                                     | 未验证          | #8663/#12087/#8415/#9266 仍 open                                 |
| #30519「30+ open/官方仅一条评论」                                                           | 报告者口径      | 引用链 4 条已核实（2 completed、1 duplicate、1 open）            |
| 无 hands-on 互操作测试、无真实团队访谈                                                      | 三方共同局限    | 所有结论基于桌面调研与公开数据                                   |
| N6 四指标与 conformance harness                                                             | 提案/验证路径   | 不是已测事实                                                     |

**N1–N10 最终落点速览**：N1 已收敛（CLI user / desktop auto_review）；N2 已收敛（两条分发线）；N3 已收敛（A2A steering 未定义/取消矛盾；ACP 只定义投递）；N4 已收敛（ACP#1979 schema 层）；N5 已收敛（#8430 not_planned；#7104 completed 但 PR 未合并）；N6 部分收敛（目标/顺序已定，tie-break + 指标验证）；N7 已收敛（结论为未解：协议层身份未解，accept≠人类确认）；N8 无法收敛；N9 未核实/未评；N10 已收敛（push 11-12，归档 11-20）。

---

## 4. 推荐方案：Paseo「人类决策吞吐」引擎

> 本节合并 proposal_a.md 与 proposal_b.md，并给出取舍理由。方案判断属建议，不混同为已核实事实。

### 4.1 两份草案的一致点

1. **定位一致**：在 Paseo daemon 增加人类决策层（durable pending decision + 注意力 + 可靠通知 + 审计 + 批量评审），做 local-first、多 provider、跨设备的 human control plane；不重做 agent/云沙箱/Slack。
2. **目标函数一致**：人类决策吞吐；注意力路由与降低单次评审成本同级 P0；不是「更多通知」。
3. **P0 内容一致**：Durable Pending Decision、Attention 状态机 + 可靠通知、决策队列/批量评审/风险摘要、单 provider adapter + 实际边界行为回归矩阵。
4. **技术契约一致**：canonical 模型对齐 ACP RequestPermissionRequest 字段集 + 本地加固（raw_input/raw_output 解析失败显式标记）；OpenAI Agents SDK 服务端契约（reviewer 身份从会话取、决策与 run 绑定、防 replay、幂等 key、untrusted display content）；取消/晚到应答 ACP 三条规则 + 显式再取消/再应答幂等语义。
5. **实现顺序一致**：单 provider 引擎先行；canonical 最小语义与统一 UI/状态机从第一天起设计；跨 provider 完整统一推迟到 Phase 1 指标判定；capability flags 暴露差异，不支持能力降级为 queue/只读。
6. **运行中纠偏一致**：分层承诺（ACP 投递 + capability steering；A2A/CLI 排队到下一决策点）；不承诺 Cursor 式 in-stack steering。
7. **范围边界一致**：团队任务/工件、评论/@mention、聊天入口 P1/插件；AutoGen 一票否决；不首发 auto-review 模型；不重做聊天/工单/云沙箱。

### 4.2 两份草案的分歧点与取舍

| 分歧点              | proposal_a                                                                                           | proposal_b                                                                                      | 取舍与理由                                                                                                                                                                                                                         |
| ------------------- | ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 用户优先级表述      | P0 多 agent 个人开发者/技术负责人；P1 小团队；P2 非开发/运维                                         | P1 个人开发者；P2 3–20 人小团队；P3 自托管/受监管                                               | 实质一致：先个人开发者（痛点最直接、Paseo 现有资产匹配），小团队 P1 早期，自托管作为差异化；非开发团队 P2/插件                                                                                                                     |
| P0 交付粒度         | P0-1..P0-4 并列，含团队 P1 早期                                                                      | F1 durable 最优先（tie-break），F2/F3 同 Phase 1                                                | 合并：Phase 0 同时交付 F1+F2+F3 最小闭环；若只能二选一按 A tie-break 先 durable pending decision + 审计；批量 review 作第一个降本功能                                                                                              |
| 初始阈值            | 故障注入 0 丢失/0 重复；prompts/task 降 ≥30%；time-to-unblock 降 ≥30%；turnaround 降 ≥20%；审计 100% | time-to-unblock P50 < 2 分钟；单决策时间降 ≥50%；跨端展示差异 = 0；0 known-silent；评审吞吐目标 | 合并为提案阈值（需 pilot 校准）：可靠性 0 丢失/0 重复有效响应；语义一致性 0 差异；prompts/task -30%、time-to-unblock -30%、review turnaround -20% 作为 Phase 0/1 目标；B 的 P50<2min、单决策 -50% 作为 pilot 假设；先测 2–4 周基线 |
| MCP 信任层位置      | 在 elicitation/审批 UI 中提示 server 身份与来源风险；不单列大模块                                    | 单列 F7 MCP 信任层（P2）                                                                        | 合并：P0/P1 在 elicitation UI 做最小展示（哪个 server、可 decline/cancel、URL mode 域名同意）；完整 provenance/签名校验与 registry 检查作为 P1/P2 信任层，因为协议层身份未解（#630/#3589）                                         |
| agent reviewer 控制 | 列为 Copilot 案例与机会                                                                              | 单列 F8（P2）                                                                                   | 合并：P2 独立控制面（触发/范围/成本开关）；P0 仅保留「评审负载可见」与审计字段，避免范围蔓延                                                                                                                                       |
| 框架/MAF 表述       | MAF 降级为候选，未评互操作                                                                           | 接受 LangGraph/MAF 技术建议并标注缺口                                                           | 合并：Paseo 核心不依赖外部编排框架；若自研编排，LangGraph 需双层幂等；MAF 仅作候选并标厂商承诺/互操作未评；AutoGen 禁用                                                                                                            |
| 里程碑命名          | Phase 0/1/2                                                                                          | Phase 1/2/3                                                                                     | 统一为本报告 Phase 0（MVP）/Phase 1（扩展与团队早期）/Phase 2（生态与治理）                                                                                                                                                        |

### 4.3 推荐方案总体架构与模块

**架构**：provider adapter → canonical Decision → daemon 持久化/权限/审计 → Attention 状态机 → 通知/客户端队列 → 用户决策 → adapter 回传 → 审计与状态更新。

**涉及模块/接口/数据**：

1. **Decision Service（daemon）**
   - 数据：Decision（id、hostId、workspaceId、agentId、sessionId、runId、provider、providerRequestId、kind、title/summary/subject/args/actionHash、risk{level,reasons,source}、options[{id,kind,label,scopePreview}]、parseStatus{ok|failed|missing}、status、decision{optionId,note,decidedBy,decidedAt,source,idempotencyKey}、createdAt/updatedAt/expiresAt、version、auditRef）。
   - 接口（语义层）：创建/更新 pending decision、listPending、respond(decisionId, optionId, note)、cancel(requestId)、subscribe、getCapabilities、health。
   - 状态机：pending → approved/rejected → routed/executed；或 expired/cancelled/superseded；多端同时响应只接受第一个有效决策，其余返回 already_decided。
   - 服务端校验：reviewer 身份从已认证 session/credential 取；决策与 run/workspace 绑定；原子 owner-check transition；幂等 key；防 replay；外部副作用工具要求稳定 idempotency key（provider 支持时传递/记录）；审计 append-only。
2. **Provider Adapter 层**
   - 接口：Capabilities（permissions: structured|hook|none；elicitation: form|url|none；planApproval；liveSteer: native|delivery-only|none；cancel；lateResponse: defined|unknown；idempotency: supported|caller-managed；version）。
   - 首批：Phase 0 选一个程序化表面最稳定的 provider（Codex app-server 或 Claude Code hooks/SDK，按事件稳定/可响应/用户量做 1 周 spike 决定）；Phase 1 第二 adapter + ACP agent。
   - 本地加固：raw_input/raw_output 解析失败显式标记；审批展示与执行同源（action/args/hash）；不可信内容 escape。
3. **Attention / Notification 服务**
   - 数据：AttentionItem（id、decisionId?、agentId、state: needs-you|waiting|blocked|done|failed（可扩展 expired/cancelled）、priority、reason、createdAt、ackedBy/ackedAt、lastNotifiedAt、dedupeKey、escalation）。
   - 机制：push/OS notification 只是投递；daemon 维护状态、ack、已读、去重、升级；权限请求与完成通知分开；stale presence 不压制；多端同步；离线后补看。
4. **Decision Queue / ReviewBatch**
   - 数据：ReviewBatch（id、workspaceId、taskId?、decisionIds、diffRef、summary、risk、status、createdBy、createdAt）。
   - 能力：按 workspace/task/agent/risk/等待时长分组；批量/逐项批准拒绝 + note；always allow scope preview；风险/影响摘要（命令/路径/网络/connector/模型变更）；评审负载可见（队列长度、等待时长、评审者集中度）。
   - 风险分级可复用 Codex Guardian 字段设计（risk low/medium/high/critical + userAuthorization + rationale）；协议层无批量审批原语（ACP/A2A 均无），该层由控制面自建。
5. **权限/身份/审计**
   - 复用 Paseo daemon 语义权限模型；建议新增资源级权限 decision.read / decision.respond / decision.audit.read（最终命名按仓库协议规范）；reviewer 身份不从请求体取；审计字段含 decision id、actor、source、option、note、actionHash、providerRequestId、timestamp、result、batch id；可导出。
   - 区分「人类决策」与「客户端应答」字段（MCP #3589：accept 不证明人类确认）。
6. **客户端与入口**
   - Desktop（P0，主评审/批量/审计）、Mobile（P0，approve/deny/answer/cancel/状态/批量查看）、Web（P0/P1）、CLI（P0/P1，paseo decisions ls/show/approve/deny）、插件/API/SDK（P1）、Chat/Issue tracker（P1/P2，仅通知/触发/审批卡片，不重做聊天）。
   - 能力矩阵明确：复杂 diff 可回桌面，但解除阻塞必须手机可做。
7. **Task/Artifact（P1）**：task 聚合 sessions/artifacts/worktrees；评论/@mention；角色 viewer/commenter/steerer/approver/owner；组织默认 task permission；done/archive；共享后原 owner 不被降级为只读（HumanLayer #1016 教训）；优先插件/扩展点，不强行进 P0 核心。

### 4.4 按优先级的可落地设计

**Phase 0（MVP，单 provider）**

- **P0-1 Durable Pending Decision**：统一 permission/elicitation/plan/question（review 可先只读引用 diff）；daemon 持久化；重启/断线/离线恢复；canonical 对齐 ACP + 本地加固；精确绑定；审计；幂等/防 replay；多端冲突处理。
- **P0-2 Attention 状态机 + 可靠通知**：needs-you/waiting/blocked/done/failed；ack/去重/升级；多端一致；权限/完成分开；先修或绕开 Paseo #4841/#2622 等投递层缺口（open；#8430 not_planned；#7104 completed 但 PR 未合并）。
- **P0-3 决策队列 + 批量评审 + 风险摘要**：队列分组；批量 diff review；scope preview；风险/影响摘要；评审负载可见；记录 prompts/task 与 time-to-decision 基线。
- **P0-4 单 provider adapter + 实际边界回归矩阵**：spike 选型；测试对象是实际行为而非文档（复合命令、MCP、多客户端、离线/后台、取消/晚到应答、重放/重复执行、版本升级）；不支持能力降级 queue/只读；capability/version 声明。

**Phase 0 退出标准（提案，需 pilot 校准）**：

- 故障注入（daemon 重启、断线重连、离线、重复响应、多端同时响应）0 丢失/0 重复有效响应；
- 审批展示与执行同源，跨端展示差异 = 0；解析失败显式标记；
- 审计覆盖 100% 决策；
- pilot 基线对比：prompts/task 降低 ≥30%、time-to-unblock 降低 ≥30%、review turnaround 降低 ≥20%（或 B 的 P50<2min/单决策时间降 ≥50% 作为校准目标）；错误批准/逃逸动作不增加；
- 先测 2–4 周基线，不达标则调整范围/优先级。

**Phase 1（第二 provider + 团队早期 + 分层纠偏）**

- P1-1 第二 adapter + capability matrix + conformance harness（跨 provider 审批行为测试，兼作是否扩大统一层的裁决机制）。
- P1-2 运行中纠偏分层：ACP agent 投递 held prompt + capability 声明 steering 效果；A2A/CLI 排队到下一决策点；UI 显示「立即生效/下一决策点生效/仅排队」；stale send 不启动新 run、不顺手批准 pending decision。
- P1-3 团队权限/角色/审计早期：viewer/commenter/steerer/approver/owner；组织默认 task permission；并发响应原子处理；共享后 owner 仍可操作。
- P1-4 移动 parity：approve/deny/answer/cancel/状态/批量查看；客户端 capability matrix。
- P1-5 MCP 最小信任层：展示哪个 server（区分本地/远程提示）、可 decline/cancel、敏感信息 URL mode 域名同意；接受「accept≠人类确认」并留审计字段；协议层签名/provenance 待上游（SEP-1913/#3639 提案）。
- P1-6 agent reviewer 控制（可 P2）：触发/范围/成本开关；用行为 trace benchmark 评估，不只看最终分数。

**Phase 2（生态与治理）**

- 共享 task/artifact（插件或核心扩展）、评论/@mention、版本化；聊天/issue tracker 入口；多 host/团队共享队列；成本/预算/connector scope/审计导出；可选自动审查/风险分类器（先审计再启用，不替代人工）；MCP provenance/registry 校验；组织级合规。

### 4.5 迁移与兼容策略

1. **Paseo 协议向后兼容**：新增字段保持可选；能力用 server_info.features 或等价 capability 标志 gating；wire schema 保持纯粹（不用 transform/catch/preprocess）；新 RPC 使用 dotted namespaces 与 request/response 成对命名（遵循仓库 docs/rpc-namespacing.md 与 protocol-compatibility.md）。具体协议命名待协议设计，不在本报告擅自定名。
2. **Provider 迁移与版本看门**：每个 adapter 声明契约来源与版本；version guard + canary + 回归测试；breaking change 作为订阅式维护预算（实证：Codex untrusted 退役 2026-08、Claude hook 语义版本门槛 v2.1.292/345、bypass 回归 #36168、Cline MCP 策略覆盖）。
3. **Codex 迁移**：默认值 CLI user / desktop auto_review；untrusted 旧配置会报错，迁移路径为 trust_level="untrusted" + 省略显式 approval_policy + managed allowed_approval_policies 含 untrusted；注意严格路径三附加代价；只删配置不迁移会弱化到 on-request。
4. **Claude Code 适配**：hooks 只能 deny/ask/预放，不能挂起等人；挂起语义由 Paseo daemon 承担；auto mode 下 skill/command/subagent 内 hook allow 被忽略的版本规则需纳入测试；auto mode v2.1.283+ 默认。
5. **ACP/A2A 适配**：canonical 对齐 ACP 字段集但不照抄 DefaultOnError；A2A 只做 input-required/auth-required 后 follow-up，运行中 steering 不承诺；再取消/再应答幂等语义显式选型并测试。
6. **MCP 适配**：form/url elicitation 透传；展示 server 身份；敏感信息 URL mode；不假设 elicitation 解决 provenance；accept 与人类确认分字段。
7. **降级与回滚**：新 provider/版本不满足能力时进入 queue/只读，不阻塞核心决策流；P0 单 provider 可独立回滚；审计/数据 schema 版本化，canonical 模型早定避免未来数据迁移。
8. **先决条件**：Paseo 现有投递/权限缺口（#7820/#3941/#4841/#2622 open；#8430 not_planned；#7104 completed 但主 PR #6510 未合并）需在 Phase 0 期间解决或绕开，否则统一层会放大下层不可靠。

### 4.6 风险与验证方式

| 风险                     | 证据/原因                                                                              | 缓解                                                                                     | 验证方式                                                                                       |
| ------------------------ | -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| provider 非同构/桥接成本 | Claude hooks 不能挂起等人；Codex 私有事件；A2A steering 未定义                         | capability 分层；单 provider 先行；实际边界回归矩阵；版本看门；降级 queue/只读           | 每 provider capability/行为报告；边界回归率（false-allow/false-deny）；adapter 代码量/回归工时 |
| 审批疲劳/通知噪声        | Cline #10499/#15645/#15817、claude-code #28240/#30519/#36168、codex #13476、Aider #649 | 批量 review/风险摘要/分组/去重/升级；测量 prompts/task；不是更多通知渠道                 | prompts/task、time-to-decision、审批疲劳自报                                                   |
| 自动批准边界/安全        | HumanLayer #1204、Codex untrusted、Cline MCP 静默 auto-approve                         | 精确 action/args/hash；scope preview；不静默默认；审计；本地加固                         | 错误批准/逃逸动作率；展示=执行同源校验；逃逸用例注入                                           |
| 持久化/重放/重复执行     | OpenAI SDK：批准≠exactly-once；LangGraph 节点重放                                      | 服务端 pending decision、reviewer 认证、原子 transition、幂等 key、replay 测试           | 故障注入 0 丢失/0 重复有效响应；replay/重复响应测试                                            |
| 评审容量/评审者集中      | dotnet/runtime：52.3% 干预、16.5 评论、top10 占 61%、top2 占 36%                       | 批量 review、风险排序、评审负载可见；先测基线；不外推 67.9%                              | 评审吞吐（人类分钟/评论/干预率）、review turnaround、评审者集中度                              |
| 多人类/权限/并发         | HumanLayer #1016/#1033；Copilot Slack 共享身份；agentes #2530                          | 角色/owner/默认权限/审计/冲突处理；P1 早期验证                                           | 权限/并发/生命周期测试；共享后 owner 可操作                                                    |
| 兼容/升级回归            | Codex untrusted、Claude hook 版本、Cline 策略覆盖                                      | version guard、canary、回归测试、capability 声明、回滚                                   | 每版本回归套件；0 known-silent（不一致必须显式报警）                                           |
| 安全/隐私/共享上下文     | MCP #630/#3589、postmark、共享 surface                                                 | 本地/self-host、E2EE、server 身份提示、不可信展示 escape、审计；区分人类决策与客户端应答 | 展示 escape 测试；审计字段完整性；供应链提示                                                   |
| 范围蔓延/核心变重        | Paseo lean core/插件原则                                                               | 核心只做 decision/attention/audit/batch；team/task/chat 插件/P1                          | 里程碑范围审查；核心接口面控制                                                                 |
| 未验证假设               | 无 hands-on/团队访谈；Cursor/Fin 厂商自述；dotnet 非随机                               | 先 pilot/访谈；所有数字带来源级别；不把厂商声明当事实                                    | 基线测量；pilot 结果；conformance harness                                                      |
| 上游协议缺口             | ACP#1979、A2A#2125/#2358、MCP provenance                                               | 本地加固；不依赖 A2A 运行中语义；显式幂等选型；上游 issue 跟踪                           | 解析失败显式标记；再取消/再应答测试；capability 降级测试                                       |

**验证指标（提案，非已测事实）**：

- 可靠性：通知丢失率/重复率、pending decision 丢失/重复有效响应率、跨客户端一致率、取消/晚到/重放通过率。
- 吞吐：time-to-unblock、time-to-decision、评审排队时长、每任务审批次数、review turnaround、评论/干预 commit 数、评审者集中度。
- 质量：错误批准/逃逸动作率、返工率、revert 率、用户自报审批疲劳。
- 维护：每 provider 每版本回归工时、破坏次数、adapter 代码量、capability 差异数。
- **Conformance harness（提案）**：fake provider + 真 adapter；场景覆盖并行请求、晚到应答、取消竞态、重启/重放、多端同时响应、离线/后台/锁屏、stale presence、provider 升级、MCP form/url、复合命令、auto-approve 边界、权限/角色、不可信展示 escape、大队列；产出每 provider capability/行为报告，作为 Phase 1 是否扩大统一层的裁决依据。

---

## 5. 备选方案与否决理由

| 备选方案                          | 内容                                                | 否决/后置理由                                                                                                                                                                                                                                       |
| --------------------------------- | --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 全 provider 统一审批语义先行      | Phase 0 同时适配多家，做完整语义映射                | 各 provider 审批面根本不同构（Claude hooks 不能挂起等人、Codex 私有 app-server、仅 ACP 开放契约）；成本 O(provider × 版本变更率)；Paseo #7820/#8430/#3941 已显示桥接层代价。改为 canonical 早定 + 单 provider 引擎先行 + adapter 晚收敛             |
| 先做团队任务/工件/聊天            | 先追 HumanLayer tasks/artifacts 或 Slack agent 同事 | 偏离 lean core；团队采用与留存证据不足（AgentConnect/agentes.chat 早期；HumanLayer 并入 Factory/Cloud 关闭）；个人开发者痛点在 Paseo 现有资产上更直接。放 P1/插件                                                                                   |
| 首发 auto-review/自动审批模型     | 自建风险分类器替代人审                              | 厂商默认值已向 auto 收敛（Claude auto mode、Codex desktop auto_review），但用户侧边界不可信（Cline 静默放行、claude-code 规则失效、codex #13476）；无审计与精确绑定前自动审查会放大不透明。先做风险排序 + 人审队列，后续用行为 trace benchmark 评估 |
| 以 A2A 作为运行中协同底座         | 依赖 A2A 做人类中途纠偏/steering                    | A2A 核心运行中 steering 未定义（#2125 扩展提案）；再取消语义规范与 SDK 矛盾（#2358）；只能做 input-required/auth-required follow-up                                                                                                                 |
| 以 LangGraph/MAF 作为核心编排依赖 | 直接采用其 interrupt/checkpoint 或 thread 恢复      | LangGraph 节点重放需节点级+工具级双层幂等；MAF 的 LTS 是厂商承诺、ADR-0006 引用 draft elicitation、与 locked 版互操作未评；AutoGen 已归档（2026-11-20）。可作为插件/适配，不作为 P0 核心依赖                                                        |
| 复刻 Cursor 式 in-stack steering  | P0 承诺多人运行中 steering                          | 封闭栈能力；ACP 只定义投递不定义效果；A2A/CLI 无运行中投递面。只能 capability 分层 + 排队降级                                                                                                                                                       |
| 只做通知中心/更多通知渠道         | 增加 push/IM 渠道即完成协同                         | 通知只是投递不是状态；Paseo #4841/#2622 证明投递可靠性是前提；dotnet 数据证明评审容量/单次决策成本是瓶颈。必须做状态机 + 批量/风险摘要                                                                                                              |
| 只做移动端远程控制                | 追 Claude Code Remote Control/Copilot remote        | 单 provider/登录/plan 条件/重连与 idle 问题（#34255/#32982）；不构成 Paseo 多 provider/local-first 差异化。远程解锁是场景，不是完整方案                                                                                                             |
| 押注 MCP elicitation 解决信任     | 认为展示 server + decline/cancel 已足够             | 协议层 identity/provenance/签名未解（#630、SEP-1913/#3639 提案）；#3589 指出 accept 不证明人类确认；postmark-mcp 供应链风险（包存在/撤下 registry 级）。只能做交互层缓解 + UI 风险提示                                                              |
| 用 Devin 成功率论证异步委派       | 以 2025 评测外推当前版本                            | 2025-01 Devin 1.x 数据（20 任务 14 失败），2026 独立评测缺失（N8 无法收敛）；且 dotnet 反例表明脚手架/任务筛选可改变成功率。不依赖 Devin 成功率做方案判断                                                                                           |

---

## 6. 参考来源清单

### 6.1 仓库、规范与官方文档

- Paseo：https://github.com/getpaseo/paseo （README/product.md；v0.21.6 2026-12-17）
- Claude Code docs：https://code.claude.com/docs/en/permissions ；/remote-control ；/claude-code-on-the-web ；/share-sessions ；/agents ；https://docs.claude.com/en/docs/claude-code/permission-modes.md ；https://code.claude.com/docs/en/hooks.md ；https://code.claude.com/docs/en/interactive-mode.md
- Claude Tag：https://claude.com/docs/claude-tag/overview （2026-12-15）
- GitHub Copilot docs：https://docs.github.com/en/copilot/concepts/copilot-surfaces/copilot-on-github ；https://docs.github.com/en/copilot/how-tos/copilot-integrations/integrate-cloud-agent-with-slack ；https://docs.github.com/en/copilot/concepts/agent-capabilities/agent-powered-workflows-and-operations/about-remote-control
- Cursor：https://cursor.com/ ；https://cursor.com/changelog/multiplayer-slack （2026-12-07）；https://cursor.com/changelog
- HumanLayer：https://www.humanlayer.com/ ；https://docs.humanlayer.com/ ；https://docs.humanlayer.com/release-notes （0.203.0，2026-11-22）；https://factory.com/news/humanlayer （2026-11-04）；https://github.com/humanlayer/homebrew-humanlayer/releases ；https://github.com/humanlayer/humanlayer
- Paradev：https://github.com/ParadevAI/Paradev
- OpenHands：https://github.com/OpenHands/OpenHands ；https://github.com/OpenHands/software-agent-sdk ；https://docs.openhands.dev/sdk/guides/security
- Devin：https://docs.devin.ai/get-started/devin-intro
- Switch：https://github.com/sandbox-quantum/switch ；AgentConnect：https://github.com/agentconnect-md/agentconnect ；agentes.chat：https://github.com/agentes-chat/agentes-chat
- Cline：https://docs.cline.bot/features/auto-approve
- LangGraph：https://github.com/langchain-ai/langgraph/blob/main/libs/langgraph/langgraph/types.py （L976–991）；https://docs.langchain.com/oss/python/langgraph/interrupts ；Agent Inbox：https://github.com/langchain-ai/agent-inbox
- OpenAI Agents SDK HITL：https://openai.github.io/openai-agents-python/human_in_the_loop/
- Codex：https://developers.openai.com/codex/config-reference ；https://developers.openai.com/codex/agent-approvals-security ；https://learn.chatgpt.com/docs/agent-approvals-security ；PR #39630：https://github.com/openai/codex/pull/39630 ；https://github.com/openai/codex
- MCP：https://modelcontextprotocol.io/specification/2025-06-18/client/elicitation ；2026-07-28 elicitation：https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/specification/2026-07-28/client/elicitation.mdx ；https://github.com/modelcontextprotocol/registry
- ACP：https://agentclientprotocol.com/protocol/v2/tool-calls ；https://agentclientprotocol.com/protocol/v2/elicitation ；https://raw.githubusercontent.com/agentclientprotocol/agent-client-protocol/main/docs/protocol/v2/prompt-lifecycle.mdx ；https://github.com/agentclientprotocol/agent-client-protocol/blob/v1.6.0/agent-client-protocol-schema/src/v1/tool_call.rs ；https://github.com/agentclientprotocol/agent-client-protocol
- A2A：https://a2a-protocol.org ；https://github.com/a2aproject/A2A ；spec §3.4/§7.6/§3.1.5
- AutoGen：https://github.com/microsoft/autogen （archived 2026-11-20；pushed_at 2026-11-12）；MAF：https://github.com/microsoft/agent-framework ；ADR-0006：https://github.com/microsoft/agent-framework/blob/main/docs/decisions/0006-userapproval.md ；迁移指南：https://learn.microsoft.com/en-us/agent-framework/migration-guide/from-autogen/
- Fin.ai：https://fin.ai/

### 6.2 Issue / PR / Discussion

- Paseo：#8430 https://github.com/getpaseo/paseo/issues/8430 （not_planned 2026-11-15）；#7104 https://github.com/getpaseo/paseo/issues/7104 （completed 2026-12-06，PR #6510 未合并）；#7820 https://github.com/getpaseo/paseo/issues/7820 （open；PR #8663 open）；#3941 https://github.com/getpaseo/paseo/issues/3941 （open；PR #12087 open）；#4841 https://github.com/getpaseo/paseo/issues/4841 （open；PR #8415 open）；#2622 https://github.com/getpaseo/paseo/issues/2622 （open；PR #9266 open）
- Claude Code：#11380（completed 2026-03-16）https://github.com/anthropics/claude-code/issues/11380 ；#28240 https://github.com/anthropics/claude-code/issues/28240 ；#30519 https://github.com/anthropics/claude-code/issues/30519 ；#36168 https://github.com/anthropics/claude-code/issues/36168 ；#29214 https://github.com/anthropics/claude-code/issues/29214 ；#34255/#32982 Remote Control；#31888 批量 diff review；#29438 iOS 审批推送；#18846/#25441/#29616/#29529 引用链；#2544/#90450/#96326 规则遵循；#15382 Cline Desktop（见 Cline）
- Codex：#39973 https://github.com/openai/codex/issues/39973 ；#13476 https://github.com/openai/codex/issues/13476 ；#2998 https://github.com/openai/codex/issues/2998 ；#10760 https://github.com/openai/codex/issues/10760 ；PR #39630 https://github.com/openai/codex/pull/39630 （merged 2026-08-20）；沙箱 #13574/#15283/#47345/#47429/#51601
- Cline：#15817 https://github.com/cline/cline/issues/15817 ；#10499 https://github.com/cline/cline/issues/10499 ；#15645 https://github.com/cline/cline/issues/15645 ；#15382 https://github.com/cline/cline/issues/15382
- LangGraph：#6626 https://github.com/langchain-ai/langgraph/issues/6626 （completed 2026-01-12）；#5409 https://github.com/langchain-ai/langgraph/issues/5409 ；#2870/#3072/#4028
- ACP：#1979 https://github.com/agentclientprotocol/agent-client-protocol/issues/1979 （open 2026-08-18）
- A2A：#2125 https://github.com/a2aproject/A2A/issues/2125 （open 2026-08-11）；#2358 https://github.com/a2aproject/A2A/issues/2358 （open 2026-10-16；a2a-rs#195 转引）
- MCP：#630 https://github.com/modelcontextprotocol/modelcontextprotocol/issues/630 （closed 2025-06-02）；#3589 https://github.com/modelcontextprotocol/modelcontextprotocol/issues/3589 （open 2026-11-25）；SEP-1913 https://github.com/modelcontextprotocol/modelcontextprotocol/issues/1913 （open）；#3639（Provenance IG charter，2026-12-08）；PR #382（elicitation 引入）
- CrewAI：#6072 https://github.com/crewAIInc/crewAI/issues/6072 ；#2051 https://github.com/crewAIInc/crewAI/issues/2051
- OpenHands：#2308/#8996/#16410/#16442；#16410/#16442 open
- Aider：#649 https://github.com/Aider-AI/aider/issues/649 （reopened）；#3830
- HumanLayer：#1016/#1033/#1015/#1019/#1204 https://github.com/humanlayer/humanlayer/issues
- agentes.chat：Discussion #2526 https://github.com/agentes-chat/agentes-chat/discussions/2526 ；PR #2540 https://github.com/agentes-chat/agentes-chat/pull/2540 ；#2528/#2529/#2530
- GitHub Community Discussion #169148：https://github.com/orgs/community/discussions/169148 （2025-08-07，内容标题级）
- postmark-mcp：https://registry.npmjs.org/postmark-mcp （created 2025-09-15；16 版本；2025-09-25T03:31:54Z 全量 unpublished）

### 6.3 Release / 数据 / 博客 / 社区

- Paseo releases：https://github.com/getpaseo/paseo/releases （v0.21.6 2026-12-17）
- Claude Code v2.1.353：https://github.com/anthropics/claude-code/releases/tag/v2.1.353 （2026-12-18）
- HumanLayer homebrew releases：https://github.com/humanlayer/homebrew-humanlayer/releases （riptide/electron v0.203.1 2026-11-23；CLI v0.40.7 2026-11-14）；下载 HEAD：https://update.humanlayer.com/download/darwin-arm64
- A2A releases：v1.0.0（2026-03-12）、v1.0.1（2026-05-28）
- dotnet/runtime × Copilot Coding Agent 十个月报告（Stephen Toub，2026-03-23）：https://devblogs.microsoft.com/dotnet/ten-months-with-cca-in-dotnet-runtime/
- GitHub Blog（Copilot code review，2026-07-10）：https://github.blog/ai-and-ml/github-copilot/better-tools-made-copilot-code-review-worse-heres-how-we-actually-improved-it/
- GitHub Changelog（Copilot code review 消耗 Actions minutes，2026-04-27，2026-06-01 生效）：https://github.blog/changelog/2026-04-27-github-copilot-code-review-will-start-consuming-github-actions-minutes-on-june-1-2026/
- HN：Replit 删库 44625119/44632575（2025-07-20/21，单方指控）；Devin 评测 42734681 与 Answer.AI https://www.answer.ai/posts/2025-01-08-devin.html （2025-01-08）；Copilot review Actions minutes 47932028（2026-04-28，312 分）；postmark 45395925/45422805（2025-09-27/30，标题级）
- npm postmark-mcp registry：https://registry.npmjs.org/postmark-mcp

---

## 附：调研局限与使用说明

1. 本报告为决策支持，不是实测报告；所有厂商能力/默认值以标注日期的文档/源码为准，落地前需 Phase 0 spike 与 pilot 验证。
2. 已明确未决项（Devin 2026 评测、A2A LF 治理、OpenHands agent-server 源码、MAF↔MCP locked 互操作、ACP/A2A 实现可靠性、价格/地区/数据驻留）不得当作事实引用。
3. 弱证据（Replit 单方指控、postmark payload 报道级、Cursor/Replit 交易标题级、Fin.ai 厂商自述、AgentConnect/agentes.chat stars）仅用于方向性判断。
4. 本报告中的 Phase 0/1/2 范围、阈值、指标、conformance harness 属方案提案与验证路径，需 pilot 基线校准，可根据 Phase 1 指标推翻优先级。
