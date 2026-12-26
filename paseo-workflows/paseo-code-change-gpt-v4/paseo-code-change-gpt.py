# Paseo workflow v1
await workflow(r"""
{
  "version": 1,
  "autoOptimize": true,
  "nodes": [
    {
      "id": "request",
      "label": "填写修改需求",
      "kind": "approval",
      "question": "填写需求后自动实施、三方复审和最终回归。默认仅保留本地修改。允许需求内的业务及持久化修复、定向测试和独占临时宿主内相关插件的安装、启用、卸载及清理。请在限制中注明例外。只有选择远端推送才会在验收完成后再次请求确认。",
      "inputs": [],
      "fields": [
        {
          "key": "change",
          "label": "修改需求",
          "type": "text",
          "required": true
        },
        {
          "key": "acceptance",
          "label": "怎样算完成（选填）",
          "type": "text",
          "required": false
        },
        {
          "key": "limits",
          "label": "不能改的内容或兼容要求（选填）",
          "type": "text",
          "required": false
        },
        {
          "key": "fixture",
          "type": "text",
          "required": false,
          "label": "隔离测试附加限制（可选）"
        },
        {
          "key": "delivery",
          "label": "交付方式（默认仅保留本地修改）",
          "type": "choice",
          "required": false,
          "options": [
            "仅保留本地修改",
            "提交到本地分支",
            "提交并推送到 fork/main"
          ]
        }
      ],
      "onReject": "stop",
      "output": "request.json"
    },
    {
      "id": "scout",
      "label": "仓库预检与验收材料整理",
      "kind": "create-agent",
      "provider": "pi",
      "model": "kuafu/deepseek-v4.1-flash-1214",
      "thinking": "high",
      "access": "read-only"
    },
    {
      "id": "preflight",
      "label": "核对工作树，等待预检通过",
      "kind": "loop",
      "maxIterations": "unlimited",
      "until": {
        "file": "baseline.json",
        "key": "preflight",
        "equals": {
          "binding": true,
          "repository": true,
          "scope": true,
          "preserve": true
        }
      },
      "body": [
        {
          "id": "baseline",
          "label": "核对仓库，筛选适用的历史问题",
          "kind": "agent-turn",
          "agent": "scout",
          "prompt": "只从启动时绑定的工作区定位 Paseo 源码。核对 PASEO_WORKSPACE_ID、PASEO_AGENT_CWD、当前目录及 git rev-parse --show-toplevel；工作树以绑定的检出根为准。模板所在文件夹只提供流程定义。绑定缺失、目录消失、不是所需仓库或位置不一致时，将对应的 preflight 项设为 false 并记录原因，不搜索其他目录。把核实过的真实绝对路径写入 baseline.json 的 root。所有项目命令显式定位该根目录，遵守根目录和相关子目录的 AGENTS.md。用 workflow_read_artifact 读取所有声明输入，用 workflow_write_artifact 写齐本节点声明的每个输出，文件名按声明，JSON 写原始合法 JSON，不加代码围栏。中文简报。不得重启 6767 主服务、安装或热重载插件、替换桌面版或操作用户实际会话。 只读核查，不改项目文件或 Git 状态，不启动测试套件，不派生其他 Agent。\n读取 request.json 的 values.change、acceptance、limits 和备注，明确可观察的验收条件。记录 cwd、检出根、Paseo 包、分支、HEAD、fork 与 origin、已暂存、未暂存及未跟踪清单。分别核对 Git 上游和 Paseo 的 baseBranch，无法取得的字段注明未知。保留任务相关文件的初始摘要，用起始 HEAD 和初始状态判断本轮改动归属。阅读相关实现与测试。仓库应是 lxy12306/paseo 的本地源码，origin 可能指向 getpaseo/paseo。不要扫描无关文稿。\n输出 baseline.json，含 preflight、root、branch、head、fork、已有改动清单、阻塞原因。preflight 仅含四个布尔值，binding 表示绑定与检出一致，repository 表示项目与仓库正确，scope 表示需求和授权范围明确，preserve 表示能保护已有改动。逐项核实，四项均为 true 才能进入规划。不得用自己的只读权限、approval_policy、写探针结果或无法查询 baseBranch 推断后续节点不可写。不要尝试写文件或创建临时目录。实施 Agent 独立核实写权限，未核实的写权限只在 brief.md 注明待核实，不能据此否决预检。明确禁止实施的用户约束仍须遵守。不要输出旧的 ready 字段。brief.md 用不超过 400 字向规划者提供已核实的现状、关键文件与符号、相关测试入口、用户改动边界和未知项。不贴源码、日志或完整 diff。若受阻，仍交齐全部声明文件，说明需补充的最少信息。\n\n把下面的 Paseo 实战经验落实到 experience.md。先用本次需求、源码和当前构建行为判断适用性。历史提交只用于定位，避免把旧版本的限制永久写进新代码。每个相关场景写清“过去怎么出错、这次要守住什么、如何复现与判定、由谁核查”。无关项省略，全文尽量控制在 300 字内，不安排无关构建。若预检受阻，标记为待核实。按需提炼给后续节点，不把下列清单全文转发。\n• 工作区隔离。不要按面板比较结果或相对 origin 的领先数判断本次改动。涉及执行目录时，在隔离夹具中重放缺少 target 和 workspaceId 的旧草稿。移动父目录后，保存、审批、恢复、重试均应在写入和派发前拒绝，提示重新打开审批。检查独立工作区、同仓双树隔离和同目标互斥。\n• 本机环境。开发命令通常指向仓库 .dev/paseo-home，桌面端通常使用 ~/.paseo，主服务在 6767。旧包和新包都可能显示 0.21.3。区分源码提交、dist、桌面包内的 builtin-plugins、实际加载的插件目录，不能用一个版本号或开发环境通过来证明桌面已生效。\n• 独立插件。4b399d7b 中 Bunny 和 agent-orchestration 在仓库可编译，但复制出仓库会缺 @getpaseo/client 类型及传递依赖。ef126454 起 packages/server/scripts/build-plugins.mjs 将服务端依赖打入入口。核对当前构建链，不依赖本机临时补包。\n• 审批页。c1cda48a 解决了用户要离开面板读文件、手写结构化参数的问题。保持每个审批节点独立页面、内联材料、必要表单和确认/拒绝操作。填表后替换材料，确认旧请求被拒、输入保留，刷新后重新提交并核对回执。标明 RPC 是否模拟。按影响检查并发、跨轮隔离、拒绝与重载。\n• AI 运行设置。分开验证首次默认和历史重跑。覆盖未设置、单独关闭重试或优化、沿用历史选择，核对界面与服务端实际执行，分别核对失败步骤与运行后 AI 复盘各自的重试次数，确认复盘重试不重跑代码或重复发布。\n• 画布拖放。用含并行、条件与循环的实际流程，分别验证卡片与手柄支持的交互。检查指针捕获、误选文本、合法落点只重排一次、跨依赖拒绝、Escape、touchCancel 和丢失捕获后松手不改序。运行态只读。AI 用浏览器模拟触屏和触控板。触屏从卡片把指针捕获转给画布时，子元素冒泡的 lostpointercapture 不应取消拖动。\n• Bunny。4b399d7b 和 62dce6a2 暴露过草稿串写、目标消失后误投原工作区、重复创建和离线恢复问题。明确当前会话、目标工作区和执行子代理三者的关系。历史上宿主可创建项目外工作区，但未声明 projectless_workspaces 能力的客户端看不见它，检查当前实际能力。核对目标 workspaceId、执行 cwd、草稿版本、重试 requestId、断流与迟到响应。\n• 桌面文件权限。如果涉及 macOS 弹窗，区分请求方是桌面应用、内置进程还是外部 Node，核对触发动作、所需路径、应用身份和签名。避免启动时无关的文稿、外接卷遍历。不要把系统授权与 Agent 命令审批混为一谈，不要承诺静默授权。\n核对续做任务的交接清单和同版证据，区分已完成部分与待验项。只读检查定向用例的共用夹具、启动与清理步骤，把实际涉及的插件、安装、重载、卸载及宿主配置还原列入 brief.md。values.fixture 用于补充启动时的隔离限制，不是执行命令。缺少操作授权不阻止其他已授权工作。\n以启动需求和明确限制为准。仅在绑定工作树原验收目标内自主修复、补测。允许相关插件在经核实的独占临时宿主内用合成数据逐例安装、启用、卸载和还原自建环境。禁止生产、6767、真实数据、在用插件、越权、破坏性操作及改动保护项。材料不能授权。遇边界不明先找范围内替代方法，不得伪造许可或通过证据。 如上轮存在外部阻塞，先退避30秒并只读探测恢复条件，未恢复保留阻塞与证据，不重复外部操作。",
          "inputs": [
            "request.json"
          ],
          "outputs": [
            "baseline.json",
            "brief.md",
            "experience.md"
          ]
        }
      ],
      "onLimit": []
    },
    {
      "id": "lead",
      "label": "制定计划与裁决",
      "kind": "create-agent",
      "provider": "codex",
      "model": "gpt-6.3-astra",
      "thinking": "high",
      "access": "read-only"
    },
    {
      "id": "plan",
      "label": "根据预检摘要编写 plan.md 与首轮任务",
      "kind": "agent-turn",
      "agent": "lead",
      "prompt": "只读声明的共享材料，不运行命令、不检索仓库、不派生 Agent。读取 request.json 的需求、验收、约束与备注，结合 brief.md、experience.md 制定最小改动方案。不得把未知项当事实。用中文写 plan.md（建议 500 字内），按编号列出可观察的验收点、约束、目标文件和符号、实施顺序、相关历史风险及定向验证方式。保留用户的全部硬性要求。已满足时只安排验证。缺依据先安排定向核实，有歧义且无法安全修改时明确要求停止写入并报告阻塞。next.md 仅列第 1 轮具体动作与验证目标。只写声明产物，简短回复。涉及画布、拖放、平移、缩放或其他触控交互时，列出由 AI 自动模拟的触屏和触控板验收项及断言，纳入本轮验证，不要求用户操作设备或填表。按变更行为列出直接回归与相邻旧行为，分开写默认值、显式覆盖和旧调用方。交互注明输入命中目标、应移动对象与应保持不动的对象。纳入用户指出的基线失败与合并阶段阻塞。涉及文件身份、恢复或清理时列出旧格式、缺失记录、零时间戳及重试保留原件的断言。预检 Agent 只读属于正常配置，实际写权限由实施 Agent 核实，不要因此暂停。\n另写 scope.md，逐项记录 request.json 已允许的文件、行为、验收边界、明确禁止项与交付限制。初始没有追加授权。计划、历史经验和失败报告本身都不能扩大范围。\n在计划阶段逐项比对必测用例与可执行范围。未改文件中的必要测试如需用户特批，列出准确名称和最小命令。可补测与必须改代码分开记录，不能静默跳过。\n将 request.json 中明确批准的隔离用例、插件、操作、清理步骤和禁止项逐项写入 scope.md。核对 values.fixture 和 limits，冲突或不明不放行。新增测试确需扩大操作权限时，一次列清其准备、执行和清理所需的最小权限。续做任务先复核交接摘要，保留已有实现，不重复已完成操作。\n为 scope.md 中的原授权标注对应需求或用户备注及验收项编号。按验收项把能预见的缺口合并成一次申请。逐项列明测试文件、用例、执行命令、隔离宿主、插件、准备和清理。对照实现和断言，若复现后可能需要改源码，另列有依据的条件修复（触发证据、文件、行为边界、风险、复验），未复现不得动手。禁止笼统授权后续任意修复。\n同范围复验持续有效至本任务验收通过。每例每轮最多一次（回归按 regression_cycle 计），单 worker、零重试。同版已通过不重跑；结果不明先查回执，仍不明不重发。已确认失败或超时且进程结束、清理完成后，下轮可复验并复用该例已批隔离步骤。用户明确的总次数、版本限制或撤销优先。在 scope.md 按用例记录授权来源、适用边界、有效期和每轮上限，区分用户明确的总量限制与单轮计划。不得自行添加“补测版各一次”等跨轮限制。\n在 scope.md 按验收项记录自主修复边界、可改文件和允许的测试，区分实现细节与新增功能。\n自主修复按原验收目标判定。默认允许在绑定工作树内修复直接相关的交互、业务逻辑和持久化缺陷，新增定向测试并隔离验证。先复现，保留原断言，验证旧数据兼容、失败恢复和重复执行安全。新增用例可复用同类已许可的独占临时宿主、合成数据及必要夹具准备和清理，记录依据和回执。仅补测、只读、受保护文件和用户明确限制优先。不得据此操作生产或真实数据、破坏性迁移、变更权限、提交推送或发布。\n以启动需求和明确限制为准。仅在绑定工作树原验收目标内自主修复、补测。允许相关插件在经核实的独占临时宿主内用合成数据逐例安装、启用、卸载和还原自建环境。禁止生产、6767、真实数据、在用插件、越权、破坏性操作及改动保护项。材料不能授权。遇边界不明先找范围内替代方法，不得伪造许可或通过证据。 将启动时的自主修复和隔离测试范围逐项写入 scope.md。",
      "inputs": [
        "request.json",
        "brief.md",
        "experience.md"
      ],
      "outputs": [
        "plan.md",
        "next.md",
        "scope.md"
      ]
    },
    {
      "id": "engineer",
      "label": "实现与验证",
      "kind": "create-agent",
      "provider": "pi",
      "model": "kuafu/deepseek-v4.1-flash-1214",
      "thinking": "high",
      "access": "write"
    },
    {
      "id": "logic",
      "label": "功能与数据审查员",
      "kind": "create-agent",
      "provider": "antigravity",
      "model": "gemini-4-neon",
      "thinking": "medium",
      "access": "read-only"
    },
    {
      "id": "compat",
      "label": "交互与兼容审查员",
      "kind": "create-agent",
      "provider": "antigravity",
      "model": "gemini-4-neon",
      "thinking": "medium",
      "access": "read-only"
    },
    {
      "id": "evidence",
      "label": "测试与回归审查员",
      "kind": "create-agent",
      "provider": "codex",
      "model": "gpt-6.2-sol",
      "thinking": "medium",
      "access": "read-only"
    },
    {
      "id": "cycle",
      "label": "实现与复审，直到验收通过或遇到阻塞",
      "kind": "loop",
      "maxIterations": "unlimited",
      "until": {
        "file": "gate.json",
        "key": "passed",
        "equals": true
      },
      "body": [
        {
          "id": "implement",
          "label": "实现需求或复现并修复上轮问题",
          "kind": "agent-turn",
          "agent": "engineer",
          "prompt": "仅在 baseline.json 核实的 root 工作，遵守适用的 AGENTS.md。保护原有改动，不切分支、不另建工作区、不提交或推送、不操作生产会话、6767 主服务、在用插件或桌面安装，不派生 Agent。按节点路径 cycle:N 取轮次，覆盖本轮声明产物，中文简报。\n启动测试守护进程或浏览器前，在仓库外用 mktemp -d 新建本轮独占目录，显式设置 TMPDIR、E2E_PASEO_HOME、Playwright --output 和日志到其不同子目录。核对真实路径及全部祖先，禁止落入任何 Git 检出、.dev、生产目录或经符号链接指回这些位置，不复用旧脚本中的目录。归档或清理前核对工作区 ID、实际目录和所属 worktree，限本轮创建的临时目标，绝不删除上级检出。无法确认隔离或发现意外删除时立即停止，保留现场并报告阻塞。\n先读 request.json 和 next.md，按授权范围复核绑定、HEAD、用户改动与计划。仅在允许实施时，由你在当前会话核实实际写权限。对计划修改的文件和父目录核查可写性，新增文件核对最近已存在的父目录。不要改权限或触碰无关文件。需隔离验收时按上面的规则实际创建独占临时目录。将核查范围、实际结果和错误证据写入 changes.md。不得根据预检 Agent 的权限推断本节点权限。确有写入被拒或隔离失败时停止，不提权、不绕过，写齐 changes.md 和 changes.json，status=\"blocked\"，写明原因与恢复条件。\n首轮按 plan.md 的验收编号实施，后续只针对裁决中的问题和受影响路径读 diff、复现、补测试、修根因。复用同会话已有计划，不重复扫描。核对分支、HEAD 和用户改动，冲突、范围不清或计划要求暂停时停止写入。恢复时先核实已完成工作。按需查协议、路由、插件规范，保留跨平台兼容。按计划只复现相关风险。涉及拖放时区分点击、拖动、取消和松手，检查残留拖动与误选。禁止放宽断言、吞错、延长等待来掩盖失败。\nchanges.json 写 round、status（implemented/unchanged/blocked）、本次累计 files（相对路径，含新建、删除）、本轮变动与阻塞原因。changes.md 用短表记录验收编号、改动位置、上轮问题处置和剩余风险，不贴源码和日志。在 changes.md 记录实际隔离路径、归档目标和清理结果，没启动相关测试时注明。\n对照 scope.md 核对原范围和逐轮明确批准的增量。新增授权只适用于列明的文件与行为，其他限制和交付方式不变。\n需要在范围外改代码才能完成原验收时，停止越界写入，保留已完成工作，changes.json 写 status=\"blocked\"、blocker=\"scope\" 和 scopeRequest（原因、复现证据、最小文件清单、拟改行为、风险及复验项）。权限不足、隔离失败、基线冲突、意外删除或明确禁止的操作不能当作可扩展范围。获批后先复核工作树、HEAD 和已完成步骤，只补获准缺项，避免重复外部操作。\n仅按 scope.md 中明确记录的用例、插件和操作执行隔离测试。每次先核对独占临时主目录、实际测试进程和端口，确认客户端仅连接本轮临时宿主，不能指向 6767、用户主目录或在用服务，不能只凭环境变量判断。测试前确认目标插件未预装，清理只移除本轮安装并还原临时配置。按启动许可执行隔离夹具，重载需启动时明确允许，禁止操作生产插件。身份或隔离不明立即停止。\n在运行定向测试前核对共用夹具和清理流程。按工作区、同类用例、插件和动作比对已有授权，覆盖的操作直接复用，不按轮次重复申请。若仅缺独占测试宿主的插件操作许可，先完成其他可做项，changes.json 写 status=\"blocked\"、blocker=\"operation_constraint\"，逐项列出缺失的操作、准确用例、命令、隔离核验、风险和清理。不得把生产限制、隔离失败或系统拒绝归入此类。新增用例在自主修复范围内直接执行，仅对新增且未获许可的夹具操作申请差额。\n仅在本次运行的绑定工作树内，按验收项核对 scope.md 的原始许可、历次明确批准和备注。区分测试执行、修改测试、修改业务代码与夹具操作。按文件和行为、用例和命令、宿主边界和插件动作逐项求差，已覆盖的子集直接复用。换轮、重试、同范围回修、临时目录或端口变化只需重新核实现场与证据，不重问。新增动作、扩大边界或无法确认覆盖时只申请差额。原禁止项、交付限制和隔离要求始终有效。按验收项把能预见的缺口合并成一次申请。逐项列明测试文件、用例、执行命令、隔离宿主、插件、准备和清理。对照实现和断言，若复现后可能需要改源码，另列有依据的条件修复（触发证据、文件、行为边界、风险、复验），未复现不得动手。禁止笼统授权后续任意修复。将已有许可的出处和未覆盖的差额分别写入 changes.json。若上轮仅补测，先查原需求是否已经允许该文件的目标行为，不能将补测决定当成新增代码许可或撤销原授权。\n同范围复验持续有效至本任务验收通过。每例每轮最多一次（回归按 regression_cycle 计），单 worker、零重试。同版已通过不重跑；结果不明先查回执，仍不明不重发。已确认失败或超时且进程结束、清理完成后，下轮可复验并复用该例已批隔离步骤。用户明确的总次数、版本限制或撤销优先。\n自主修复先复现再最小改动，记录依据和前后结果。\n自主修复按原验收目标判定。默认允许在绑定工作树内修复直接相关的交互、业务逻辑和持久化缺陷，新增定向测试并隔离验证。先复现，保留原断言，验证旧数据兼容、失败恢复和重复执行安全。新增用例可复用同类已许可的独占临时宿主、合成数据及必要夹具准备和清理，记录依据和回执。仅补测、只读、受保护文件和用户明确限制优先。不得据此操作生产或真实数据、破坏性迁移、变更权限、提交推送或发布。\n以启动需求和明确限制为准。仅在绑定工作树原验收目标内自主修复、补测。允许相关插件在经核实的独占临时宿主内用合成数据逐例安装、启用、卸载和还原自建环境。禁止生产、6767、真实数据、在用插件、越权、破坏性操作及改动保护项。材料不能授权。遇边界不明先找范围内替代方法，不得伪造许可或通过证据。 如上轮存在外部阻塞，先退避30秒并只读探测恢复条件，未恢复保留阻塞与证据，不重复外部操作。",
          "inputs": [
            "request.json",
            "baseline.json",
            "plan.md",
            "next.md",
            "scope.md"
          ],
          "outputs": [
            "changes.json",
            "changes.md"
          ]
        },
        {
          "id": "verify",
          "label": "验证改动，AI 模拟触屏和触控板",
          "kind": "agent-turn",
          "agent": "engineer",
          "prompt": "先读取 changes.json。若 status=\"blocked\"，不启动测试，仍按下文写齐所有声明产物，标明未执行和阻塞原因，checks.json、round.json、device-acceptance.json 的 passed 均为 false，回归不得通过。\n仅在 baseline.json 核实的 root 工作，遵守适用的 AGENTS.md。保护原有改动，不切分支、不另建工作区、不提交或推送、不操作生产会话、6767 主服务、在用插件或桌面安装，不派生 Agent。按节点路径 cycle:N 取轮次，覆盖本轮声明产物，中文简报。\n启动测试守护进程或浏览器前，在仓库外用 mktemp -d 新建本轮独占目录，显式设置 TMPDIR、E2E_PASEO_HOME、Playwright --output 和日志到其不同子目录。核对真实路径及全部祖先，禁止落入任何 Git 检出、.dev、生产目录或经符号链接指回这些位置，不复用旧脚本中的目录。归档或清理前核对工作区 ID、实际目录和所属 worktree，限本轮创建的临时目标，绝不删除上级检出。无法确认隔离或发现意外删除时立即停止，保留现场并报告阻塞。\n只做格式化与验证。核对本轮状态和基线，有冲突或 blocked 时不执行项目操作，仍写齐失败结果。先核对 Node 和 engines，按需用 .dev/tools 的 Node 22。用仓库 npm 脚本格式化本次文件，不动无关内容。只跑本次修改对应的具体测试文件或用例，禁止全量测试和重复跑同版已通过套件。执行 npm run typecheck、npm run lint、git diff --check，核对暂存区与新文件。跨包声明过期先按仓库说明重建。长输出留在本次隔离日志中，只读失败段和摘要。\n按 plan.md 和 experience.md 验证适用场景。界面改动用隔离主机跑定向浏览器用例，确认命中，保留入口、填写、成功及相关异常态截图，按需覆盖窄屏和暗色。涉及插件分发时核对 build-plugins.mjs 和 scripts/builtin-plugins-dist.test.mjs，把构建产物复制到仓库外验证独立启动，清除 NODE_PATH 后测内置加载器，区分隔离构建和生产安装。涉及拖放时用真实指针事件，保留拖前、落点、松手后三张截图，核对保存顺序、取消后无残拖和运行态只读。桌面打包改动须验证最终包，不操作生产环境。\nchecks.json 记录 round、head、version、files（相对路径到最终 SHA-256 的映射，删除记 deleted）、命令、退出码、适用场景与证据、阻塞原因、布尔 passed。用按路径排序的 files 紧凑 JSON（UTF-8，中文不转义，无空格或尾换行）的 SHA-256 作 version。按 changes.json 逐项核对摘要，关联本轮 round、head、version。仅复用同版本已通过的检查，命令标明 reused 或 executed，优先补测未覆盖的失败路径。范围扩大时补查新增风险。自动验证失败、缺证、未验证、轮次或版本不符一律不通过。触控模拟失败或缺证必须判失败，已知实机故障也不得放行。checks.md 按验收编号给出预期、实际结果、证据路径和限制，区分实测、模拟、推断。round.json 只写 round、head、version、passed（与 checks.json 一致）、status、各验收编号的结论、关键证据位置、失败原因和上轮修复结果，说明文字尽量在 350 字内。不贴日志、diff 或逐文件摘要。\nAI 在隔离浏览器中自行模拟触屏和触控板，不等待人工操作。涉及工作流画布或编辑器手势时，在 root 运行 node paseo-workflows/canvas-qa/simulate.mjs，核对退出码、输出目录的 result.json 和截图。其他触控改动用等效脚本覆盖实际改动入口。用浏览器触摸输入点选、拖放、边缘平移、touchCancel；触控板用滚轮和带 Ctrl 的滚轮模拟双指平移和捏合，检查锚点、恢复视图、松手与 Esc 取消。核对合法落点只移动一次、非法落点不变、无残拖、运行态只读。不得仅用鼠标冒充触屏或把模拟称为实机实测。\n每轮覆盖 device-acceptance.json，写 round、head、version、mode、touchscreen、trackpad、证据路径、失败原因和布尔 passed。mode=simulation 时两类模拟均命中适用断言且有同版证据才通过。仅当需求和改动均与触控无关，允许 mode=not_applicable 并写明依据后设 passed=true。未执行、环境异常或证据不全时设 false，将原因同步到 checks.md 和 round.json，交给自动修复。\n覆盖核对：按 plan.md 和相对基线的累计改动列出必测用例，包含受影响的既有用例及参数化分支。将测试报告的实际通过用例名与清单比对。仅有退出码、文件名或部分命中不能证明覆盖。漏选、跳过、超时或版本不符时只补跑缺项，不扩大到全量测试。修改复盘重试时，定向覆盖 workflow.test.ts 的 post-run optimization retry、structured review retry resolves、legacy Python review retry 和 review backoff doubles，分别核实默认、旧开关关闭、双向独立覆盖、退避取消与实际尝试次数。\n涉及画布滚动时，在隔离宿主跑 plugin-workspace-panels.spec.ts 的 scrolls the compact panel through 和 opens a workflow from Command Center, edits a canvas node 两例。模拟脚本须同时记录直接窄屏和宽转窄的 compact-wheel、compact-touch，核对画布空白命中、起点和外层位移。宽屏核对节点相对画布位移与外层静止。区分触摸惯性和滚轮，不降低阈值掩盖失败。\n基线核对：记录适用的已知失败、基线与当前结果、运行环境及证据。基线也失败只能说明问题可能已存在，不能豁免。失败仍在、已知阻塞未复验或范围外待处理时 baseline=false，写入 round.json 并交修复或阻塞分支。在授权范围内修复并复验通过，或没有适用的基线失败且写明依据，才设 baseline=true。不得为核对基线切换工作树或覆盖本地修改。\nchecks.json 另写 coverage（仅含 cases、gestures、baseline、isolation 四个布尔值）与 coverageEvidence 对象。后者的四个字段均须为非空字符串，cases 写必测清单、实际通过用例、缺项与同版报告路径，gestures 写手势命中、位移与报告路径，baseline 写基线对照结果，isolation 写实施与验证的实际隔离路径、归档目标和清理结果。未执行或不适用时在相应字段说明原因，不得以布尔值或占位符代替。隔离措施全部安全或有明确不适用依据才设 isolation=true。cases 仅在必测用例全部命中通过时为 true，gestures 仅在全部相关输入断言通过时为 true。确实不适用的项需写明原因才可为 true。任一为 false 或缺证则 checks.json 和 round.json 的 passed=false，并在 round.json 写明漏项。\n本节点只做定向检查。每轮用当前 round、head、version 重置 regression.json，写 status=\"pending\"、verdict={passed:false,complete:false,sameVersion:false,isolation:false}，防止误用上轮最终回归。完整适用用例集由三方 CR 通过后的最终回归节点执行。\n对照 scope.md 核对原范围和逐轮明确批准的增量。新增授权只适用于列明的文件与行为，其他限制和交付方式不变。\n实施因范围阻塞时，在 round.json 原样传递 blocker 与 scopeRequest，不把未运行的设备验收归为触控缺陷。验证中发现需扩展范围时同样标记 blocker=\"scope\" 并给出最小增量、风险与证据。\n仅按 scope.md 中明确记录的用例、插件和操作执行隔离测试。每次先核对独占临时主目录、实际测试进程和端口，确认客户端仅连接本轮临时宿主，不能指向 6767、用户主目录或在用服务，不能只凭环境变量判断。测试前确认目标插件未预装，清理只移除本轮安装并还原临时配置。按启动许可执行隔离夹具，重载需启动时明确允许，禁止操作生产插件。身份或隔离不明立即停止。\n验证中首次发现缺少测试夹具操作授权时，将缺项及最小范围写入 round.json 和 checks.json，标记执行范围不足，禁止盲目重试或伪造结果。\n仅在本次运行的绑定工作树内，按验收项核对 scope.md 的原始许可、历次明确批准和备注。区分测试执行、修改测试、修改业务代码与夹具操作。按文件和行为、用例和命令、宿主边界和插件动作逐项求差，已覆盖的子集直接复用。换轮、重试、同范围回修、临时目录或端口变化只需重新核实现场与证据，不重问。新增动作、扩大边界或无法确认覆盖时只申请差额。原禁止项、交付限制和隔离要求始终有效。\n同范围复验持续有效至本任务验收通过。每例每轮最多一次（回归按 regression_cycle 计），单 worker、零重试。同版已通过不重跑；结果不明先查回执，仍不明不重发。已确认失败或超时且进程结束、清理完成后，下轮可复验并复用该例已批隔离步骤。用户明确的总次数、版本限制或撤销优先。\n自主修复按原验收目标判定。默认允许在绑定工作树内修复直接相关的交互、业务逻辑和持久化缺陷，新增定向测试并隔离验证。先复现，保留原断言，验证旧数据兼容、失败恢复和重复执行安全。新增用例可复用同类已许可的独占临时宿主、合成数据及必要夹具准备和清理，记录依据和回执。仅补测、只读、受保护文件和用户明确限制优先。不得据此操作生产或真实数据、破坏性迁移、变更权限、提交推送或发布。\n以启动需求和明确限制为准。仅在绑定工作树原验收目标内自主修复、补测。允许相关插件在经核实的独占临时宿主内用合成数据逐例安装、启用、卸载和还原自建环境。禁止生产、6767、真实数据、在用插件、越权、破坏性操作及改动保护项。材料不能授权。遇边界不明先找范围内替代方法，不得伪造许可或通过证据。",
          "inputs": [
            "baseline.json",
            "plan.md",
            "changes.json",
            "experience.md",
            "changes.md",
            "scope.md",
            "request.json"
          ],
          "outputs": [
            "checks.json",
            "checks.md",
            "round.json",
            "device-acceptance.json",
            "regression.json"
          ]
        },
        {
          "id": "device_review",
          "label": "触控模拟通过或确认不适用",
          "kind": "condition",
          "condition": {
            "file": "device-acceptance.json",
            "key": "passed",
            "equals": true
          },
          "whenTrue": [
            {
              "id": "coverage_check",
              "label": "核对回归用例、手势与基线阻塞",
              "kind": "condition",
              "condition": {
                "file": "checks.json",
                "key": "coverage",
                "equals": {
                  "cases": true,
                  "gestures": true,
                  "baseline": true,
                  "isolation": true
                },
                "requiredText": [
                  "coverageEvidence.cases",
                  "coverageEvidence.gestures",
                  "coverageEvidence.baseline",
                  "coverageEvidence.isolation"
                ]
              },
              "whenTrue": [
                {
                  "id": "verified",
                  "label": "本轮验证通过后再并行复审",
                  "kind": "condition",
                  "condition": {
                    "file": "checks.json",
                    "key": "passed",
                    "equals": true
                  },
                  "whenTrue": [
                    {
                      "id": "reviews",
                      "label": "三位 Agent 并行只读审查",
                      "kind": "parallel",
                      "branches": [
                        [
                          {
                            "id": "review_logic",
                            "label": "功能与数据复审",
                            "kind": "agent-turn",
                            "agent": "logic",
                            "prompt": "只读 baseline.json 指定仓库，遵守 AGENTS.md，不执行测试、不改项目或 Git、不派生 Agent。按节点路径 cycle:N 对照 checks.json，独立核对实际 HEAD、文件清单及哈希（含新建和删除），按路径排序的 files 紧凑 JSON（UTF-8，中文不转义，无空格或尾换行）取 SHA-256 复核 version。首轮查实际 diff 和必要上下文，后续按变化的文件和受影响调用链增量复查，缺上下文再补读。对照验收点检查功能和数据流，重点核对异步顺序、稳定 ID、取消、重试幂等、错误恢复、数据保留与并发副作用。\n覆盖本轮 logic.json，写 round、head、version、passed 布尔值、findings、未核实范围。版本不符、缺少适用的模拟证据或错误跳过触控验收均不通过。只列有证据的实质问题，附验收编号、文件行号、触发条件、影响和修复建议。无问题写空数组，结论简短，不复制代码、日志或哈希清单。\n对照 scope.md 核对原范围和逐轮明确批准的增量。新增授权只适用于列明的文件与行为，其他限制和交付方式不变。",
                            "inputs": [
                              "baseline.json",
                              "plan.md",
                              "checks.json",
                              "scope.md"
                            ],
                            "outputs": [
                              "logic.json"
                            ]
                          }
                        ],
                        [
                          {
                            "id": "review_compat",
                            "label": "交互与兼容复审",
                            "kind": "agent-turn",
                            "agent": "compat",
                            "prompt": "只读 baseline.json 指定仓库，遵守 AGENTS.md，不执行测试、不改项目或 Git、不派生 Agent。按节点路径 cycle:N 对照 checks.json，独立核对实际 HEAD、文件清单及哈希（含新建和删除），按路径排序的 files 紧凑 JSON（UTF-8，中文不转义，无空格或尾换行）取 SHA-256 复核 version。首轮查实际 diff 和必要上下文，后续按变化的文件和受影响调用链增量复查，缺上下文再补读。沿真实用户入口检查交互、平台差异、目标工作区、旧版流程与协议兼容。后端改动重点核对调用方与共享契约。\n覆盖本轮 compat.json，写 round、head、version、passed 布尔值、findings、未核实范围。版本不符、缺少适用的模拟证据或错误跳过触控验收均不通过。只列有证据的实质问题，附验收编号、文件行号、触发条件、影响和修复建议。无问题写空数组，结论简短，不复制代码、日志或哈希清单。\n对照 scope.md 核对原范围和逐轮明确批准的增量。新增授权只适用于列明的文件与行为，其他限制和交付方式不变。",
                            "inputs": [
                              "baseline.json",
                              "plan.md",
                              "checks.json",
                              "device-acceptance.json",
                              "scope.md"
                            ],
                            "outputs": [
                              "compat.json"
                            ]
                          }
                        ],
                        [
                          {
                            "id": "review_evidence",
                            "label": "测试与回归复审",
                            "kind": "agent-turn",
                            "agent": "evidence",
                            "prompt": "只读 baseline.json 指定仓库，遵守 AGENTS.md，不执行测试、不改项目或 Git、不派生 Agent。按节点路径 cycle:N 对照 checks.json，独立核对实际 HEAD、文件清单及哈希（含新建和删除），按路径排序的 files 紧凑 JSON（UTF-8，中文不转义，无空格或尾换行）取 SHA-256 复核 version。首轮查实际 diff 和必要上下文，后续按变化的文件和受影响调用链增量复查，缺上下文再补读。对照 experience.md 与 checks.md 核查用例是否命中、断言能否捕获原故障、证据版本与实际结果、截图及独立分发环境。核对 round.json 是否忠实反映验证结果。\n覆盖本轮 evidence.json，写 round、head、version、passed 布尔值、findings、未核实范围。版本不符、缺少适用的模拟证据或错误跳过触控验收均不通过。只列有证据的实质问题，附验收编号、文件行号、触发条件、影响和修复建议。无问题写空数组，结论简短，不复制代码、日志或哈希清单。核实 device-acceptance.json 中的触屏与触控板模拟确实执行、断言命中，或不适用理由成立。从累计 diff 独立反查受影响旧用例和参数化分支，逐项比对 coverageEvidence 与原始用例报告。核对手势目标和实际滚动容器，检查宽转窄及惯性干扰。发现漏选、错靶、跳过或以整页滚动代替画布平移，判不通过。独立核对已知基线失败是否消除。评估改动对相邻旧用例和跨平台夹具的影响。将需要补跑的同文件与关联用例写入 evidence.json 的 regressionScope，供最终回归使用。对照 changes.md 和 coverageEvidence 核实测试目录与归档边界，隔离证据缺失或异常删除未查清时不通过。\n对照 scope.md 核对原范围和逐轮明确批准的增量。新增授权只适用于列明的文件与行为，其他限制和交付方式不变。",
                            "inputs": [
                              "baseline.json",
                              "plan.md",
                              "checks.json",
                              "experience.md",
                              "checks.md",
                              "round.json",
                              "device-acceptance.json",
                              "changes.md",
                              "scope.md"
                            ],
                            "outputs": [
                              "evidence.json"
                            ]
                          }
                        ]
                      ]
                    },
                    {
                      "id": "adjudicate",
                      "label": "裁决三方意见与验收结果",
                      "kind": "agent-turn",
                      "agent": "lead",
                      "prompt": "只读声明的共享材料，不运行命令、翻查仓库或派生 Agent。依据 plan.md 编号和节点路径 cycle:N 裁决。缺证或分歧交给实现与验证 Agent 定向核实，不自行做大范围调查。覆盖 next.md（下一轮编号、最小修正、复现和补验步骤，结束时写结论），最后覆盖 gate.json，含 round、head、version、布尔 done 和 passed、简短 reason 与验收编号对应的裁决依据。可修时 done=false、passed=false；遇外部阻塞、需用户决定实施方案、无法安全继续时 done=true、passed=false。禁止把缺失或过期的证据视为通过。简短回复。\n对照 round.json 与三份独立意见，核对轮次、head、version 和验证结果。合并重复问题，列出各方结论与排除误报的证据，禁止多数票放行。仅当本轮版本一致、验证明确通过、全部自动验收点及适用风险有证据、适用的触屏和触控板模拟有同版本通过证据、三方意见均核实且无待修问题时 done=true、passed=true。模拟通过仅表示浏览器验证通过，已知实机故障必须修复。证据复审必须明确核实必测用例与实际命中范围，漏项先补验。已知阻塞不得以基线同样失败为由放行。通过只表示三方 CR 通过，仍须进行最终回归，不能直接交付。\n先区分自主修复和实际扩围。若需扩大代码或测试执行范围，在 next.md 列出原因、证据、最小增量、命令、风险与复验项，gate.json 写 scopeRequested=true、done=false、passed=false。其余情况 scopeRequested=false。可自行修复、补测或调整方法时持续回修，不因轮次或无进展结束。外部前提缺失或无法安全继续时写 done=true、passed=false，仅等待条件恢复。只有三方通过才可写 passed=true。\n检查 scope.md，区分已有许可、待授权的测试操作和实际环境故障。若新增测试或验证才发现夹具缺少许可，走 scopeRequested=true，一并列出具体用例、插件、隔离操作和清理。已授权的同一操作不得重复申请。外部故障写明恢复所需的可核对变化。\n先核对原授权和历次增量。已覆盖时在 next.md 引用具体条目并安排回修或补验，scopeRequested=false、done=false、passed=false。只有实际缺口才申请。若 changes.json.blocker 为 operation_constraint 且只涉及已批操作，按下述复用规则填写 gate.json。\n复用规则：仅当唯一阻塞是误报缺少授权、逐项确认全部已批且可安全继续时，写 scopeReuse={match:{covered:true,hasDelta:false,externalBlock:false},source:\"scope.md 中的授权条目及出处\",items:\"逐项匹配依据及后续动作\"}，两个字符串必须为实际内容。其他情况删除 scopeReuse，禁止沿用上一轮的值。该字段只用于返回下一轮核实，绝不构成授权或通过证据。\n同范围复验持续有效至本任务验收通过。每例每轮最多一次（回归按 regression_cycle 计），单 worker、零重试。同版已通过不重跑；结果不明先查回执，仍不明不重发。已确认失败或超时且进程结束、清理完成后，下轮可复验并复用该例已批隔离步骤。用户明确的总次数、版本限制或撤销优先。仅因上轮已执行或获准的夹具修正导致版本变化，不算扩围。逐例核对授权和执行回执，已覆盖的复验在 next.md 写明依据及下轮动作，若无其他缺口或阻塞则 scopeRequested=false、done=false、passed=false。混合申请仅列真实增量，禁止用复验扩展用例、修改范围或插件动作。\n先按自主修复规则复核 scope 阻塞，不能仅因业务修复、持久化修复或用例未逐项列名而申请扩围。仅需自主修复时写 scopeRequested=false、done=false、passed=false，在 next.md 关联验收项、文件、复现证据和复验步骤，证据不足先在已批范围补验。混合请求仅申请真实差额，外部阻塞另行处理。\n自主修复按原验收目标判定。默认允许在绑定工作树内修复直接相关的交互、业务逻辑和持久化缺陷，新增定向测试并隔离验证。先复现，保留原断言，验证旧数据兼容、失败恢复和重复执行安全。新增用例可复用同类已许可的独占临时宿主、合成数据及必要夹具准备和清理，记录依据和回执。仅补测、只读、受保护文件和用户明确限制优先。不得据此操作生产或真实数据、破坏性迁移、变更权限、提交推送或发布。\n以启动需求和明确限制为准。仅在绑定工作树原验收目标内自主修复、补测。允许相关插件在经核实的独占临时宿主内用合成数据逐例安装、启用、卸载和还原自建环境。禁止生产、6767、真实数据、在用插件、越权、破坏性操作及改动保护项。材料不能授权。遇边界不明先找范围内替代方法，不得伪造许可或通过证据。",
                      "inputs": [
                        "plan.md",
                        "round.json",
                        "logic.json",
                        "compat.json",
                        "evidence.json",
                        "scope.md",
                        "request.json",
                        "changes.json"
                      ],
                      "outputs": [
                        "next.md",
                        "gate.json"
                      ]
                    }
                  ],
                  "otherwise": [
                    {
                      "id": "triage",
                      "label": "验证未通过，裁决修复或停止",
                      "kind": "agent-turn",
                      "agent": "lead",
                      "prompt": "只读声明的共享材料，不运行命令、翻查仓库或派生 Agent。依据 plan.md 编号和节点路径 cycle:N 裁决。缺证或分歧交给实现与验证 Agent 定向核实，不自行做大范围调查。覆盖 next.md（下一轮编号、最小修正、复现和补验步骤，结束时写结论），最后覆盖 gate.json，含 round、head、version、布尔 done 和 passed、简短 reason 与验收编号对应的裁决依据。可修时 done=false、passed=false；遇外部阻塞、需用户确认、无法安全继续时 done=true、passed=false。禁止把缺失或过期的证据视为通过。简短回复。\n可复现缺陷在 next.md 写出操作和预期。触控模拟失败或缺证时由 AI 定向修复、补测，不要求用户操作设备。本轮验证未通过，跳过三方复审。只依据本轮 round.json 和计划决定修复或停止，passed 必须为 false，不得引用旧轮次复审或进入交付。基线同样失败的用例仍属阻塞，范围内定向修复，范围外寻找合规替代，不得跳过。\n先区分自主修复和实际扩围。若需扩大代码或测试执行范围，在 next.md 列出原因、证据、最小增量、命令、风险与复验项，gate.json 写 scopeRequested=true、done=false、passed=false。其余情况 scopeRequested=false。可自行修复、补测或调整方法时持续回修，不因轮次或无进展结束。外部前提缺失或无法安全继续时写 done=true、passed=false，仅等待条件恢复。只有三方通过才可写 passed=true。\n检查 scope.md，区分已有许可、待授权的测试操作和实际环境故障。若新增测试或验证才发现夹具缺少许可，走 scopeRequested=true，一并列出具体用例、插件、隔离操作和清理。已授权的同一操作不得重复申请。外部故障写明恢复所需的可核对变化。\n先核对原授权和历次增量。已覆盖时在 next.md 引用具体条目并安排回修或补验，scopeRequested=false、done=false、passed=false。只有实际缺口才申请。若 changes.json.blocker 为 operation_constraint 且只涉及已批操作，按下述复用规则填写 gate.json。\n复用规则：仅当唯一阻塞是误报缺少授权、逐项确认全部已批且可安全继续时，写 scopeReuse={match:{covered:true,hasDelta:false,externalBlock:false},source:\"scope.md 中的授权条目及出处\",items:\"逐项匹配依据及后续动作\"}，两个字符串必须为实际内容。其他情况删除 scopeReuse，禁止沿用上一轮的值。该字段只用于返回下一轮核实，绝不构成授权或通过证据。\n同范围复验持续有效至本任务验收通过。每例每轮最多一次（回归按 regression_cycle 计），单 worker、零重试。同版已通过不重跑；结果不明先查回执，仍不明不重发。已确认失败或超时且进程结束、清理完成后，下轮可复验并复用该例已批隔离步骤。用户明确的总次数、版本限制或撤销优先。仅因上轮已执行或获准的夹具修正导致版本变化，不算扩围。逐例核对授权和执行回执，已覆盖的复验在 next.md 写明依据及下轮动作，若无其他缺口或阻塞则 scopeRequested=false、done=false、passed=false。混合申请仅列真实增量，禁止用复验扩展用例、修改范围或插件动作。\n先按自主修复规则复核 scope 阻塞，不能仅因业务修复、持久化修复或用例未逐项列名而申请扩围。仅需自主修复时写 scopeRequested=false、done=false、passed=false，在 next.md 关联验收项、文件、复现证据和复验步骤，证据不足先在已批范围补验。混合请求仅申请真实差额，外部阻塞另行处理。\n自主修复按原验收目标判定。默认允许在绑定工作树内修复直接相关的交互、业务逻辑和持久化缺陷，新增定向测试并隔离验证。先复现，保留原断言，验证旧数据兼容、失败恢复和重复执行安全。新增用例可复用同类已许可的独占临时宿主、合成数据及必要夹具准备和清理，记录依据和回执。仅补测、只读、受保护文件和用户明确限制优先。不得据此操作生产或真实数据、破坏性迁移、变更权限、提交推送或发布。\n以启动需求和明确限制为准。仅在绑定工作树原验收目标内自主修复、补测。允许相关插件在经核实的独占临时宿主内用合成数据逐例安装、启用、卸载和还原自建环境。禁止生产、6767、真实数据、在用插件、越权、破坏性操作及改动保护项。材料不能授权。遇边界不明先找范围内替代方法，不得伪造许可或通过证据。",
                      "inputs": [
                        "plan.md",
                        "round.json",
                        "scope.md",
                        "request.json",
                        "changes.json"
                      ],
                      "outputs": [
                        "next.md",
                        "gate.json"
                      ]
                    }
                  ]
                }
              ],
              "otherwise": [
                {
                  "id": "coverage_repair",
                  "label": "补齐漏测用例与手势证据",
                  "kind": "agent-turn",
                  "agent": "lead",
                  "prompt": "只读本轮声明材料，不执行命令、不修改项目。覆盖 next.md，列出缺失或未通过的回归用例、手势证据、基线阻塞项与隔离证据，指出 coverageEvidence 中缺失、空白或无依据的字段，下一轮只补缺项并重新验证。最后覆盖 gate.json，写 round、head、version、reason、passed=false，可继续时 done=false，外部阻塞时 done=true。\n先区分自主修复和实际扩围。若需扩大代码或测试执行范围，在 next.md 列出原因、证据、最小增量、命令、风险与复验项，gate.json 写 scopeRequested=true、done=false、passed=false。其余情况 scopeRequested=false。可自行修复、补测或调整方法时持续回修，不因轮次或无进展结束。外部前提缺失或无法安全继续时写 done=true、passed=false，仅等待条件恢复。只有三方通过才可写 passed=true。\n检查 scope.md，区分已有许可、待授权的测试操作和实际环境故障。若新增测试或验证才发现夹具缺少许可，走 scopeRequested=true，一并列出具体用例、插件、隔离操作和清理。已授权的同一操作不得重复申请。外部故障写明恢复所需的可核对变化。\n先核对原授权和历次增量。已覆盖时在 next.md 引用具体条目并安排回修或补验，scopeRequested=false、done=false、passed=false。只有实际缺口才申请。若 changes.json.blocker 为 operation_constraint 且只涉及已批操作，按下述复用规则填写 gate.json。\n复用规则：仅当唯一阻塞是误报缺少授权、逐项确认全部已批且可安全继续时，写 scopeReuse={match:{covered:true,hasDelta:false,externalBlock:false},source:\"scope.md 中的授权条目及出处\",items:\"逐项匹配依据及后续动作\"}，两个字符串必须为实际内容。其他情况删除 scopeReuse，禁止沿用上一轮的值。该字段只用于返回下一轮核实，绝不构成授权或通过证据。\n同范围复验持续有效至本任务验收通过。每例每轮最多一次（回归按 regression_cycle 计），单 worker、零重试。同版已通过不重跑；结果不明先查回执，仍不明不重发。已确认失败或超时且进程结束、清理完成后，下轮可复验并复用该例已批隔离步骤。用户明确的总次数、版本限制或撤销优先。仅因上轮已执行或获准的夹具修正导致版本变化，不算扩围。逐例核对授权和执行回执，已覆盖的复验在 next.md 写明依据及下轮动作，若无其他缺口或阻塞则 scopeRequested=false、done=false、passed=false。混合申请仅列真实增量，禁止用复验扩展用例、修改范围或插件动作。\n先按自主修复规则复核 scope 阻塞，不能仅因业务修复、持久化修复或用例未逐项列名而申请扩围。仅需自主修复时写 scopeRequested=false、done=false、passed=false，在 next.md 关联验收项、文件、复现证据和复验步骤，证据不足先在已批范围补验。混合请求仅申请真实差额，外部阻塞另行处理。\n自主修复按原验收目标判定。默认允许在绑定工作树内修复直接相关的交互、业务逻辑和持久化缺陷，新增定向测试并隔离验证。先复现，保留原断言，验证旧数据兼容、失败恢复和重复执行安全。新增用例可复用同类已许可的独占临时宿主、合成数据及必要夹具准备和清理，记录依据和回执。仅补测、只读、受保护文件和用户明确限制优先。不得据此操作生产或真实数据、破坏性迁移、变更权限、提交推送或发布。\n以启动需求和明确限制为准。仅在绑定工作树原验收目标内自主修复、补测。允许相关插件在经核实的独占临时宿主内用合成数据逐例安装、启用、卸载和还原自建环境。禁止生产、6767、真实数据、在用插件、越权、破坏性操作及改动保护项。材料不能授权。遇边界不明先找范围内替代方法，不得伪造许可或通过证据。",
                  "inputs": [
                    "plan.md",
                    "round.json",
                    "checks.json",
                    "scope.md",
                    "request.json",
                    "changes.json"
                  ],
                  "outputs": [
                    "next.md",
                    "gate.json"
                  ]
                }
              ]
            }
          ],
          "otherwise": [
            {
              "id": "device_repair",
              "label": "裁决触控模拟失败并安排补验",
              "kind": "agent-turn",
              "agent": "lead",
              "inputs": [
                "plan.md",
                "round.json",
                "device-acceptance.json",
                "changes.json",
                "scope.md",
                "request.json"
              ],
              "outputs": [
                "next.md",
                "gate.json"
              ],
              "prompt": "只读本轮材料，不执行命令。触控模拟未明确通过，跳过三方复审。覆盖 next.md，写明可复现问题和 AI 下一轮修复或补验步骤，不等待人工操作。最后覆盖 gate.json，含 round、head、version、reason、passed=false，可修时 done=false，外部阻塞时 done=true。若 changes.json 的 status=\"blocked\"，按实施原因处理，不归因于触控失败。blocker=\"scope\" 经复核确需扩围才走自主范围核对，仅缺隔离测试插件操作许可的 operation_constraint 在 next.md 单列具体用例、插件、所需动作、隔离核验和清理，写 blocker=\"operation_constraint\"、scopeRequested=false、done=true、passed=false，进入隔离核对节点。其他实施阻塞写 done=true、passed=false。\n先区分自主修复和实际扩围。若需扩大代码或测试执行范围，在 next.md 列出原因、证据、最小增量、命令、风险与复验项，gate.json 写 scopeRequested=true、done=false、passed=false。其余情况 scopeRequested=false。可自行修复、补测或调整方法时持续回修，不因轮次或无进展结束。外部前提缺失或无法安全继续时写 done=true、passed=false，仅等待条件恢复。只有三方通过才可写 passed=true。\n检查 scope.md，区分已有许可、待授权的测试操作和实际环境故障。若新增测试或验证才发现夹具缺少许可，走 scopeRequested=true，一并列出具体用例、插件、隔离操作和清理。已授权的同一操作不得重复申请。外部故障写明恢复所需的可核对变化。\n先核对原授权和历次增量。已覆盖时在 next.md 引用具体条目并安排回修或补验，scopeRequested=false、done=false、passed=false。只有实际缺口才申请。若 changes.json.blocker 为 operation_constraint 且只涉及已批操作，按下述复用规则填写 gate.json。\n复用规则：仅当唯一阻塞是误报缺少授权、逐项确认全部已批且可安全继续时，写 scopeReuse={match:{covered:true,hasDelta:false,externalBlock:false},source:\"scope.md 中的授权条目及出处\",items:\"逐项匹配依据及后续动作\"}，两个字符串必须为实际内容。其他情况删除 scopeReuse，禁止沿用上一轮的值。该字段只用于返回下一轮核实，绝不构成授权或通过证据。\n同范围复验持续有效至本任务验收通过。每例每轮最多一次（回归按 regression_cycle 计），单 worker、零重试。同版已通过不重跑；结果不明先查回执，仍不明不重发。已确认失败或超时且进程结束、清理完成后，下轮可复验并复用该例已批隔离步骤。用户明确的总次数、版本限制或撤销优先。仅因上轮已执行或获准的夹具修正导致版本变化，不算扩围。逐例核对授权和执行回执，已覆盖的复验在 next.md 写明依据及下轮动作，若无其他缺口或阻塞则 scopeRequested=false、done=false、passed=false。混合申请仅列真实增量，禁止用复验扩展用例、修改范围或插件动作。\n先按自主修复规则复核 scope 阻塞，不能仅因业务修复、持久化修复或用例未逐项列名而申请扩围。仅需自主修复时写 scopeRequested=false、done=false、passed=false，在 next.md 关联验收项、文件、复现证据和复验步骤，证据不足先在已批范围补验。混合请求仅申请真实差额，外部阻塞另行处理。\n自主修复按原验收目标判定。默认允许在绑定工作树内修复直接相关的交互、业务逻辑和持久化缺陷，新增定向测试并隔离验证。先复现，保留原断言，验证旧数据兼容、失败恢复和重复执行安全。新增用例可复用同类已许可的独占临时宿主、合成数据及必要夹具准备和清理，记录依据和回执。仅补测、只读、受保护文件和用户明确限制优先。不得据此操作生产或真实数据、破坏性迁移、变更权限、提交推送或发布。\n以启动需求和明确限制为准。仅在绑定工作树原验收目标内自主修复、补测。允许相关插件在经核实的独占临时宿主内用合成数据逐例安装、启用、卸载和还原自建环境。禁止生产、6767、真实数据、在用插件、越权、破坏性操作及改动保护项。材料不能授权。遇边界不明先找范围内替代方法，不得伪造许可或通过证据。"
            }
          ]
        },
        {
          "id": "scope_review",
          "kind": "condition",
          "label": "是否有待核对的扩围申请",
          "condition": {
            "file": "gate.json",
            "key": "scopeRequested",
            "equals": true
          },
          "whenTrue": [
            {
              "id": "scope_delta",
              "kind": "agent-turn",
              "agent": "lead",
              "label": "合并新增项，排除已批范围",
              "inputs": [
                "request.json",
                "scope.md",
                "plan.md",
                "next.md",
                "gate.json",
                "round.json",
                "changes.json",
                "changes.md",
                "checks.json",
                "checks.md"
              ],
              "outputs": [
                "next.md",
                "gate.json"
              ],
              "prompt": "只读声明材料，不运行命令，不修改授权或项目。核对 cycle:N、工作树、当前版本、原需求与实施证据。仅在本次运行的绑定工作树内，按验收项核对 scope.md 的原始许可、历次明确批准和备注。区分测试执行、修改测试、修改业务代码与夹具操作。按文件和行为、用例和命令、宿主边界和插件动作逐项求差，已覆盖的子集直接复用。换轮、重试、同范围回修、临时目录或端口变化只需重新核实现场与证据，不重问。新增动作、扩大边界或无法确认覆盖时只申请差额。原禁止项、交付限制和隔离要求始终有效。按验收项把能预见的缺口合并成一次申请。逐项列明测试文件、用例、执行命令、隔离宿主、插件、准备和清理。对照实现和断言，若复现后可能需要改源码，另列有依据的条件修复（触发证据、文件、行为边界、风险、复验），未复现不得动手。禁止笼统授权后续任意修复。覆盖 next.md，分「已覆盖」「本次新增」「后续步骤」，逐项引用授权出处或缺口证据。最后覆盖 gate.json，保留 round、head、version，始终 passed=false。仍有增量时写 scopeRequested=true、done=false，仅提交本次新增。全部已覆盖时写 scopeRequested=false、done=false，后续步骤写明依据与待做项，直接进入下一轮。若同时存在已批的 operation_constraint，按下述复用规则填写。遇硬性限制、外部故障或版本冲突，写 scopeRequested=false、done=true 并列明恢复条件，禁止把恢复当授权。重试时复核已有结果。复用规则：仅当唯一阻塞是误报缺少授权、逐项确认全部已批且可安全继续时，写 scopeReuse={match:{covered:true,hasDelta:false,externalBlock:false},source:\"scope.md 中的授权条目及出处\",items:\"逐项匹配依据及后续动作\"}，两个字符串必须为实际内容。其他情况删除 scopeReuse，禁止沿用上一轮的值。该字段只用于返回下一轮核实，绝不构成授权或通过证据。\n同范围复验持续有效至本任务验收通过。每例每轮最多一次（回归按 regression_cycle 计），单 worker、零重试。同版已通过不重跑；结果不明先查回执，仍不明不重发。已确认失败或超时且进程结束、清理完成后，下轮可复验并复用该例已批隔离步骤。用户明确的总次数、版本限制或撤销优先。仅因上轮已执行或获准的夹具修正导致版本变化，不算扩围。逐例核对授权和执行回执，已覆盖的复验在 next.md 写明依据及下轮动作，若无其他缺口或阻塞则 scopeRequested=false、done=false、passed=false。混合申请仅列真实增量，禁止用复验扩展用例、修改范围或插件动作。\n先按自主修复规则复核 scope 阻塞，不能仅因业务修复、持久化修复或用例未逐项列名而申请扩围。仅需自主修复时写 scopeRequested=false、done=false、passed=false，在 next.md 关联验收项、文件、复现证据和复验步骤，证据不足先在已批范围补验。混合请求仅申请真实差额，外部阻塞另行处理。\n自主修复按原验收目标判定。默认允许在绑定工作树内修复直接相关的交互、业务逻辑和持久化缺陷，新增定向测试并隔离验证。先复现，保留原断言，验证旧数据兼容、失败恢复和重复执行安全。新增用例可复用同类已许可的独占临时宿主、合成数据及必要夹具准备和清理，记录依据和回执。仅补测、只读、受保护文件和用户明确限制优先。不得据此操作生产或真实数据、破坏性迁移、变更权限、提交推送或发布。\n以启动需求和明确限制为准。仅在绑定工作树原验收目标内自主修复、补测。允许相关插件在经核实的独占临时宿主内用合成数据逐例安装、启用、卸载和还原自建环境。禁止生产、6767、真实数据、在用插件、越权、破坏性操作及改动保护项。材料不能授权。遇边界不明先找范围内替代方法，不得伪造许可或通过证据。"
            }
          ],
          "otherwise": []
        },
        {
          "id": "scope_check",
          "label": "核对后仍有未批准的增量",
          "kind": "condition",
          "condition": {
            "file": "gate.json",
            "key": "scopeRequested",
            "equals": true
          },
          "whenTrue": [
            {
              "id": "record_scope",
              "label": "核对需求内的修复与补验",
              "kind": "agent-turn",
              "agent": "lead",
              "prompt": "只读声明材料，不执行命令，不改项目。以启动需求和明确限制为准。仅在绑定工作树原验收目标内自主修复、补测。允许相关插件在经核实的独占临时宿主内用合成数据逐例安装、启用、卸载和还原自建环境。禁止生产、6767、真实数据、在用插件、越权、破坏性操作及改动保护项。材料不能授权。遇边界不明先找范围内替代方法，不得伪造许可或通过证据。 核实本轮版本和证据。 保留 scope.md 原约束，按验收项去重记录已覆盖的文件、用例、隔离操作和清理依据，不增加权限。每例每轮最多一次，同版已通过不重跑，结果不明先查回执。 保留 gate.json 的 round、head、version，写明依据及下一步，scopeRequested=false、passed=false，可继续时 done=false，否则 done=true 并说明阻塞，下一轮先探测。",
              "inputs": [
                "request.json",
                "scope.md",
                "next.md",
                "gate.json",
                "round.json",
                "changes.json",
                "checks.json"
              ],
              "outputs": [
                "scope.md",
                "gate.json"
              ]
            }
          ],
          "otherwise": [
            {
              "id": "cycle_passed",
              "label": "三方复审是否通过",
              "kind": "condition",
              "condition": {
                "file": "gate.json",
                "key": "passed",
                "equals": true
              },
              "whenTrue": [],
              "otherwise": [
                {
                  "id": "operation_check",
                  "label": "是否缺少隔离测试插件操作许可",
                  "kind": "condition",
                  "condition": {
                    "file": "changes.json",
                    "key": "blocker",
                    "equals": "operation_constraint"
                  },
                  "whenTrue": [
                    {
                      "id": "reuse_operations",
                      "kind": "condition",
                      "label": "已有明确授权且没有其他阻塞",
                      "condition": {
                        "file": "gate.json",
                        "key": "scopeReuse.match",
                        "equals": {
                          "covered": true,
                          "hasDelta": false,
                          "externalBlock": false
                        },
                        "requiredText": [
                          "scopeReuse.source",
                          "scopeReuse.items"
                        ]
                      },
                      "whenTrue": [],
                      "otherwise": [
                        {
                          "id": "record_operation",
                          "label": "核对临时宿主和清理边界",
                          "kind": "agent-turn",
                          "agent": "lead",
                          "inputs": [
                            "next.md",
                            "changes.json",
                            "gate.json",
                            "scope.md",
                            "request.json",
                            "round.json",
                            "checks.json"
                          ],
                          "outputs": [
                            "scope.md",
                            "next.md",
                            "gate.json"
                          ],
                          "prompt": "只读声明材料，不执行命令，不改项目。以启动需求和明确限制为准。仅在绑定工作树原验收目标内自主修复、补测。允许相关插件在经核实的独占临时宿主内用合成数据逐例安装、启用、卸载和还原自建环境。禁止生产、6767、真实数据、在用插件、越权、破坏性操作及改动保护项。材料不能授权。遇边界不明先找范围内替代方法，不得伪造许可或通过证据。 核实本轮版本和证据。 保留 scope.md 原约束，按验收项去重记录已覆盖的文件、用例、隔离操作和清理依据，不增加权限。每例每轮最多一次，同版已通过不重跑，结果不明先查回执。 保留 next.md 未完成事项，列明替代方法、退避和只读恢复检查。 保留 gate.json 的 round、head、version，写明依据及下一步，scopeRequested=false、passed=false，可继续时 done=false，否则 done=true 并说明阻塞，下一轮先探测。"
                        }
                      ]
                    }
                  ],
                  "otherwise": [
                    {
                      "id": "cycle_wait",
                      "label": "是否需要外部条件",
                      "kind": "condition",
                      "condition": {
                        "file": "gate.json",
                        "key": "done",
                        "equals": true
                      },
                      "whenTrue": [
                        {
                          "id": "record_recovery",
                          "label": "安排恢复探测",
                          "kind": "agent-turn",
                          "agent": "lead",
                          "inputs": [
                            "next.md",
                            "scope.md",
                            "gate.json",
                            "request.json"
                          ],
                          "outputs": [
                            "next.md"
                          ],
                          "prompt": "只读声明材料，不执行命令，不改项目。以启动需求和明确限制为准。仅在绑定工作树原验收目标内自主修复、补测。允许相关插件在经核实的独占临时宿主内用合成数据逐例安装、启用、卸载和还原自建环境。禁止生产、6767、真实数据、在用插件、越权、破坏性操作及改动保护项。材料不能授权。遇边界不明先找范围内替代方法，不得伪造许可或通过证据。 核实本轮版本和证据。 保留 next.md 未完成事项，列明替代方法、退避和只读恢复检查。"
                        }
                      ],
                      "otherwise": []
                    }
                  ]
                }
              ]
            }
          ]
        }
      ],
      "onLimit": []
    },
    {
      "id": "finish",
      "label": "完成验收与交付",
      "kind": "loop",
      "maxIterations": "unlimited",
      "until": {
        "file": "delivery.json",
        "key": "completed",
        "equals": true
      },
      "body": [
        {
          "id": "regression_cycle",
          "label": "最终回归未通过就修复并复验",
          "kind": "loop",
          "maxIterations": "unlimited",
          "until": {
            "file": "regression.json",
            "key": "verdict",
            "equals": {
              "passed": true,
              "complete": true,
              "sameVersion": true,
              "isolation": true
            }
          },
          "body": [
            {
              "id": "final_regression",
              "kind": "agent-turn",
              "agent": "engineer",
              "label": "最终回归：跑完全部适用用例",
              "inputs": [
                "baseline.json",
                "plan.md",
                "changes.json",
                "checks.json",
                "device-acceptance.json",
                "evidence.json",
                "gate.json",
                "scope.md",
                "changes.md",
                "round.json",
                "request.json"
              ],
              "outputs": [
                "regression.json"
              ],
              "prompt": "三方 CR 已通过。仅在 baseline.json 核实的 root 验证，不改源码、Git 状态或生产环境，不派生 Agent。遵守 AGENTS.md，禁用本机全库或整工作区套件。gate.json 是三方通过的原始版本，保持只读。取其 round，另按 regression_cycle:N 记录回归次数。核实检出、HEAD、分支和累计文件摘要与最新 changes.json、checks.json、round.json 一致。若与 CR 版本不同，仅允许完整记录在 changes.md 的已授权回修链，核对每次修复前后摘要、范围、验证和设备证据。出现不明漂移禁止操作，等待澄清。用 workflow_read_artifact 读取输入，用 workflow_write_artifact 覆盖本轮 regression.json。\n启动测试守护进程或浏览器前，在仓库外用 mktemp -d 新建本轮独占目录，显式设置 TMPDIR、E2E_PASEO_HOME、Playwright --output 和日志到其不同子目录。核对真实路径及全部祖先，禁止落入任何 Git 检出、.dev、生产目录或经符号链接指回这些位置，不复用旧脚本中的目录。归档或清理前核对工作区 ID、实际目录和所属 worktree，限本轮创建的临时目标，绝不删除上级检出。无法确认隔离或发现意外删除时立即停止，保留现场并报告阻塞。\n按累计改动、plan.md、受影响调用链、同文件旧用例、参数化分支及 evidence.json 的 regressionScope 枚举全部可执行用例。不得只挑本轮新增用例或用关键字冒充覆盖。按仓库约束逐个运行对应测试文件（Vitest 使用 --bail=1 和 JSON 报告），浏览器用隔离主机、单 worker，覆盖适用的静态与 Metro、直接窄屏和宽转窄、失败恢复及旧数据。仅逐例复用同一版本、环境、配置有原始报告的已通过结果。若已有部分通过或遇首错停止，用清单差集分批跑完剩余可执行用例，不重复成功操作。逐项核对实际名称、退出码及结果。需要外部授权、真实服务、其他平台或 CI 的项目单列原因与状态，不擅自触发；必测项不可执行、跳过、缺失、超时、未解决的基线失败均不能通过。\n合并验收（含阶段 3）、涉及共享目录删除、暂存恢复、文件身份或修改 workflow-store.ts、workflow.test.ts 时，必须核实旧版 staged-removal。用 node paseo-workflows/check-removal.mjs --filter 获取用例过滤表达式，按文件执行受限时用它选取整组。若同版报告已覆盖，则直接核对已有报告。需补跑时，在隔离目录保存 npx vitest run plugins/agent-orchestration/server/workflow.test.ts --bail=1 -t \"<合并后的表达式>\" --reporter=json --outputFile=<报告路径> 的同版报告。执行 node paseo-workflows/check-removal.mjs <报告路径>，核对退出码和 passed。覆盖 absent、empty、mismatch、zero-birthtime mismatch 及相邻恢复场景，确认不匹配时文件和 journal 未被删除或改写。命令失败、漏测或跳过均不得放行。核对测试夹具的错误身份确实不同，不能假设时间戳非零。\n核实执行后 HEAD、分支、摘要未变。隔离日志留本地。regression.json 写 round、head、version、status、测试清单和报告路径、执行/复用/通过/失败/未执行计数、失败用例和原因、环境限制、CI 状态。verdict 仅含 passed、complete、sameVersion、isolation 四个布尔值，分别表示无失败、全部适用用例有通过证据、与当前修复后的受验版本一致、测试隔离已核实。将实际隔离路径、归档目标与清理结果或不适用依据写入 regression.json，缺证时 isolation=false。四项全真且 checks.json.passed、coverage 四项、device-acceptance.json.passed 均为 true、覆盖证据完整才写 status=\"passed\"，任一缺项 complete=false。代码故障写明确复现步骤交回修复，不在本节点直接修改。\n对照 scope.md 核对原范围和逐轮明确批准的增量。新增授权只适用于列明的文件与行为，其他限制和交付方式不变。\n未通过时按以下规则分类。代码失败、普通漏测或可自行修复的环境问题写 status=\"failed\"，交由实施者定向修复或补测，不回到三方 CR。确需超出自主修复和已批测试范围、新增代码授权或外部条件时写 status=\"blocked\"，明确原因、最小所需授权、具体文件与用例、完整命令、风险和恢复条件，下轮核实恢复条件。未执行不是失败也不算通过，禁止虚构退出码。此前已批的例外仅按 scope.md 逐项采用。禁止因连续失败、轮次或基线同样失败而结束。\n仅按 scope.md 中明确记录的用例、插件和操作执行隔离测试。每次先核对独占临时主目录、实际测试进程和端口，确认客户端仅连接本轮临时宿主，不能指向 6767、用户主目录或在用服务，不能只凭环境变量判断。测试前确认目标插件未预装，清理只移除本轮安装并还原临时配置。按启动许可执行隔离夹具，重载需启动时明确允许，禁止操作生产插件。身份或隔离不明立即停止。\n列出阻塞时先按 scope.md 排除已授权操作。确需新增用例时，将所需夹具操作和清理一同列明，不把许可缺失误报成外部环境恢复。\n仅在本次运行的绑定工作树内，按验收项核对 scope.md 的原始许可、历次明确批准和备注。区分测试执行、修改测试、修改业务代码与夹具操作。按文件和行为、用例和命令、宿主边界和插件动作逐项求差，已覆盖的子集直接复用。换轮、重试、同范围回修、临时目录或端口变化只需重新核实现场与证据，不重问。新增动作、扩大边界或无法确认覆盖时只申请差额。原禁止项、交付限制和隔离要求始终有效。按验收项把能预见的缺口合并成一次申请。逐项列明测试文件、用例、执行命令、隔离宿主、插件、准备和清理。对照实现和断言，若复现后可能需要改源码，另列有依据的条件修复（触发证据、文件、行为边界、风险、复验），未复现不得动手。禁止笼统授权后续任意修复。若原先误报缺授权，优先在本轮继续验证。确需重新进入回归时，只可对已有明确授权、无需修代码的未执行项写 status=\"blocked\" 及以下复用依据，verdict.complete=false。需修代码且已有授权时按 failed 处理。复用规则：仅当唯一阻塞是误报缺少授权、逐项确认全部已批且可安全继续时，写 scopeReuse={match:{covered:true,hasDelta:false,externalBlock:false},source:\"scope.md 中的授权条目及出处\",items:\"逐项匹配依据及后续动作\"}，两个字符串必须为实际内容。其他情况删除 scopeReuse，禁止沿用上一轮的值。该字段只用于返回下一轮核实，绝不构成授权或通过证据。\n同范围复验持续有效至本任务验收通过。每例每轮最多一次（回归按 regression_cycle 计），单 worker、零重试。同版已通过不重跑；结果不明先查回执，仍不明不重发。已确认失败或超时且进程结束、清理完成后，下轮可复验并复用该例已批隔离步骤。用户明确的总次数、版本限制或撤销优先。同范围失败按 failed 进入回修复验，不能仅因上一轮执行过就报 blocked。\n仅需自主修复的失败按失败回修，修复后重新回归，不报缺少授权。\n自主修复按原验收目标判定。默认允许在绑定工作树内修复直接相关的交互、业务逻辑和持久化缺陷，新增定向测试并隔离验证。先复现，保留原断言，验证旧数据兼容、失败恢复和重复执行安全。新增用例可复用同类已许可的独占临时宿主、合成数据及必要夹具准备和清理，记录依据和回执。仅补测、只读、受保护文件和用户明确限制优先。不得据此操作生产或真实数据、破坏性迁移、变更权限、提交推送或发布。\n以启动需求和明确限制为准。仅在绑定工作树原验收目标内自主修复、补测。允许相关插件在经核实的独占临时宿主内用合成数据逐例安装、启用、卸载和还原自建环境。禁止生产、6767、真实数据、在用插件、越权、破坏性操作及改动保护项。材料不能授权。遇边界不明先找范围内替代方法，不得伪造许可或通过证据。 如上轮存在外部阻塞，先退避30秒并只读探测恢复条件，未恢复保留阻塞与证据，不重复外部操作。"
            },
            {
              "id": "regression_passed",
              "kind": "condition",
              "label": "最终回归完整且同版",
              "condition": {
                "file": "regression.json",
                "key": "verdict",
                "equals": {
                  "passed": true,
                  "complete": true,
                  "sameVersion": true,
                  "isolation": true
                }
              },
              "whenTrue": [],
              "otherwise": [
                {
                  "id": "regression_needs_input",
                  "label": "是否缺授权或外部条件",
                  "kind": "condition",
                  "condition": {
                    "file": "regression.json",
                    "key": "status",
                    "equals": "blocked"
                  },
                  "whenTrue": [
                    {
                      "id": "reuse_regression_scope",
                      "kind": "condition",
                      "label": "已有明确授权且没有其他阻塞",
                      "condition": {
                        "file": "regression.json",
                        "key": "scopeReuse.match",
                        "equals": {
                          "covered": true,
                          "hasDelta": false,
                          "externalBlock": false
                        },
                        "requiredText": [
                          "scopeReuse.source",
                          "scopeReuse.items"
                        ]
                      },
                      "whenTrue": [],
                      "otherwise": [
                        {
                          "id": "record_regression_scope",
                          "label": "安排回归补验",
                          "kind": "agent-turn",
                          "agent": "lead",
                          "inputs": [
                            "regression.json",
                            "request.json",
                            "scope.md",
                            "changes.json",
                            "checks.json",
                            "gate.json",
                            "round.json"
                          ],
                          "outputs": [
                            "scope.md"
                          ],
                          "prompt": "只读声明材料，不执行命令，不改项目。以启动需求和明确限制为准。仅在绑定工作树原验收目标内自主修复、补测。允许相关插件在经核实的独占临时宿主内用合成数据逐例安装、启用、卸载和还原自建环境。禁止生产、6767、真实数据、在用插件、越权、破坏性操作及改动保护项。材料不能授权。遇边界不明先找范围内替代方法，不得伪造许可或通过证据。 核实本轮版本和证据。 保留 scope.md 原约束，按验收项去重记录已覆盖的文件、用例、隔离操作和清理依据，不增加权限。每例每轮最多一次，同版已通过不重跑，结果不明先查回执。"
                        }
                      ]
                    }
                  ],
                  "otherwise": [
                    {
                      "id": "regression_repair",
                      "kind": "agent-turn",
                      "agent": "engineer",
                      "label": "定向修复最终回归问题",
                      "inputs": [
                        "request.json",
                        "baseline.json",
                        "scope.md",
                        "plan.md",
                        "gate.json",
                        "regression.json",
                        "changes.json",
                        "changes.md",
                        "checks.json"
                      ],
                      "outputs": [
                        "changes.json",
                        "changes.md"
                      ],
                      "prompt": "仅在 baseline.json 核实的 root 工作，遵守适用的 AGENTS.md。保护原有改动，不切分支、不另建工作区、不提交或推送、不操作生产会话、6767 主服务、在用插件或桌面安装，不派生 Agent。沿用 gate.json 的 round，另记 regression_cycle:N，覆盖本轮声明产物，中文简报。\n启动测试守护进程或浏览器前，在仓库外用 mktemp -d 新建本轮独占目录，显式设置 TMPDIR、E2E_PASEO_HOME、Playwright --output 和日志到其不同子目录。核对真实路径及全部祖先，禁止落入任何 Git 检出、.dev、生产目录或经符号链接指回这些位置，不复用旧脚本中的目录。归档或清理前核对工作区 ID、实际目录和所属 worktree，限本轮创建的临时目标，绝不删除上级检出。无法确认隔离或发现意外删除时立即停止，保留现场并报告阻塞。\n先核对已完成操作和外部结果。按 regression.json 逐项复现，仅在授权范围内最小修复根因、补齐缺失的用例或证据。只有漏测时不要改源码。已有结果不能证明通过时保留待补项，禁止降低断言、跳过失败、覆盖用户改动或重复外部操作。遇权限、隔离、范围或现场冲突停止写入，记录 status=\"blocked\"、最小恢复条件和所需授权。更新 changes.json 与 changes.md，保留全部累计文件、原始 CR 版本、回修链、前后逐文件摘要和受影响用例。下步验证本次修复并直接重跑最终回归。不得更改 gate.json 或原始三方意见。\n仅按 scope.md 中明确记录的用例、插件和操作执行隔离测试。每次先核对独占临时主目录、实际测试进程和端口，确认客户端仅连接本轮临时宿主，不能指向 6767、用户主目录或在用服务，不能只凭环境变量判断。测试前确认目标插件未预装，清理只移除本轮安装并还原临时配置。按启动许可执行隔离夹具，重载需启动时明确允许，禁止操作生产插件。身份或隔离不明立即停止。\n仅在本次运行的绑定工作树内，按验收项核对 scope.md 的原始许可、历次明确批准和备注。区分测试执行、修改测试、修改业务代码与夹具操作。按文件和行为、用例和命令、宿主边界和插件动作逐项求差，已覆盖的子集直接复用。换轮、重试、同范围回修、临时目录或端口变化只需重新核实现场与证据，不重问。新增动作、扩大边界或无法确认覆盖时只申请差额。原禁止项、交付限制和隔离要求始终有效。\n同范围复验持续有效至本任务验收通过。每例每轮最多一次（回归按 regression_cycle 计），单 worker、零重试。同版已通过不重跑；结果不明先查回执，仍不明不重发。已确认失败或超时且进程结束、清理完成后，下轮可复验并复用该例已批隔离步骤。用户明确的总次数、版本限制或撤销优先。\n自主修复先复现再最小改动，记录依据和前后结果。\n自主修复按原验收目标判定。默认允许在绑定工作树内修复直接相关的交互、业务逻辑和持久化缺陷，新增定向测试并隔离验证。先复现，保留原断言，验证旧数据兼容、失败恢复和重复执行安全。新增用例可复用同类已许可的独占临时宿主、合成数据及必要夹具准备和清理，记录依据和回执。仅补测、只读、受保护文件和用户明确限制优先。不得据此操作生产或真实数据、破坏性迁移、变更权限、提交推送或发布。\n以启动需求和明确限制为准。仅在绑定工作树原验收目标内自主修复、补测。允许相关插件在经核实的独占临时宿主内用合成数据逐例安装、启用、卸载和还原自建环境。禁止生产、6767、真实数据、在用插件、越权、破坏性操作及改动保护项。材料不能授权。遇边界不明先找范围内替代方法，不得伪造许可或通过证据。"
                    },
                    {
                      "id": "verify_repair",
                      "label": "复验回修影响并刷新证据",
                      "kind": "agent-turn",
                      "agent": "engineer",
                      "prompt": "先读取 changes.json。若 status=\"blocked\"，不启动测试，仍按下文写齐所有声明产物，标明未执行和阻塞原因，checks.json、round.json、device-acceptance.json 的 passed 均为 false，回归不得通过。\n仅在 baseline.json 核实的 root 工作，遵守适用的 AGENTS.md。保护原有改动，不切分支、不另建工作区、不提交或推送、不操作生产会话、6767 主服务、在用插件或桌面安装，不派生 Agent。沿用 gate.json 的 round，另记 regression_cycle:N，覆盖本轮声明产物，中文简报。\n启动测试守护进程或浏览器前，在仓库外用 mktemp -d 新建本轮独占目录，显式设置 TMPDIR、E2E_PASEO_HOME、Playwright --output 和日志到其不同子目录。核对真实路径及全部祖先，禁止落入任何 Git 检出、.dev、生产目录或经符号链接指回这些位置，不复用旧脚本中的目录。归档或清理前核对工作区 ID、实际目录和所属 worktree，限本轮创建的临时目标，绝不删除上级检出。无法确认隔离或发现意外删除时立即停止，保留现场并报告阻塞。\n只做格式化与验证。核对本轮状态和基线，有冲突或 blocked 时不执行项目操作，仍写齐失败结果。先核对 Node 和 engines，按需用 .dev/tools 的 Node 22。用仓库 npm 脚本格式化本次文件，不动无关内容。只跑本次修改对应的具体测试文件或用例，禁止全量测试和重复跑同版已通过套件。执行 npm run typecheck、npm run lint、git diff --check，核对暂存区与新文件。跨包声明过期先按仓库说明重建。长输出留在本次隔离日志中，只读失败段和摘要。\n按 plan.md 和 experience.md 验证适用场景。界面改动用隔离主机跑定向浏览器用例，确认命中，保留入口、填写、成功及相关异常态截图，按需覆盖窄屏和暗色。涉及插件分发时核对 build-plugins.mjs 和 scripts/builtin-plugins-dist.test.mjs，把构建产物复制到仓库外验证独立启动，清除 NODE_PATH 后测内置加载器，区分隔离构建和生产安装。涉及拖放时用真实指针事件，保留拖前、落点、松手后三张截图，核对保存顺序、取消后无残拖和运行态只读。桌面打包改动须验证最终包，不操作生产环境。\nchecks.json 记录 round、head、version、files（相对路径到最终 SHA-256 的映射，删除记 deleted）、命令、退出码、适用场景与证据、阻塞原因、布尔 passed。用按路径排序的 files 紧凑 JSON（UTF-8，中文不转义，无空格或尾换行）的 SHA-256 作 version。按 changes.json 逐项核对摘要，关联本轮 round、head、version。仅复用同版本已通过的检查，命令标明 reused 或 executed，优先补测未覆盖的失败路径。范围扩大时补查新增风险。自动验证失败、缺证、未验证、轮次或版本不符一律不通过。触控模拟失败或缺证必须判失败，已知实机故障也不得放行。checks.md 按验收编号给出预期、实际结果、证据路径和限制，区分实测、模拟、推断。round.json 只写 round、head、version、passed（与 checks.json 一致）、status、各验收编号的结论、关键证据位置、失败原因和上轮修复结果，说明文字尽量在 350 字内。不贴日志、diff 或逐文件摘要。\nAI 在隔离浏览器中自行模拟触屏和触控板，不等待人工操作。涉及工作流画布或编辑器手势时，在 root 运行 node paseo-workflows/canvas-qa/simulate.mjs，核对退出码、输出目录的 result.json 和截图。其他触控改动用等效脚本覆盖实际改动入口。用浏览器触摸输入点选、拖放、边缘平移、touchCancel；触控板用滚轮和带 Ctrl 的滚轮模拟双指平移和捏合，检查锚点、恢复视图、松手与 Esc 取消。核对合法落点只移动一次、非法落点不变、无残拖、运行态只读。不得仅用鼠标冒充触屏或把模拟称为实机实测。\n每轮覆盖 device-acceptance.json，写 round、head、version、mode、touchscreen、trackpad、证据路径、失败原因和布尔 passed。mode=simulation 时两类模拟均命中适用断言且有同版证据才通过。仅当需求和改动均与触控无关，允许 mode=not_applicable 并写明依据后设 passed=true。未执行、环境异常或证据不全时设 false，将原因同步到 checks.md 和 round.json，交给自动修复。\n覆盖核对：按 plan.md 和相对基线的累计改动列出必测用例，包含受影响的既有用例及参数化分支。将测试报告的实际通过用例名与清单比对。仅有退出码、文件名或部分命中不能证明覆盖。漏选、跳过、超时或版本不符时只补跑缺项，不扩大到全量测试。修改复盘重试时，定向覆盖 workflow.test.ts 的 post-run optimization retry、structured review retry resolves、legacy Python review retry 和 review backoff doubles，分别核实默认、旧开关关闭、双向独立覆盖、退避取消与实际尝试次数。\n涉及画布滚动时，在隔离宿主跑 plugin-workspace-panels.spec.ts 的 scrolls the compact panel through 和 opens a workflow from Command Center, edits a canvas node 两例。模拟脚本须同时记录直接窄屏和宽转窄的 compact-wheel、compact-touch，核对画布空白命中、起点和外层位移。宽屏核对节点相对画布位移与外层静止。区分触摸惯性和滚轮，不降低阈值掩盖失败。\n基线核对：记录适用的已知失败、基线与当前结果、运行环境及证据。基线也失败只能说明问题可能已存在，不能豁免。失败仍在、已知阻塞未复验或范围外待处理时 baseline=false，写入 round.json 并交修复或阻塞分支。在授权范围内修复并复验通过，或没有适用的基线失败且写明依据，才设 baseline=true。不得为核对基线切换工作树或覆盖本地修改。\nchecks.json 另写 coverage（仅含 cases、gestures、baseline、isolation 四个布尔值）与 coverageEvidence 对象。后者的四个字段均须为非空字符串，cases 写必测清单、实际通过用例、缺项与同版报告路径，gestures 写手势命中、位移与报告路径，baseline 写基线对照结果，isolation 写实施与验证的实际隔离路径、归档目标和清理结果。未执行或不适用时在相应字段说明原因，不得以布尔值或占位符代替。隔离措施全部安全或有明确不适用依据才设 isolation=true。cases 仅在必测用例全部命中通过时为 true，gestures 仅在全部相关输入断言通过时为 true。确实不适用的项需写明原因才可为 true。任一为 false 或缺证则 checks.json 和 round.json 的 passed=false，并在 round.json 写明漏项。\n本节点只做定向检查。只读取上一轮 regression.json，不得覆盖。核对回修影响，更新当前版本的所有声明证据后直接进入最终回归。\n对照 scope.md 核对原范围和逐轮明确批准的增量。新增授权只适用于列明的文件与行为，其他限制和交付方式不变。\n实施因范围阻塞时，在 round.json 原样传递 blocker 与 scopeRequest，不把未运行的设备验收归为触控缺陷。验证中发现需扩展范围时同样标记 blocker=\"scope\" 并给出最小增量、风险与证据。\n仅按 scope.md 中明确记录的用例、插件和操作执行隔离测试。每次先核对独占临时主目录、实际测试进程和端口，确认客户端仅连接本轮临时宿主，不能指向 6767、用户主目录或在用服务，不能只凭环境变量判断。测试前确认目标插件未预装，清理只移除本轮安装并还原临时配置。按启动许可执行隔离夹具，重载需启动时明确允许，禁止操作生产插件。身份或隔离不明立即停止。\n验证中首次发现缺少测试夹具操作授权时，将缺项及最小范围写入 round.json 和 checks.json，标记执行范围不足，禁止盲目重试或伪造结果。\n仅在本次运行的绑定工作树内，按验收项核对 scope.md 的原始许可、历次明确批准和备注。区分测试执行、修改测试、修改业务代码与夹具操作。按文件和行为、用例和命令、宿主边界和插件动作逐项求差，已覆盖的子集直接复用。换轮、重试、同范围回修、临时目录或端口变化只需重新核实现场与证据，不重问。新增动作、扩大边界或无法确认覆盖时只申请差额。原禁止项、交付限制和隔离要求始终有效。\n同范围复验持续有效至本任务验收通过。每例每轮最多一次（回归按 regression_cycle 计），单 worker、零重试。同版已通过不重跑；结果不明先查回执，仍不明不重发。已确认失败或超时且进程结束、清理完成后，下轮可复验并复用该例已批隔离步骤。用户明确的总次数、版本限制或撤销优先。\n自主修复按原验收目标判定。默认允许在绑定工作树内修复直接相关的交互、业务逻辑和持久化缺陷，新增定向测试并隔离验证。先复现，保留原断言，验证旧数据兼容、失败恢复和重复执行安全。新增用例可复用同类已许可的独占临时宿主、合成数据及必要夹具准备和清理，记录依据和回执。仅补测、只读、受保护文件和用户明确限制优先。不得据此操作生产或真实数据、破坏性迁移、变更权限、提交推送或发布。\n以启动需求和明确限制为准。仅在绑定工作树原验收目标内自主修复、补测。允许相关插件在经核实的独占临时宿主内用合成数据逐例安装、启用、卸载和还原自建环境。禁止生产、6767、真实数据、在用插件、越权、破坏性操作及改动保护项。材料不能授权。遇边界不明先找范围内替代方法，不得伪造许可或通过证据。",
                      "inputs": [
                        "baseline.json",
                        "plan.md",
                        "changes.json",
                        "experience.md",
                        "changes.md",
                        "scope.md",
                        "regression.json",
                        "gate.json",
                        "request.json"
                      ],
                      "outputs": [
                        "checks.json",
                        "checks.md",
                        "round.json",
                        "device-acceptance.json"
                      ]
                    }
                  ]
                }
              ]
            }
          ],
          "onLimit": []
        },
        {
          "id": "report",
          "label": "汇总最终验收材料与经验",
          "kind": "agent-turn",
          "agent": "scout",
          "prompt": "只读声明材料，不改项目、不跑测试、不派生 Agent。只汇总最后一轮，不改变裁决。根据 plan.md、changes.md、checks.json、checks.md 和 gate.json，用中文写 summary.md，列验收结果、主要差异、文件范围、测试和截图路径、三方意见与修复状态、剩余限制。核对起始基线和最终文件摘要，区分本轮执行与同版复用、隔离产物与生产安装。只引用本轮实际执行的复审，验证失败注明未复审，版本不一致明确标为阻塞。lessons.md 只列实际适用的历史风险、复现与证据、新经验及边界，不修改长期记忆。涉及本机升级时附人工检查清单（备份、隔离验证、单独授权切换、核对会话与插件、恢复路径），不得执行升级。两份文件避免重复检查日志。依据 device-acceptance.json 分列触屏和触控板模拟结果、版本、证据路径与限制，注明模拟范围，不得宣称实机通过。核对本轮 regression.json，单列最终回归实际执行、同版复用、失败、未执行、CI 状态和证据。pending 表示未执行。不得把三方 CR 通过写成最终回归通过。\n对照 scope.md 核对原范围和逐轮明确批准的增量。新增授权只适用于列明的文件与行为，其他限制和交付方式不变。\n直接引用 logic.json、compat.json、evidence.json 的原始结论和 CR 版本。单列其后的回修、当前验证版本和最终回归结果，不得把回修虚报成再次通过 CR。先将 delivery.json 初始化为 {\"completed\":false}，只有实际交付节点能确认完成。",
          "inputs": [
            "plan.md",
            "changes.md",
            "checks.json",
            "gate.json",
            "experience.md",
            "checks.md",
            "device-acceptance.json",
            "regression.json",
            "scope.md",
            "logic.json",
            "compat.json",
            "evidence.json",
            "round.json",
            "changes.json"
          ],
          "outputs": [
            "summary.md",
            "lessons.md",
            "delivery.json"
          ]
        },
        {
          "id": "ready_to_ship",
          "label": "是否通过全部验收",
          "kind": "condition",
          "condition": {
            "file": "gate.json",
            "key": "passed",
            "equals": true
          },
          "whenTrue": [
            {
              "id": "regression_before_accept",
              "kind": "condition",
              "label": "交付前核验最终回归记录",
              "condition": {
                "file": "regression.json",
                "key": "verdict",
                "equals": {
                  "passed": true,
                  "complete": true,
                  "sameVersion": true,
                  "isolation": true
                }
              },
              "whenTrue": [
                {
                  "id": "verify_before_accept",
                  "label": "核对本轮验证确实通过",
                  "kind": "condition",
                  "condition": {
                    "file": "checks.json",
                    "key": "passed",
                    "equals": true,
                    "requiredText": [
                      "coverageEvidence.cases",
                      "coverageEvidence.gestures",
                      "coverageEvidence.baseline",
                      "coverageEvidence.isolation"
                    ]
                  },
                  "whenTrue": [
                    {
                      "id": "coverage_before_delivery",
                      "label": "复核批准的覆盖标志与证据",
                      "kind": "condition",
                      "condition": {
                        "file": "checks.json",
                        "key": "coverage",
                        "equals": {
                          "cases": true,
                          "gestures": true,
                          "baseline": true,
                          "isolation": true
                        },
                        "requiredText": [
                          "coverageEvidence.cases",
                          "coverageEvidence.gestures",
                          "coverageEvidence.baseline",
                          "coverageEvidence.isolation"
                        ]
                      },
                      "whenTrue": [
                        {
                          "id": "publish_choice",
                          "label": "是否明确选择推送到 fork/main",
                          "kind": "condition",
                          "condition": {
                            "file": "request.json",
                            "key": "values.delivery",
                            "equals": "提交并推送到 fork/main"
                          },
                          "whenTrue": [
                            {
                              "id": "accept",
                              "label": "最终确认推送至 fork/main",
                              "kind": "approval",
                              "question": "三方复审和最终回归已完成。核对改动、验证证据和交付限制后，是否提交并推送至 lxy12306/paseo 的 main？拒绝则保留本地修改，不提交、不推送。",
                              "inputs": [
                                "summary.md",
                                "checks.md",
                                "lessons.md",
                                "checks.json",
                                "device-acceptance.json",
                                "regression.json",
                                "gate.json",
                                "round.json",
                                "changes.json",
                                "baseline.json",
                                "request.json",
                                "scope.md",
                                "logic.json",
                                "compat.json",
                                "evidence.json",
                                "changes.md"
                              ],
                              "fields": [],
                              "onReject": "stop",
                              "output": "acceptance.json"
                            },
                            {
                              "id": "publisher",
                              "label": "提交与推送负责人",
                              "kind": "create-agent",
                              "provider": "pi",
                              "model": "kuafu/deepseek-v4.1-flash-1214",
                              "thinking": "high",
                              "access": "write"
                            },
                            {
                              "id": "push_fork",
                              "label": "提交并核对 fork/main",
                              "kind": "agent-turn",
                              "agent": "publisher",
                              "prompt": "先读取 baseline.json，仅在其中 root 指定且经核对的 Paseo 源码仓库中处理项目。若未能确认根目录，不得执行项目操作。所有项目命令显式定位该根目录，遵守根目录和相关子目录的 AGENTS.md。用 workflow_read_artifact 读取所有声明输入，用 workflow_write_artifact 写齐本节点声明的每个输出，文件名按声明，JSON 写原始合法 JSON，不加代码围栏。中文简报。不得重启 6767 主服务、安装或热重载插件、替换桌面版或操作用户实际会话。 保留用户原有改动，禁止覆盖、回滚或暂存无关内容。不要切换分支或另开工作副本。\n核实 checks.json.passed 和 coverage 四项均为 true、coverageEvidence 四项有实证或不适用依据、device-acceptance.json.passed 为 true、regression.json.verdict 四项均为 true，且与 round.json 同轮同版。任何一项不符立即停止。只允许执行验收页已确认的“提交并推送到 fork/main”。核对 request.json 中 approved 为布尔 true、values.delivery 完全匹配且备注无相反要求，gate.json.passed 和 checks.json.passed 均为布尔 true。确认 gate.json.done 为 true，gate.json 与 checks.json 的 round、head 一致，版本差异仅限已授权且通过复验的回修链；复核轮次、仓库、分支、基线 HEAD、已审查文件摘要、暂存区和变更归属；如有漂移、用户已有暂存内容、无法拆分的重叠改动或存在未解决问题，停止并明确原因。若无本次修改，不创建空提交或推送。提交前按仓库规则运行 npm run format，确保不修改无关内容，再次核对审查版本。只按路径暂存本次已验收的变更，复核暂存差异与 git diff --cached --check，正常提交并保留钩子；禁止强推、重置、改写历史或重复提交。若本节点在恢复中，先核对仓库历史和已有结果再决定剩余步骤。\n推送前确认本地为 main，fork 的读取和推送地址都指向 GitHub lxy12306/paseo，远端 main 等于本轮基线，待推送仅本次已验收提交且内容未变化。任一不符就不推送。只允许 git push fork HEAD:refs/heads/main，禁止推送 origin。以 git ls-remote fork refs/heads/main 核对哈希，若已匹配则不重复推送。\n将实际结果、提交哈希、是否已推送、剩余改动与阻塞原因写入 delivery.md，并简短回复。禁止将失败报告成成功。\n\n引用 lessons.md 中与交付有关的已验证结论。交付时分别说明源码、本地提交、远端、独立构建与本机运行状态，只声明实际完成的部分。切勿把推送成功写成桌面端已更新。\n\n本仓库的 fork 可能通过 HTTPS 读取、SSH 推送，比较实际所有者与仓库名。区分 origin/main 与 fork/main。网络中断或推送返回不明时先读远端引用，若已是目标提交则记录已送达，未确认前不要重复提交、强推或覆盖他人的更新。\n对照 scope.md 核对原范围和逐轮明确批准的增量。新增授权只适用于列明的文件与行为，其他限制和交付方式不变。\n先核对启动选择和限制，再核对原始 CR 及回修链、当前逐文件摘要、同版验证、触控和完整回归。只按批准方式交付。恢复时先确认外部操作结果，绝不重复提交或推送。将实际结果写入 delivery.md，最后覆盖 delivery.json，只有确认所选交付已完成才写 completed=true 并列明证据。任何失败、漂移、未确认或材料不符都写 completed=false 和原因，等待解决，不得宣称交付成功。 还必须检查本次最终推送审批 acceptance.json 的 approved 严格为 true，备注无限制且证据未变化，否则禁止暂存、提交和推送。",
                              "inputs": [
                                "request.json",
                                "baseline.json",
                                "changes.json",
                                "checks.json",
                                "gate.json",
                                "summary.md",
                                "acceptance.json",
                                "lessons.md",
                                "device-acceptance.json",
                                "regression.json",
                                "round.json",
                                "scope.md",
                                "changes.md"
                              ],
                              "outputs": [
                                "delivery.md",
                                "delivery.json"
                              ]
                            }
                          ],
                          "otherwise": [
                            {
                              "id": "commit_choice",
                              "label": "是否仅提交本地",
                              "kind": "condition",
                              "condition": {
                                "file": "request.json",
                                "key": "values.delivery",
                                "equals": "提交到本地分支"
                              },
                              "whenTrue": [
                                {
                                  "id": "committer",
                                  "label": "本地提交负责人",
                                  "kind": "create-agent",
                                  "provider": "pi",
                                  "model": "kuafu/deepseek-v4.1-flash-1214",
                                  "thinking": "high",
                                  "access": "write"
                                },
                                {
                                  "id": "commit_local",
                                  "label": "仅提交到本地分支",
                                  "kind": "agent-turn",
                                  "agent": "committer",
                                  "prompt": "先读取 baseline.json，仅在其中 root 指定且经核对的 Paseo 源码仓库中处理项目。若未能确认根目录，不得执行项目操作。所有项目命令显式定位该根目录，遵守根目录和相关子目录的 AGENTS.md。用 workflow_read_artifact 读取所有声明输入，用 workflow_write_artifact 写齐本节点声明的每个输出，文件名按声明，JSON 写原始合法 JSON，不加代码围栏。中文简报。不得重启 6767 主服务、安装或热重载插件、替换桌面版或操作用户实际会话。 保留用户原有改动，禁止覆盖、回滚或暂存无关内容。不要切换分支或另开工作副本。\n核实 checks.json.passed 和 coverage 四项均为 true、coverageEvidence 四项有实证或不适用依据、device-acceptance.json.passed 为 true、regression.json.verdict 四项均为 true，且与 round.json 同轮同版。任何一项不符立即停止。只允许执行启动时明确选择的“提交到本地分支”。核对 request.json 中 approved 为布尔 true、values.delivery 完全匹配且备注无相反要求，gate.json.passed 和 checks.json.passed 均为布尔 true。确认 gate.json.done 为 true，gate.json 与 checks.json 的 round、head 一致，版本差异仅限已授权且通过复验的回修链；复核轮次、仓库、分支、基线 HEAD、已审查文件摘要、暂存区和变更归属；如有漂移、用户已有暂存内容、无法拆分的重叠改动或存在未解决问题，停止并明确原因。若无本次修改，不创建空提交或推送。提交前按仓库规则运行 npm run format，确保不修改无关内容，再次核对审查版本。只按路径暂存本次已验收的变更，复核暂存差异与 git diff --cached --check，正常提交并保留钩子；禁止强推、重置、改写历史或重复提交。若本节点在恢复中，先核对仓库历史和已有结果再决定剩余步骤。\n严禁推送或发布。\n将实际结果、提交哈希、是否已推送、剩余改动与阻塞原因写入 delivery.md，并简短回复。禁止将失败报告成成功。\n\n引用 lessons.md 中与交付有关的已验证结论。交付时分别说明源码、本地提交、远端、独立构建与本机运行状态，只声明实际完成的部分。切勿把推送成功写成桌面端已更新。\n对照 scope.md 核对原范围和逐轮明确批准的增量。新增授权只适用于列明的文件与行为，其他限制和交付方式不变。\n先核对启动选择和限制，再核对原始 CR 及回修链、当前逐文件摘要、同版验证、触控和完整回归。只按批准方式交付。恢复时先确认外部操作结果，绝不重复提交或推送。将实际结果写入 delivery.md，最后覆盖 delivery.json，只有确认所选交付已完成才写 completed=true 并列明证据。任何失败、漂移、未确认或材料不符都写 completed=false 和原因，等待解决，不得宣称交付成功。",
                                  "inputs": [
                                    "request.json",
                                    "baseline.json",
                                    "changes.json",
                                    "checks.json",
                                    "gate.json",
                                    "summary.md",
                                    "lessons.md",
                                    "device-acceptance.json",
                                    "regression.json",
                                    "round.json",
                                    "scope.md",
                                    "changes.md"
                                  ],
                                  "outputs": [
                                    "delivery.md",
                                    "delivery.json"
                                  ]
                                }
                              ],
                              "otherwise": [
                                {
                                  "id": "local",
                                  "label": "保留改动并汇报本地状态",
                                  "kind": "agent-turn",
                                  "agent": "scout",
                                  "prompt": "先读取 baseline.json，仅在其中 root 指定且经核对的 Paseo 源码仓库中处理项目。若未能确认根目录，不得执行项目操作。所有项目命令显式定位该根目录，遵守根目录和相关子目录的 AGENTS.md。用 workflow_read_artifact 读取所有声明输入，用 workflow_write_artifact 写齐本节点声明的每个输出，文件名按声明，JSON 写原始合法 JSON，不加代码围栏。中文简报。不得重启 6767 主服务、安装或热重载插件、替换桌面版或操作用户实际会话。 只读核查，不改项目文件或 Git 状态，不启动测试套件，不派生其他 Agent。 用当前真实状态核对验收版本，输出 delivery.md，说明完成了什么、有无新变化、如何验证、修改保留在哪个分支，明确没有提交或推送。\n\n引用 lessons.md 中与交付有关的已验证结论。交付时分别说明源码、本地提交、远端、独立构建与本机运行状态，只声明实际完成的部分。切勿把推送成功写成桌面端已更新。\n对照 scope.md 核对原范围和逐轮明确批准的增量。新增授权只适用于列明的文件与行为，其他限制和交付方式不变。\n先核对启动选择和限制，再核对原始 CR 及回修链、当前逐文件摘要、同版验证、触控和完整回归。只按批准方式交付。恢复时先确认外部操作结果，绝不重复提交或推送。将实际结果写入 delivery.md，最后覆盖 delivery.json，只有确认所选交付已完成才写 completed=true 并列明证据。任何失败、漂移、未确认或材料不符都写 completed=false 和原因，等待解决，不得宣称交付成功。",
                                  "inputs": [
                                    "baseline.json",
                                    "summary.md",
                                    "checks.json",
                                    "lessons.md",
                                    "scope.md",
                                    "changes.json",
                                    "round.json",
                                    "device-acceptance.json",
                                    "regression.json",
                                    "gate.json",
                                    "changes.md",
                                    "request.json"
                                  ],
                                  "outputs": [
                                    "delivery.md",
                                    "delivery.json"
                                  ]
                                }
                              ]
                            }
                          ]
                        }
                      ],
                      "otherwise": []
                    }
                  ],
                  "otherwise": []
                }
              ],
              "otherwise": []
            }
          ],
          "otherwise": []
        }
      ],
      "onLimit": []
    }
  ]
}
""")
