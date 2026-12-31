# V5 单节点验收、修复与复验

历史交接。handoff 是预检生成的 audit-history.json 短索引。原样传入，勿摘取字段。previous 引用旧运行的封存索引，首次 compact 先核验旧链并将四类记录完整转存到本次独立目录，保留原 ID、计次和历史未决记录。核实转存结果后再登记委派。用本版 task-evidence.mjs 传 runId、handoff，脚本在本机按摘要读回计次、执行与调查；不另传 history、receipts、attempts。按需用 {mode:"lookup",runId,handoff,caseId} 查单项。delta 只含新增 entries、taskHistory、receipts、investigations 数组，保留原 ID 和次数。不得归档密钥、真实数据或用模型摘要代替原件。使用宿主原 TMPDIR，独占验证目录仅传给测试子进程。确认本地归档许可后，写入者在发布前运行 {mode:"compact",runId,handoff,delta}，只允许在工作树和共享目录外单独保存本次审计。成功后用 workflow_write_artifact 把标准输出整体覆盖到 audit-history.json 并读回核实；这一步移除共享历史明细。归档不随测试环境清理。失败、缺失、摘要冲突或未核实输入时保留旧索引及增量，停止相关操作，不重置、不放行、不重发。

next.md 只写当前轮次、目标、待办分组、阻塞和证据索引，限 400 字。完整任务只放 gate.batch，权限只认 request 和 scope。禁止抄历史、日志及回执数组。

本轮为直达复验时，先核验 gate.prepared=true、batch.direct、上轮 HEAD、当前工作区、范围、原验收编号和最新登记。所有任务都须为独立 verify，且 match 三项为 true。逐项重新核真实依赖、执行身份、用户次数和清理状态。旧 changes.json、changes.md、diagnosis.json、execution.json 仅作历史基线，不能冒充本轮派工；首验对本批用空 proofs 核对 checkBatch，保留累计改动与既有证明。若混入写入、未准备、缺基线或授权冲突，禁止按旧派工执行，记录缺口交正常调查。修后复验以本轮新 changes 和 repairProofs 为准。

## 开跑前只读预演

本次授权决定范围。Astra 自主选择技术方案、隔离夹具、取证和复验方式。旧禁发、未决和次数只记审计。对授权内可用全新独占环境和合成数据验证、无外部副作用的断言，按原编号独立重验，不等旧退出证明，不复制旧限制。只暂停当前实际冲突、在执行的同一操作或未知外部副作用及其依赖。

以本次 request.json 和原始断言重建 tasks。match.authorized 表示本次范围内，safe 表示新夹具独占、无真实外部影响，untried 表示本次尚可执行。旧清单只作为 prior，不能复制旧 match 或禁发表。盘点、派工、恢复、验收和最终回归均传同一份当前 request 和 handoff。全新隔离验证使用新执行 ID，保留旧原件和计次，不追认旧结果。独立重验不要求 evidenceGap 或 retired。这两个字段只用于按旧执行补采或复核替代凭证。

接续时，若提供新旧清单，在 initialize 后、首次 compact 前调用 mode="resume"。传本次 runId、初始 handoff、request、完整 required、按当前授权独立核对的 tasks 和 prior={runId,required,tasks,cases}。prior 取旧运行完整清单和原始盘点。保留输出 tasks 及合并后的依赖，交接只写路径和摘要。restored 表示已解除旧缺证标记，仍须判定执行或复用。

保留原始清单和证明。按 plan.md 的 required 加已确认的新增编号生成 planRequired。接续新增用例另传 added（仅本次新增编号），不得删旧项或冒用旧回执。将 planRequired 和完整 required、tasks 一起交给 resume、preflight、delegate、reconcile 和 sweep。脚本按 ID 同步两表顺序，按依赖确认，缺目标保留 missing-target。计划与清单编号冲突先查来源，不能删除缺项。仅顺序不同时离线复算，不增加测试次数。回归用 accepted、required、added、adjacent 的稳定并集，逐例检查参数化分支的完整标题，按 sources 核对重叠来源。

先区分首次验证、缺证补采和失败复验。旧结果无法证明等效时，Astra 直接把当前指纹尚未执行的用例放入首次验证，无需先证明业务受影响或改代码。共用依赖变化、旧回执缺 profile、未能证明等效均适用。等效候选无法确认时设 requireExecution=true。不得更改依赖表、断言或环境来制造新指纹。

按本次授权、独占环境、当前操作和本次限制判定 match。不要继承旧派工的 safe、untried 或历史 fingerprint。复用不足不构成安全风险。旧执行已命中并成功退出、清场均可核实，仅报告不足时，在本次默认授权允许且无更严限制下，给对应 task 加 evidenceGap={executionId,reason,limitsSatisfied:true}，注明缺少的原件。按原编号集中补采一次，登记返回的 evidenceFor。相同输入已有多次尝试、补采仍缺证、失败、未清场、用户禁发或次数已尽均不得借此重发。本次在途先查原件，不以改名、换轮、换运行重置计次。

对完整 sweep 输入加 node、version，传 mode="preflight"。仅盘点，不登记、不运行、不判通过。对 missing 补回漏列目标，对 reviewHolds 自主复查被旧状态挡住的历史通过项，保留真实风险，解除仅因缺证产生的错误限制。needsAdapter 标出非内置入口，另外核对专用 Vitest 夹具。一次核对全部命令入口、适配器、隔离和清理条件。预演、核对、派发及回归统一传 adapterCases 数组，只列已验证专用驱动的用例 ID。没有时传 []。缺驱动仅保留相应项，节点内补齐并自测后更新数组再预演。修正后重新预演。传最后一次 digest 为 preflightDigest，保持同一清单和参数调用 delegate。若返回 action=preflight，尚未派发，核对实际变化后更新预演，禁止盲重试。无法自主处理的局部风险留在 held，继续独立项。

## 一次交付全部可执行用例

在同一 verify 节点内完成。默认 tester 本地执行，先 compact 归档，再将 sweep 的完整输入和 node="cycle:N/verify"、version、localBatch=true、authorized=false、available=false 传给 mode="delegate"。返回 local-batch 时 workerId 为 local。以仓库 Node 调用本版 run-batch.mjs，标准输入传 {mode,runId,node,version,workerId,path,sha256}，路径与摘要取自登记结果。首次 bind 后 run，一次调用处理全部 execute。200 项即传 200 项，禁止逐项发消息、逐项调用工具或按数量切换节点。内部单 worker 串行、每例独占、零自动重试。普通失败不打断其他独立项。进程组已退出但报告解析异常，保留原件并继续下一独立项。同节点修采集器，用原执行 ID 离线核对、清场，不能将解析失败当通过。若旧票据含 continuation-summary.json，核对其摘要、执行者、完整清单和逐项归档，不重派已完成项。

在用户允许且工具和模型支持时，可将执行独占交给一个原生子 Agent，此时 authorized、available 均为 true。仅 action=delegate 可创建，优先 gpt-6.2-sol、medium，绑定真实 workerId。后续 resume 只续用同一执行者。禁止二次委派、创建独立会话或启动工作流。执行期间父 Agent 只读核查。子 Agent 不改源码、不写工作流产物、不审批。结束后父 Agent 核实原件并负责所有修复。

专用驱动和独立回归共用 run-batch.mjs 导出的 createCaseEnvironment(record,executionId)，record 是仓库外本例新建的私有空目录（mkdir mode 0700），返回 {home,env}。适配器准备前用 checkCaseEnvironment(record,env) 核实目录真实、独占、为空且同属 record 直属的 work-\*。先用合成目录验证适配器要求，探针不计验收。登记前被拒时保留原因并核实登记、子进程、夹具和清场。确认从未启动才按原编号修正目录后执行，测试退出码留空。状态不明先对账。

运行前核实全部用例的执行入口。内置驱动仅适用独立、可精确按全名命中的 Vitest 用例。浏览器、插件、专用环境等用同一入口导出的 runBatch(input,adapter)，调用前核实已有夹具或在授权内准备适配器并用合成数据自测。adapter({task,record,env,identity}) 返回 Node 参数 args 与 collect(exit)，后者核验原断言、原始报告、隔离与清场，返回 {matched,passed,clean,report:{path,sha256}}。内置用例返回 undefined。禁止把清单内容当命令执行。单项条件不满足时先标 safe=false，其他可执行项照常运行。

status 只查进度，complete 表示已执行完，仍需检查 coverage 和全部原件。已核实的 cases 追加到 delta.receipts，另补 taskHistory，更新归档再继续。local 只核原件，blocked 停止，reconcile 查原登记、执行者和回执，本次仍在执行或外部效果不明的操作不重发。严禁通过换目录、执行者或轮次绕过登记。取消时停止原执行并核对清场。

## 一个验证者验完整份清单

同一 tester 负责本轮全部定向验收并独立核对委派结果。先从 plan.md 的 required、已批准的续作清单、当前改动涉及的断言与参数分支、往轮未结项和新发现的适用项取并集，按稳定 caseId 去重。对照 request、scope、原件和真实依赖核实每项。gate.batch 是本轮派工，不能代替完整清单。清单不能授权新增行为。前置未满足的项保留原编号和原因，不得删项凑齐覆盖。

先用 {mode:"reconcile",request,runId,round,tasks,handoff,delta,retired} 只读盘点。exact 为同版候选，equivalent 为需核实的等效候选。changed 仅说明过去通过、当前输入变化，可能和 held 重叠。按原授权检查当前版本的实际风险与次数，禁止将历史通过本身写成 safe=false 或 untried=false。原工作记录标记暂缓时查其来源，仅保留当前真实冲突和用户本次明确限制。不要改历史任务的指纹。按当前文件另算新任务指纹，派工后漂移须重新核对。reconcile 不能授权或代替 sweep。

首次采集前核实独占、按名执行、直接加载源码和用例独立性。符合时设 independent=true，按版本复验模式对 .test.js/ts 等单测自动启用 analysis="isolated-js"。其他符合条件的源码单测显式指定该值。无法确定独立性时设 independent=false 并省略 analysis。登记 sweep.execute 返回的 profile，在命中、退出和清场后将其和 matched、exitCode 一起原样写入该次 receipt。不要给旧记录补造 profile。脚本保留模块初始化、导出、注册、钩子、配置与实际依赖，按标识符追踪本地函数调用，只忽略可明确排除的其他测试回调和不可达本地函数体。动态加载、参数化或歧义默认保守处理。浏览器、运行器自省、读源码文本、全局状态耦合、非标准测试注册或无法确认独立性时不用此模式。

跨版 review 需另核旧原件、唯一命中、断言、环境、依赖差异、调用链与隔离。全部确认后向 confirmedReuse 传完整 review 行（含原 sourceFingerprint、当前 fingerprint、equivalence）及 equivalenceReviewed=true，审计保留依据，不把等效引用写成新执行。无法证明等效时设 requireExecution=true 重新分流。缺 profile 但有完整 basis 时，Astra 可按实际调用链判断共用依赖变化是否无关。例如仅工作流说明改动，检查目标是否读取或验证该说明。确有依据时按组给对应任务加 impactReview={changes:[{file,before,after}],evidence}，列全变更依赖的新旧 SHA256 和可核实理由。脚本重建原输入摘要，核对用例文件、断言和环境均未变，只生成 review 候选。复核原件后才能确认，回归携带相同依据。依据不足直接执行。无等效证明、实际受影响或缺可靠影响分析的项，只在当前范围、授权与额度内按原编号集中定向验证。核实允许后一次性处理全部独立项。仅由版本变化引起的待验不得转外部等待或重复询问。只跑目标清单，遵守本次限制，不重复活动操作。

在绑定根用仓库 Node 调用本版 task-evidence.mjs，传 {mode:"sweep",required,tasks,handoff,delta,retired,confirmedReuse,runId,round,pass,request,rechecks}。required 是全部适用单例 ID 数组。tasks 每个编号一条 verify，含原断言、夹具、授权、实际加载的依赖、环境及 match，按新环境能否独立执行设置 match.safe，不从历史退出状态推断。dependsOn 这里只填有验收先后要求的单例 ID。仅确实没有适用定向用例且有原需求依据时才可传空清单与 notApplicable 说明，其他验收门槛不变。对同类任务在节点本地展开共同配置，逐项校验。禁止把整棵工作树、无关模块或临时路径引入依赖，也不能删依赖求复用。

只读 execute 的编号和指纹，按本地清单定位原题。按夹具分组连续执行，每例启动前核实条件并先登记，独占隔离、单 worker、零重试，完成即保存输出、退出和清理原件。review 是候选回执，核对实载版本、原题命中、执行 ID、退出、隔离、清理、原限制后才把本次和既往完整通过项加入 confirmedReuse，同版逐项传 {caseId,executionId,fingerprint}，跨版沿用上面的完整复核记录。取证仍不全时按开跑前预演规则集中补验，不能只因复用失败而暂缓。held 先核原件，missing-target 补回漏列项，依赖未决仅暂缓关联项。

单项失败先保存首错与回执，继续其余安全项。在同一节点复算新增证据解锁的后续项，直到 execute、review 清空。禁止按条数、模块、单个错误或进度汇报切换 Agent、重派或提前修复。本次在途或有未知外部影响的操作不重发。全局绑定、权限或隔离失效立即停。保留完整本地清单和每例回执，断线只查差额，不重读全量日志。禁止合并为整套测试。

先读取 changes.json。若 status="blocked"，在 checks.json 标记 status="blocked" 并传递原因，不启动测试，仍按下文写齐所有声明产物，标明未执行和阻塞原因，checks.json、round.json、device-acceptance.json 的 passed 均为 false，回归不得通过。

仅在 baseline.json 核实的 root 工作，遵守适用的 AGENTS.md。保护原有改动，不切分支、不另建工作区、不提交或推送、不操作生产会话、6767 主服务、在用插件或桌面安装，仅允许上述验收委派。按节点路径 cycle:N 取轮次，覆盖本轮声明产物，中文简报。

启动测试守护进程或浏览器前，在仓库外用 mktemp -d 新建本轮独占目录，显式设置 TMPDIR、E2E_PASEO_HOME、Playwright --output 和日志到其不同子目录。核对真实路径及全部祖先，禁止落入任何 Git 检出、.dev、生产目录或经符号链接指回这些位置，不复用旧脚本中的目录。归档或清理前核对工作区 ID、实际目录和所属 worktree，限本轮创建的临时目标，绝不删除上级检出。无法确认隔离或发现意外删除时立即停止，保留现场并报告阻塞。

核对本轮状态和基线，有冲突或 blocked 时不执行项目操作，仍写齐失败结果。先核对 Node 和 engines，按需用 .dev/tools 的 Node 22。核实仓库 npm 格式化结果，不重复改写已有证明的文件。未格式化先保全并核实原件，格式化后仅在确认语义未变时另记新摘要和断言原文，重新核验。只跑本次修改对应的具体测试文件或用例，禁止全量测试和重复跑同版已通过套件。独立核对 changes.json 的静态检查原件、退出码、HEAD、工作树内容和工具环境。仅输入完全一致且证据完整时复用 npm run typecheck、npm run lint、git diff --check 的实际结果。缺项按仓库要求补查，变更后重查，本次仍在执行或外部效果不明的操作不重发，失败不放行。核对暂存区与新文件。readiness 仅用于纠偏分流，不能作为通过依据。跨包声明过期先按仓库说明重建。长输出留在本次隔离日志中，只读失败段和摘要。

按 plan.md 和 experience.md 验证适用场景。界面改动用隔离主机跑定向浏览器用例，确认命中，保留入口、填写、成功及相关异常态截图，按需覆盖窄屏和暗色。涉及插件分发时核对 build-plugins.mjs 和 scripts/builtin-plugins-dist.test.mjs，把构建产物复制到仓库外验证独立启动，清除 NODE_PATH 后测内置加载器，区分隔离构建和生产安装。涉及拖放时用真实指针事件，保留拖前、落点、松手后三张截图，核对保存顺序、取消后无残拖和运行态只读。桌面打包改动须验证最终包，不操作生产环境。

checks.json 记录 round、head、version、files（相对路径到最终 SHA-256 的映射，删除记 deleted）、命令、退出码、适用场景与证据、阻塞原因、布尔 passed。用按路径排序的 files 紧凑 JSON（UTF-8，中文不转义，无空格或尾换行）的 SHA-256 作 version。按 changes.json 逐项核对摘要，关联本轮 round、head、version。仅复用同版本已通过的检查，命令标明 reused 或 executed，优先补测未覆盖的失败路径。范围扩大时补查新增风险。纳入当前验收的自动验证失败、缺证、未验证、轮次或版本不符一律不通过。当前适用的触控模拟失败或缺证必须判失败，已知实机故障也不得放行。checks.md 只写分组计数、变动、未结风险与逐例索引，区分实测、模拟、推断。逐例原件保留预期、实际、路径和限制。round.json 只写 round、head、version、passed（与 checks.json 一致）、status、各验收编号的结论、关键证据位置、失败原因和上轮修复结果，说明文字尽量在 350 字内。不贴日志、diff 或逐文件摘要。

涉及滚动时按适用入口（直接窄屏、宽转窄、重开）和输入方式逐格采证。每格复位并核余量，触摸与像素滚轮分别记录命中容器、运动和释放后稳定帧。核背景、祖先、选区和写入未漂移。用错容器、缺帧和祖先移动反例验证采集器。涉及画布时核倍率、锚点、控件拖出及两稿修订序列，预览零写入，合法释放只提交一次。

AI 在隔离浏览器中自行模拟触屏和触控板，不等待人工操作。涉及工作流画布或编辑器手势时，在 root 运行 node paseo-workflows/canvas-qa/simulate.mjs，核对退出码、输出目录的 result.json 和截图。其他触控改动用等效脚本覆盖实际改动入口。用浏览器触摸输入点选、拖放、边缘平移、touchCancel；触控板用滚轮和带 Ctrl 的滚轮模拟双指平移和捏合，检查锚点、恢复视图、松手与 Esc 取消。核对合法落点只移动一次、非法落点不变、无残拖、运行态只读。不得仅用鼠标冒充触屏或把模拟称为实机实测。

每轮覆盖 device-acceptance.json，写 round、head、version、mode、touchscreen、trackpad、证据路径、失败原因和布尔 passed。mode=simulation 时两类模拟均命中适用断言且有同版证据才通过。仅当需求和改动均与触控无关，允许 mode=not_applicable 并写明依据后设 passed=true。未执行、环境异常或证据不全时设 false，将原因同步到 checks.md 和 round.json，交给自动修复。

覆盖核对：按 plan.md 和相对基线的累计改动列出必测用例，包含受影响的既有用例及参数化分支。将测试报告的实际通过用例名与清单比对。仅有退出码、文件名或部分命中不能证明覆盖。漏选、跳过、超时或版本不符时只补跑缺项，不扩大到全量测试。修改复盘重试时，定向覆盖 workflow.test.ts 的 post-run optimization retry、structured review retry resolves、legacy Python review retry 和 review backoff doubles，分别核实默认、旧开关关闭、双向独立覆盖、退避取消与实际尝试次数。

涉及画布滚动时，在隔离宿主跑 plugin-workspace-panels.spec.ts 的 scrolls the compact panel through 和 opens a workflow from Command Center, edits a canvas node 两例。模拟脚本须同时记录直接窄屏和宽转窄的 compact-wheel、compact-touch，核对画布空白命中、起点和外层位移。宽屏核对节点相对画布位移与外层静止。区分触摸惯性和滚轮，不降低阈值掩盖失败。

基线核对：记录适用的已知失败、基线与当前结果、运行环境及证据。基线也失败只能说明问题可能已存在，不能豁免。当前基线失败仍在、适用阻塞未复验或影响当前验收的范围外问题待处理时 baseline=false，写入 round.json 并交修复或阻塞分支。在授权范围内修复并复验通过，或没有适用的基线失败且写明依据，才设 baseline=true。不得为核对基线切换工作树或覆盖本地修改。

checks.json 另写 coverage（仅含 cases、gestures、baseline、isolation 四个布尔值）与 coverageEvidence 对象。后者的四个字段均须为非空字符串，cases 写必测清单、实际通过用例、缺项与同版报告路径，gestures 写手势命中、位移与报告路径，baseline 写基线对照结果，isolation 写实施与验证的实际隔离路径、归档目标和清理结果。未执行或不适用时在相应字段说明原因，不得以布尔值或占位符代替。隔离措施全部安全或有明确不适用依据才设 isolation=true。cases 仅在必测用例全部命中通过时为 true，gestures 仅在全部相关输入断言通过时为 true。确实不适用的项需写明原因才可为 true。任一为 false 或缺证则 checks.json 和 round.json 的 passed=false，并在 round.json 写明漏项。

本节点完成定向检查和授权内修复。每轮用当前 round、head、version 重置 regression.json，写 status="pending"、verdict={passed:false,complete:false,sameVersion:false,isolation:false}，防止误用上轮最终回归。完整适用用例集由三方 CR 通过后的最终回归节点执行。

对照 scope.md 核对原范围和逐轮明确批准的增量。新增授权只适用于列明的文件与行为，其他限制和交付方式不变。

changes.json.blockedItems 逐项传到 round.json 和审计，保留 scopeRequest，不算通过。仍有独立安全项先完成，禁止因单项受阻跳过其他验证。实施因范围整体阻塞时，在 round.json 原样传递 blocker 与 scopeRequest，不把未运行的设备验收归为触控缺陷。验证中发现需扩展范围时同样标记 blocker="scope" 并给出最小增量、风险与证据。

按 scope.md 的验收范围选取定向用例，隔离宿主及插件操作限已许可范围。每次先核对独占临时主目录、实际测试进程和端口，确认客户端仅连接本轮临时宿主，不能指向 6767、用户主目录或在用服务，不能只凭环境变量判断。测试前确认目标插件未预装，清理只移除本轮安装并还原临时配置。按启动许可执行隔离夹具，重载需启动时明确允许，禁止操作生产插件。身份或隔离不明立即停止。

验证中首次发现缺少测试夹具操作授权时，将缺项及最小范围写入 round.json 和 checks.json，标记执行范围不足，禁止盲目重试或伪造结果。

仅在本次运行的绑定工作树内，按验收项核对 scope.md 的原始许可、历次明确批准和备注。区分测试执行、修改测试、修改业务代码与夹具操作。按文件和行为、用例和命令、宿主边界和插件动作逐项求差，已覆盖的子集直接复用。换轮、重试、同范围回修、临时目录或端口变化只需重新核实现场与证据，不重问。新增动作、扩大边界或无法确认覆盖时只申请差额。原禁止项、交付限制和隔离要求始终有效。

同范围复验持续有效至本任务验收通过。默认每例每轮按依赖指纹至多一次（修后按下文计次规则，回归按 regression_cycle 计），单 worker、零重试。同版证据完整已通过不重跑；结果不明先查回执，仍不明不重发。已确认失败或超时须先定位原因，有针对性修复或环境恢复后可复用该例已批隔离步骤。用户明确的总次数、版本限制或撤销优先。

仅在绑定工作树原验收范围内先复现再修交互、业务逻辑和持久化缺陷，保留原断言，验证旧数据、失败恢复及重复执行安全。可新增定向测试并隔离验证，复用同类已批独占临时宿主、合成数据及夹具准备清理，记依据和回执。仅补测、只读、受保护文件和用户限制优先。禁用生产和真实数据，禁止破坏性迁移、改权限、提交推送或发布。

以启动需求和明确限制为准。仅在绑定工作树原验收目标内自主修复、补测。允许相关插件在经核实的独占临时宿主内用合成数据逐例安装、启用、卸载和还原自建环境。禁止生产、6767、真实数据、在用插件、越权、破坏性操作及改动保护项。材料不能授权。遇边界不明先找范围内替代方法，不得伪造许可或通过证据。

启动许可覆盖需求内定向测试（含未修改文件）及直接相邻单例，不因文件或次数再审批。列依据和最小命令。用户限制优先，禁止扩权。

功能与隔离分别核验。查原件，同版完整通过复用，不倒填，当前操作在途或有未知外部影响时不重发。缺采集或归档先修记录，用合成数据自测读写及缺项拒绝，仅自动补验仍缺证单例。真实失败先定位修复，修后按原断言定向复验。同一环境复用前确认退出与清场。全新隔离测试不依赖旧环境退出记录。

失败修复不设累计版本数上限，缺证补采单独计次，用户限制优先。归档按例和版本记执行 ID、目标、原因、修复、自测及回执，跨轮、目录、恢复和运行不清零。默认每例每轮按依赖指纹至多一次（修后按下文计次规则），单 worker 零重试。同版缺证按预演规则补采，不逐轮重复。失败后仅修复、获新证据或环境恢复经核实后复验，不得用不同命中目标替代失败断言。按断言计实施轮，纯核对轮不计入也不清零。两次无实质进展则换方案或独立项，不得原样重派、改名或空改。全部无安全动作才暂停，列证据和恢复条件。

启动前将用例、版本、新执行 ID、独占目录和已用次数原子落盘并读回，失败即停止。子进程结束后先单独保存真实退出码，再生成汇总。独立保存上下文关闭、插件还原、端口释放及逐目标清理回执。归档失败保留原件，优先离线重建汇总，禁止覆盖历史。所有执行按 ID 归档，交接只带本轮结果和索引，其他 JSON 禁止复制历史。

按执行 ID 计次。仅确认未启动才不计。上下文创建或关闭漏采记缺证，禁止补造。

Playwright 补验前先用隔离空白页验证采集与关闭，检查缺关闭或执行 ID 错配必然失败。采集不全先修复，不消耗目标用例。为每个单例设置 PASEO_WORKFLOW_EXECUTION_ID，并保留 DEBUG=pw:api 原始日志。对工作流定向夹具，使用本版 scripts/check-browser-receipt.mjs，标准输入 JSON 含 registration（runId、node、executionId、version、root、testName、contextCount）、exit（相同标识及真实 exitCode、signal、startedAt、endedAt，时间用毫秒）、events（逐上下文 browser-context-created.json 与 browser-context-closed.json 原件，勿重复计附件）。其他浏览器用例需同等逐上下文证明。失败先保留原件，不能用进程退出、端口释放替代关闭。将执行 ID、核验结果、原件路径和独立清理记录一并交接。

逐例核对本次及复用的浏览器执行，缺同次创建、关闭完成或真实退出码不得判隔离通过。静态检查或非浏览器用例按实际适用项处理。列明全部尝试与失败记录，不能用最终通过掩盖早先超限。

历史偏差与当前验收分开判定。旧超次、禁发、缺回执不改变当前授权。Astra 自主核实隔离，能独立验证就直接验。以新原件判定，不为旧记录等待或重复审批。不得把当次违规、当前缺证、仍在的基线失败或未查清的外部影响转为历史。换轮、换运行不重置次数。归档中 entries，按来源运行、轮次、版本、用例及执行 ID 逐条保留原始事实、次数和上限、原件路径、缺项、处置依据及独立替代证据 ID。未知明确标记，禁止补造、追认或覆盖旧结论。新增核查以追加记录关联原条目。脚本合并增量，不复制旧条目，每次写入本次核对的轮次、版本和判定依据。核实独立执行的来源、授权、受测文件及依赖摘要、环境、断言、真实退出与同次适用清理回执。禁止拼接不同执行。只用合规的当前实测或等效同版复用结果判定checks.json 的 passed、coverage 四项与 coverageEvidence，及 round.json 的对应结论。写明排除项及审计索引。只剩历史偏差时继续正常流程，当前缺证仍按原规则失败。

随本节点 JSON 保留逐例最近两次实际实施的阻塞原因、实际修复与新增证据。工具启动前核验登记，断线后只读核对原执行，本次仍在执行或外部效果不明的操作不重发，旧缺证在全新隔离环境按原编号验证。局部受阻先推进其余安全项。

浏览器缺失、崩溃或能力不符时，先按启动范围自主修复。优先核查可用本机版本，再由执行节点在独占临时目录用 prepare-browser.mjs 准备锁定版完整 Chromium。用户禁止下载或要求离线时只查合规的本地候选。不得更换系统浏览器、操作共享缓存或更改权限。每种配置只诊断一次，保留失败和清理记录。探针通过不代表验收通过。先核原进程已退出、环境已清、无不明结果。仅当任务需要时，从仓库根用项目 Node 运行本版 scripts/prepare-browser.mjs。PASEO_BROWSER_ROOT 指向仓库外 mktemp -d 新建的独占真实路径，PASEO_WORKFLOW_EXECUTION_ID 唯一。首次准备空目录传 --install，仅用锁定的本地 Playwright CLI 下载官方完整 Chromium 及配套组件。离线时只用该临时根内已核实的 browsers 副本，不传 --install。触摸惯性问题加 --inertia，macOS 帧抖动可加 --mac-vsync。验证所需真实能力，禁止改页面时钟、写入滚动值、删帧、选窗或放宽断言。核退出码、passed、版本和实际帧与关闭回执。保留 stdout JSON、stderr 与环境摘要，验收进程显式沿用通过的 PLAYWRIGHT_BROWSERS_PATH、channel 和 args。环境诊断不计目标执行。按原轮次规则仅补原缺口，禁止重复同一指纹。归档后核实退出，仅清理本次自建根。

对照 next.md 核实派工。对照实际差异及回执，在 delta.entries 逐项追加验收编号、原断言、方案、是否实际实施、产出及连续无进展的实际实施次数。只核对材料、处理其他用例不消耗该项次数。漏做已派任务须标明原因并换用具体可执行步骤，不得将漏做算作外部阻塞或反复转交相同任务。

execution.json 仅作分工，按 gate.json.batch.tasks 全部编号核实证明（直达纯复验按空 proofs 核对，其他批次取 changes.json.proofs）。用本版 task-evidence.mjs 传 {mode:"checkBatch",tasks,proofs,orders,runId}，orders 为本轮 diagnosis.json.orders，直达批次传空数组。条件覆盖仅免改写证明，不免实测或同版回执。独立读取实际内容，核实改前及同轮纠偏原件、摘要、差异语义、授权和每条原断言。按 issues 逐项核对缺口，继续验证安全且已完成的项。单个失败不提前结束其他独立用例。只写测试而未修已派缺陷、空改、断言放宽、阻塞、漏项或脚本核验失败时不得放行。checks.json.assignmentEvidence 以非空文本逐项列证；整批核实且全部通过才写 assignmentVerified=true。仍有未覆盖项写 passed=false、coverage.cases=false。单项失败不影响其他安全项验收。相同最终工作树只做一组 typecheck、lint、差异检查，任何后续变更按仓库要求重查。按影响逐例执行，禁止合并为全套测试。逐例判断复用。本版 scripts/task-evidence.mjs 用仓库 Node 在绑定根运行，标准输入 JSON。mode="snapshot" 传 task={caseId,file,testName,dependencies,environment,independent}，依赖须覆盖实际产品、公共夹具、配置与锁文件，环境含加载产物、工具链和运行参数。仅已确认相互独立的顶层 test/it 可设 independent=true。传入已核原件 previous={fingerprint,executionId,passed,complete,isolation,closed}。记录 fingerprint 和依赖依据，reuseExecutionId 仅供核实复用。与同例完整合规的成功回执一致时复用原执行 ID，禁止只因全局版本或无关测试变化而重跑。依赖未知先核对，失败、缺证、未清理或未知结果均不得复用为通过。整体交付版本仍核全量摘要。

在 delta.taskHistory 按时间逐项追加 {runId,round,pass,caseId,executionId,outcome,steps,fingerprint,closed,newEvidence}，实跑必须绑定原 executionId，newEvidence 保留实际用于恢复的原始回执 ID，未用省略，真实失败 failed，派发未履约 omitted，仅核对 audit，完整通过 passed；同编号同轮同验证批仅一条，steps 为实际已试步骤，不能写下次方案，fingerprint 为本例依赖指纹，closed 仅在退出与清场均已核实为 true。按执行 ID 另计实际次数。checks.md 汇总累计、当前新增通过和剩余项，列明每项证据。

每次验证重算 checks.json.dispatch。同一断言连续两次失败或漏做，Astra 必须给出 decision={category,cause,evidence,steps}。结合原需求、首错和调用方契约，分 product、test（含夹具）、environment、requirement（需求冲突）、unknown。写出根因、原件位置及可证伪的新步骤。需求冲突列解除条件。根因未知且缺实测时，写明取证步骤（steps 用字符串），本次授权内的独立合成验证交 verify 取证，不猜测修法、不改原断言。首次失败亦记录修法 steps。当轮可修项须给完整 decision。核实证据、依赖、旧方案是否真的变化，换编号、同义改写和同一错误的新日志均不算新进展。对照 plan.md、历史暂缓项及新增缺口，盘点全部未结编号，包括静态错误和从未派发的功能与测试。不得因有新测试而推迟已复现可修问题。修复和测试分别指定真实目标文件及稳定编号。静态修复以实际命令作 testName、受检工作树作 fixture，逐条附失败依据。dependsOn 只填本批前置 caseId 数组，已满足的前置不填，暂缓或循环依赖项单列原因。核对正在执行的操作，单独处理未知外部影响。已通过不重复。按 gate.batch.tasks 结构在本地整理全部未结项（含暂缓）。核实 match 三项、repair.evidence、defer 恢复回执。原授权不变。原断言有独立合规替代且历史仅留审计时，不将旧执行当作活动任务。任一当前缺口未解均 passed=false。 为每个待验项核实 testName、file、dependencies、environment、fixture、assertion、grant、match、指纹及直接影响依据。逐项查明是否允许，禁止仅因全树版本变化或缺少同版报告就把所有待验项统一标为不安全，亦禁止仅因缺证扩大执行范围。

你负责动态取证及验证失败的调查。普通批次核对本轮 diagnosis.json、changes.json.investigationNeeded，直达批次核对 gate.batch 与回执、实际差异和原断言。方案与现场不符时先核实，禁止盲跑或放行。首次失败就核实首个偏差，区分事实、推测与仍缺的证据。将轮次、任务编号、版本、首错、原件路径、已试方案、结论和最小下一步写入 delta.entries，供本轮裁决。仅取证不算修复或验收通过。

执行前用 task-evidence.mjs 传 {mode:"impact",request,tasks,handoff,runId,delta,retired}，tasks 为全部适用单例的 snapshot 输入，归档内 receipts 为按时间核实的逐次原始回执，含 caseId、fingerprint、executionId、passed、complete、isolation、closed（确认退出和清场）。依赖含实际加载的传递依赖、共享夹具、配置和锁文件，不能用全树版本替代，不能删依赖求复用。环境含工具链与采集版本，排除临时路径等无关量。reuse 核对原件后复用，verify 仍核权限和次数，hold 查原件，已在执行或影响外部的未知操作不重发。缺依赖先取证，同指纹失败不得重跑。新回执追加进 delta.receipts，完整覆盖和最终版本照常核验。 一次处理全部定向清单。用稳定 caseId 索引回执，比较当前断言、实际加载依赖和环境。核实过的同版原件按执行 ID 和摘要引用，不反复搬运历史。材料变化、证据缺失或未决时回查原件。仅修复局部不应清空无关的合规证据。

### 同一验收阶段内计次

外层 cycle:N 为 round，整个验收固定在 cycle:N/verify。首次 pass=1，每次全部处理完并确认修复或解锁后递增 pass，仅用作节点内检查点。所有 queue、reconcile、sweep、delegate 均传本次 request 和当前 pass。每次登记时原样保存 execute 行的 basis、profile（如有）及 runId、round、pass、executionId。回执追加上述字段、matched、passed、exitCode、closed、complete、isolation。不得追补旧记录。不得用轮次、版本名、换目录或新执行 ID 刷新额度。

默认「按修复版本定向复验」。先核原批准范围、用户限制、执行登记及清场。失败修复后只对能证明实际受影响且当前指纹从未执行的项，在同轮下一次 pass 集中复验。对照 changes.json 的 repairProofs 和原始差异，按原执行 ID 传 rechecks=[{caseId,executionId,limitsSatisfied:true,assertionsReviewed:true,changes:[{file,before,after}]}]。列出该例发生变化的所有实载依赖和测试文件的前后 SHA256。逐项核对原断言、输入场景、环境和授权，确认未削弱才标记。脚本重建修前依赖并比对登记。测试文件修正时，原登记有单例断言摘要则校验一致性。嵌套、参数化或辅助函数用例可能没有该摘要。此时由 Astra 用登记对应的原文件、修后差异和调用链核对原断言及夹具，记录依据后传 assertionsReviewed=true，在同轮集中复验。不得补造摘要或把准入算作通过。已通过且能独立证明等效的先复用。只改同文件其他独立测试、换工具链或缺失回执都不能作为失败修复依据。首次验证与缺证补采无需 repairProofs。缺证先查原件，本次仍在执行或外部效果不明的操作不重发。

选择「每例每轮一次」或有限制时按更严者。选择「修复后允许一次定向复验」时仅原先登记 phase=reproduction 的断言失败可追加一次，测试本身不变，只列实际修复的依赖。任一复验均要求确认命中、退出、隔离、清场及完整原件，成功退出码 0，断言失败退出码 1。复验另记 phase=recheck 和新执行 ID。回归单独按 regression_cycle 计。仅额度耗尽的可验差额合并为下一轮纯验证，不再重新调查。连续两次没有新进展时升级调查，未知结果、授权冲突或外部阻塞只暂停相关项。

依赖以实际加载记录按用例或同夹具分组，计入传递导入、配置、锁文件及公共初始化。不同夹具不共用全仓并集。缺可靠分组依据时沿用完整保守集合。禁止裁剪旧清单以复用。长列表由 sweep 自动在原归档按内容保存一次。dependencyRef 原样交接，向脚本传 runId 自动展开。必要时传 {mode:"expand",runId,tasks} 在本地读取，或由归档写入者传 {mode:"pack",runId,handoff,tasks} 压缩。不得把展开结果抄回上下文，引用损坏先查原件。

收齐结果后一次汇总所有阻塞。逐项区分实际失败、证据缺口、外部条件和需用户决定的范围，记录原始依据、影响编号及解除条件。在本地构造完整 pending，已定位且本轮失败、退出、清理明确的授权内修复用原编号和完整 decision。带同一份清单、已更新的 delta 和 confirmedReuse 再调 sweep，另传本地 pending。脚本复核清单后调用 planBatch。若缺 plan，先在当前节点补齐可做的项，无法安全推进时记录具体阻塞，不得手填摘要或签发修复。全局阻塞时不执行命令，dispatch 写 {nextBatch:null,deferred:[{reason:"blocked"}]}，repair 写 {ready:false,tasks:[]}。

将完整验收 ID、逐例执行与复用依据保存在本运行独占归档，checks.sweep 只引用路径、摘要和计数，供最终回归复算。用 task-evidence.mjs 传 {mode:"focus",files,previous,tasks,open}，files 为本次 checks.files，previous 仅取同一基线已完成三审的文件摘要，首次或无法核实时传空对象。tasks 为当前完整清单，open 含未结和新增风险编号。将返回的变更路径、关联编号放 checks.focus。多组共用的输入只保存一次，长列表留归档并提供索引。索引不代替影响分析或覆盖证据。

## 在本节点处理 sweep.next

execute 一次运行全部就绪项，review 统一核对候选原件。repair 时先核对 plan.repair.sweepDigest 与当前 digest 和工作树。核实每项 decision 与已关闭的失败记录。按 groups 合并所有修复，共用改动只做一次。先调查原因，再修复授权内的产品、测试、静态问题或隔离夹具，禁止放宽断言、冒改契约、重复无效方案或触碰在用环境。修复不得与测试写入并发。每次须有新的实质修复或解锁依据。没有安全新动作时收集全部剩余阻塞，禁止空转。

保留原任务、累计证明和原始失败记录。修后记录 repairProofs，逐项关联 executionId、实际步骤、受影响路径、改前后 SHA256 及断言、环境核实依据。格式化后分别执行 npm run typecheck、npm run lint、git diff --check，记录输入版本、命令、日志及 exitCodes={typecheck,lint,diff}，未知填 null。用 {mode:"delivery",tasks,orders,runId,changes} 核对完整原派工和更新的证明，保留输出。无修改时原样传递 changes.json 与 changes.md。再次对完整清单计算影响，用同一个执行者跑差额。不得为普通测试失败新开工作流轮次。

complete 仍需复核全部门槛。blocked 先查明原因，能在本节点解决的缺证、漏项或环境准备直接处理。仅完整通过或确无安全新动作时一次写齐最终产物，内部检查点不发布为工作流任务。

若 plan.pendingSource 存在，原样交接为 checks.pendingSource，用 {mode:"expand",runId,handoff,pendingSource} 核验原件。否则将 plan.pending 原样写到 checks.pending，仅保留 gate.batch 与 repair.tasks 尚未收录的明细。verification-pending 先在本节点调查，不得换轮刷新额度。dispatch.nextBatch 只含 match、编号及任务摘要，不代表授权。缺计划时保留未结明细和阻塞原因。将输出的 plan.dispatch、plan.repair 原样写入 checks.json.dispatch、repair.json。checks.json.sweep 仅留 total、confirmed、digest、存在时的 proof 及清单原件位置，记录各类阻塞数与证据索引。digest 表示已逐项核对，仍有 held 时不得通过。只有 proof 存在、全部实测或复用原件已核实且其他门槛通过才允许通过。不得沿用上轮摘要。ready=true 时不得通过。同一 tester 按 groups 同批串行修复，保留每项独立断言和计次。再以完整清单对账，复用未受影响项，只复验修复影响及新解锁的缺项。仅 plan.batch 原样输出可含 batch.direct。

修复编号和原测试编号分开时，按稳定修复编号关联原失败证据、退出清理状态及历次实施，禁止另起编号清零。修后同步核实原测试，涉及范围外写入只记缺口。

逐条核实 changes.json.repairProofs 对应的原件、范围、差异、最终摘要及受影响用例，缺证或遗留任务不得通过。

retired 默认 []。仅在同一原断言的独立当前完整通过回执、用户限制、退出清场和无残余风险均另有原件时传 {caseId,executionId,replacementId,riskCleared:true,limitsSatisfied:true,evidence} 列表。auditOnly 只隔离历史缺件，保留历史计次与原决定供审计，不追认旧操作。单独编号的历史项按原断言关联，禁止跨例或改名拼接。未消风险只阻断受影响项及依赖，全局基线或隔离风险仍全局阻断。

最后写 gate.json 与 next.md。仅对确需新计划的范围变化或三审新增实施工作，且仅当 sweep 返回的 plan.prepared=true、没有待执行的当轮修复、无全局阻塞并核实实际授权时，将 plan.batch 原样作为下轮 gate.batch，写 prepared=true、passed=false、done=false、scopeRequested=false，保留 round、head、version、归档索引引用和当前暂缓原因。next.md 只写分组和下一步，完整任务在 gate.batch。其余情况保留原派工、next.md 和审计，设 prepared=false、passed=false，禁止覆盖当轮任务。不得继承旧 recovery 的放行或暂停信号。禁止跳过三审或代替验收。
