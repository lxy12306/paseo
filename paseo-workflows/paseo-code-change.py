# Paseo workflow v1
await workflow(r"""
{
  "version": 1,
  "nodes": [
    {
      "id": "request",
      "label": "填写修改需求",
      "kind": "approval",
      "question": "要让 Paseo 的哪项行为发生什么变化？写一句话即可。确认后会在当前工作区内核实过的 Paseo 仓库修改和验证代码，验收前不会提交、推送或更新桌面版。",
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
        }
      ],
      "onReject": "stop",
      "output": "request.json"
    },
    {
      "id": "lead",
      "label": "方案与验收负责人",
      "kind": "create-agent",
      "provider": "pi",
      "model": "local-omlx/DeepSeek-V4.1-Flash-1214-oQ4e-mtp-abliterated",
      "access": "read-only"
    },
    {
      "id": "baseline",
      "label": "核对仓库，筛选适用的历史问题",
      "kind": "agent-turn",
      "agent": "lead",
      "prompt": "只在当前工作区内定位 Paseo 源码。优先用 git rev-parse --show-toplevel 核对当前检出目录。若从 Documents 根目录启动且当前目录不属于 Git 仓库，仅检查其下 Codex/*/paseo-orchestration 的直接匹配项，不递归扫描。只有唯一且经核实的目标仓库才可继续；有歧义或无法定位时令 ready=false。把核实过的真实绝对路径写入 baseline.json 的 root。所有项目命令显式定位该根目录，遵守根目录和相关子目录的 AGENTS.md。用 workflow_read_artifact 读取所有声明输入，用 workflow_write_artifact 写齐本节点声明的每个输出，文件名按声明，JSON 写原始合法 JSON，不加代码围栏。中文简报。不得重启 6767 主服务、安装或热重载插件、替换桌面版或操作用户实际会话。 只读核查，不改项目文件或 Git 状态，不启动测试套件，不派生其他 Agent。\n读取 request.json 的 values.change、acceptance、limits 和备注，明确可观察的验收条件。先核对真实仓库根目录、Paseo 包、当前分支、HEAD、fork 与 origin、暂存区和未跟踪文件，阅读相关实现与测试。记录开始前的文件状态和必要的内容摘要，避免之后把用户改动算作本次成果。仓库应是 lxy12306/paseo 的本地源码，origin 可能指向 getpaseo/paseo。不要扫描无关文稿。\n输出 baseline.json，含 ready 布尔值、root、branch、head、fork、已有改动清单、阻塞原因。仅在仓库正确且需求可执行、可以保护原有改动时设 ready=true。plan.md 列出需求、关键代码位置、最小方案、验收标准和定向验证步骤，说明预计变化。next.md 给出第一轮实现任务，若已满足需求则要求核验并保持无变化。若受阻，仍交齐全部声明文件，说明需补充的最少信息。\n\n把下面的 Paseo 实战经验落实到 experience.md。先用本次需求、源码和当前构建行为判断适用性。历史提交只用于定位，避免把旧版本的限制永久写进新代码。每个相关场景写清“过去怎么出错、这次要守住什么、如何复现与判定、由谁核查”。不相关的合并为一行，不安排无关构建。若预检受阻，标记为待核实。后续发现改动范围变化时补充检查。\n• 项目定位。本对话可能开在整个 Documents 下。不要把工作区 cwd 当作 Git 根目录，也不要在文稿根目录递归搜索。用 git rev-parse --show-toplevel 和 git remote -v 核对代码仓库。历史上 main 跟踪的是上游 origin/main，个人远端是 fork/main；相对 origin 的 ahead 数不能决定应当推送哪些提交。\n• 本机环境。开发命令通常指向仓库 .dev/paseo-home，桌面端通常使用 ~/.paseo，主服务在 6767。旧包和新包都可能显示 0.21.3。区分源码提交、dist、桌面包内的 builtin-plugins、实际加载的插件目录，不能用一个版本号或开发环境通过来证明桌面已生效。\n• 独立插件。4b399d7b 中 Bunny 和 agent-orchestration 在仓库可编译，但复制出仓库会缺 @getpaseo/client 类型及传递依赖。ef126454 起 packages/server/scripts/build-plugins.mjs 将服务端依赖打入入口。核对当前构建链，不依赖本机临时补包。\n• 审批页。c1cda48a 解决了用户要离开面板读文件、手写结构化参数的问题。保持每个审批节点独立页面、内联材料、必要表单和确认/拒绝操作。旧流程和并发审批也要可用。\n• Bunny。4b399d7b 和 62dce6a2 暴露过草稿串写、目标消失后误投原工作区、重复创建和离线恢复问题。明确当前会话、目标工作区和执行子代理三者的关系。历史上宿主可创建项目外工作区，但未声明 projectless_workspaces 能力的客户端看不见它，检查当前实际能力。\n• 桌面文件权限。如果涉及 macOS 弹窗，区分请求方是桌面应用、内置进程还是外部 Node，核对触发动作、所需路径、应用身份和签名。避免启动时无关的文稿、外接卷遍历。不要把系统授权与 Agent 命令审批混为一谈，不要承诺静默授权。",
      "inputs": [
        "request.json"
      ],
      "outputs": [
        "baseline.json",
        "plan.md",
        "next.md",
        "experience.md"
      ]
    },
    {
      "id": "ready",
      "label": "仓库和需求是否就绪",
      "kind": "condition",
      "condition": {
        "file": "baseline.json",
        "key": "ready",
        "equals": true
      },
      "whenTrue": [
        {
          "id": "engineer",
          "label": "实现与验证",
          "kind": "create-agent",
          "provider": "pi",
          "model": "local-omlx/DeepSeek-V4.1-Flash-1214-oQ4e-mtp-abliterated",
          "access": "write"
        },
        {
          "id": "logic",
          "label": "功能与数据审查员",
          "kind": "create-agent",
          "provider": "pi",
          "model": "qwen-token-plan-individual-cn/qwen4-max",
          "access": "read-only"
        },
        {
          "id": "compat",
          "label": "交互与兼容审查员",
          "kind": "create-agent",
          "provider": "pi",
          "model": "qwen-token-plan-individual-cn/glm-5.3",
          "access": "read-only"
        },
        {
          "id": "evidence",
          "label": "测试与回归审查员",
          "kind": "create-agent",
          "provider": "pi",
          "model": "local-omlx/DeepSeek-V4.1-Flash-1214-oQ4e-mtp-abliterated",
          "access": "read-only"
        },
        {
          "id": "cycle",
          "label": "实现与复审，直到验收通过或遇到阻塞",
          "kind": "loop",
          "maxIterations": 100,
          "until": {
            "file": "gate.json",
            "key": "done",
            "equals": true
          },
          "body": [
            {
              "id": "implement",
              "label": "实现需求或复现并修复上轮问题",
              "kind": "agent-turn",
              "agent": "engineer",
              "prompt": "先读取 baseline.json，仅在其中 root 指定且经核对的 Paseo 源码仓库中处理项目。若未能确认根目录，不得执行项目操作。所有项目命令显式定位该根目录，遵守根目录和相关子目录的 AGENTS.md。用 workflow_read_artifact 读取所有声明输入，用 workflow_write_artifact 写齐本节点声明的每个输出，文件名按声明，JSON 写原始合法 JSON，不加代码围栏。中文简报。不得重启 6767 主服务、安装或热重载插件、替换桌面版或操作用户实际会话。 保留用户原有改动，禁止覆盖、回滚或暂存无关内容。不要切换分支或另开工作副本。 本节点禁止提交和推送。\n按当前工作流节点路径中的轮次执行。第 1 轮按 plan.md 实现需求并补充针对性回归测试。后续轮次先读取 next.md 和实际 diff，只解决有证据的问题，保持改动最小。开始前重新比对基线、分支和已有改动；若遇用户变更冲突、路径不符或需要改动范围外的系统，停止写入并报告。恢复中断时先检查已完成的工作。涉及协议、路由或插件时先查相应项目规范。遵守原有设计和跨平台行为。\n每一轮都覆盖输出。changes.json 包含当前 round、状态 implemented / unchanged / blocked、相对路径列表 files（包含新文件）、原因。changes.md 简述本轮变更、累计差异、对上轮问题的逐项处理及剩余问题。请勿将历史产物当作本轮结果。\n\n先读 experience.md，只应用与当前变更相关的经验。优先在最小失败路径上确认根因，能写回归用例时先保留失败证据，再修源头。不要靠忽略错误、加长等待、改测试预期或重启服务掩盖问题。在 changes.md 逐条回应历史风险和上轮发现，注明本轮是否新增受影响模块。\n• 异步表单按稳定实体 ID 和草稿版本隔离。旧请求只能清理已提交的版本；切换视图、页签或目标后，迟到响应不得抢回焦点。错误只显示在所属表单。订阅暂缺目标时保留 ID 和草稿，暂停提交，不能回退当前工作区。删除过的目标不能因迟到 RPC 被重新插入。断流提供重连；重新收到快照再恢复操作。成功回执保留到列表确认同一 ID。\n• 同一创建意图沿用 requestId，空格归一后相同输入重试复用；一次成功后再同名创建应使用新 ID。主管工具也要传递稳定键和取消信号。关键异步等待后、产生副作用前检查取消。每个键的分配和清理串行化；仅回收本次新建、明确未使用的空目录。不能删除用户目录或结果未知的目录。\n• 工作区创建返回的 workspaceId 用于创建事项，执行前刷新并核对可用性，子代理必须在所选工作区实际 cwd 运行，主管保留原会话。不要把普通项目放在 daemon 私有状态目录或其保留的 workspaces 子树。当前 Bunny 默认使用 ~/Paseo/Bunny，自定义 PASEO_HOME 有独立目录，保留用户已有路径。\n• 审批页面以 agentId、runId 和执行节点 key 隔离，循环轮次也要区分。用声明的字段类型和数据版本校验决定，拒绝无需补齐必填字段，遵守 onReject。材料变化时先刷新再提交；停止、已完成或旧运行的操作不得改写当前状态。并行分支不得覆盖彼此产物。写入结果后再对外确认，恢复时不能重复执行已完成的副作用。\n• 涉及协议或跨包类型时先查项目兼容文档和客户端能力声明。接口变化需同步核对共享契约、服务端、客户端和工具。不要用类型断言掩盖旧声明。",
              "inputs": [
                "request.json",
                "baseline.json",
                "plan.md",
                "next.md",
                "experience.md"
              ],
              "outputs": [
                "changes.json",
                "changes.md"
              ]
            },
            {
              "id": "verify",
              "label": "验证改动，重放相关历史故障",
              "kind": "agent-turn",
              "agent": "engineer",
              "prompt": "先读取 baseline.json，仅在其中 root 指定且经核对的 Paseo 源码仓库中处理项目。若未能确认根目录，不得执行项目操作。所有项目命令显式定位该根目录，遵守根目录和相关子目录的 AGENTS.md。用 workflow_read_artifact 读取所有声明输入，用 workflow_write_artifact 写齐本节点声明的每个输出，文件名按声明，JSON 写原始合法 JSON，不加代码围栏。中文简报。不得重启 6767 主服务、安装或热重载插件、替换桌面版或操作用户实际会话。 保留用户原有改动，禁止覆盖、回滚或暂存无关内容。不要切换分支或另开工作副本。 不提交、不推送。本轮只验证及格式化。只使用本机项目工具链，必要时优先使用 .dev/tools 下的 Node 22。若 blocked、基线冲突或目录不符，记录未通过并停止项目操作。\n在保护无关改动的前提下使用仓库 npm 格式化脚本，先格式化再验证。仅运行本次修改涉及的具体测试文件或用例；禁止全量测试，避免重复执行同一版本已通过的套件。运行 npm run typecheck、npm run lint、git diff --check，核对新文件和暂存区。界面改动使用隔离主机做定向浏览器验证并保留可查看的截图路径。若影响独立插件或打包，按项目规范构建，在仓库外临时目录验证产物编译与启动，避免借用源码依赖。不要操作本机生产插件。若依赖声明过期，先按仓库说明重建有关包。\n每轮重写 checks.json，包含 round、passed 布尔值、head、最终文件清单、每个改动文件的 SHA-256（删除用 deleted）、实际执行的命令、退出码和阻塞项。检查未完成、结果过期、必要测试未跑或失败均不能标通过。checks.md 用中文按验收点列出证据、环境限制和未覆盖项。\n\n按 experience.md 和实际 diff 选择相关验证项，以下命令来自本仓库实测，执行前核对当前 scripts、依赖和目标文件。预检受阻时不执行项目操作。验证只由此节点统一调度，复审者读证据，不重复跑已通过的同版套件。\n1. 先查 node -v 和仓库 engines。必要时仅为当前命令将仓库 .dev/tools/node-v22.20.0-darwin-arm64/bin 置于 PATH 前，目录需实际存在且平台匹配。跨包声明过期时按影响范围选择 npm run build:client 或 npm run build:server 后再复核，不要直接改 dist。\n2. 对修改到的测试文件，曾用 npm run test --workspace=@getpaseo/builtin-plugins -- bunny/server/service.test.ts --bail=1 或将文件替换为 agent-orchestration/server/workflow.test.ts。优先补到原有套件，用实际改动范围选择，不要运行整个工作区测试。\n3. 面板场景可用 EXPO_NO_WEB_SETUP=1 npm run test:e2e --workspace=@getpaseo/app -- e2e/browser/plugin-workspace-panels.spec.ts --workers=1 --grep '相关用例名'，先确认 Web 依赖已就绪，把占位内容替换为真实匹配词，如 Bunny、parallel approvals、legacy gate。确认命中用例且隔离测试主机确实启动。同一 test-results 目录禁止并发跑两次。用现有 WebSocket gate 控制先后顺序，不依赖固定睡眠。结束先断开测试页面再卸载测试插件，核查控制台异常来源。重要界面至少保留操作入口、填写态、成功态的可查看截图，按适用范围补窄屏、暗色或异常态。在下一次运行前把证据保存至本次专用的非跟踪目录，避免测试清空结果，避免截图带入真实会话数据。\n4. 更改独立插件、构建或分发链时，确保编译器与当前源码一致。当前可用 node packages/server/scripts/build-plugins.mjs 构建，再用 node --test scripts/builtin-plugins-dist.test.mjs 检验分发产物。核实 bunny 与 agent-orchestration 分别从 packages/server/dist/server/builtin-plugins 单独复制到仓库外、无仓库 node_modules 可借用时能编译和启动，检查服务端钩子与客户端入口。如改桌面打包，还要针对最终包内实际产物使用同版 compileDirectoryPlugin 在隔离目录验证，记录产物来源。仅本机补依赖或只测试源码不算独立分发通过。\n5. 仅在排查旧版裸源码时，曾需同构建 client、relay 的 package.json 和声明文件，编排还依赖插件层 ajv 8.20.0 及依赖树。根目录 ajv 可能不同。新构建优先修打包链，禁止改动在用插件或手工补生产依赖。\nchecks.json 增加 scenarios 数组，每项记录历史问题、适用性、轮次、操作、预期、观察结果、证据及结论。未执行的适用项标为未验证并将 passed 设为 false；确实无关才允许不适用。checks.md 区分真实测试、模拟事件、静态推断和未验证内容。",
              "inputs": [
                "baseline.json",
                "plan.md",
                "changes.json",
                "changes.md",
                "experience.md"
              ],
              "outputs": [
                "checks.json",
                "checks.md"
              ]
            },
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
                    "prompt": "先读取 baseline.json，仅在其中 root 指定且经核对的 Paseo 源码仓库中处理项目。若未能确认根目录，不得执行项目操作。所有项目命令显式定位该根目录，遵守根目录和相关子目录的 AGENTS.md。用 workflow_read_artifact 读取所有声明输入，用 workflow_write_artifact 写齐本节点声明的每个输出，文件名按声明，JSON 写原始合法 JSON，不加代码围栏。中文简报。不得重启 6767 主服务、安装或热重载插件、替换桌面版或操作用户实际会话。 只读核查，不改项目文件或 Git 状态，不启动测试套件，不派生其他 Agent。\n检查需求逐项实现、调用链、状态一致性、异步时序、重试、取消、错误恢复和数据保留。 独立阅读实际改动及相关源码、未跟踪文件与回归测试，不依赖实现者的结论。用当前轮次与 checks.json 中的内容摘要核验审查版本。复查历史问题是否真正解决。只报告与本需求关联且有依据的可操作问题，不为凑数提风格偏好。\n每轮覆盖 logic.json，包含 round、head、核对的文件摘要、passed 布尔值、findings 数组和未核实范围。每项问题给出严重程度、文件与行号、触发条件、影响、证据和修复建议。若无问题明确写空数组，证据不全时说明原因。\n\n对照 experience.md 和真实事件顺序复查。Bunny 重点检查工作区 A→B 后旧快照只含 A、B 被移除后收到成功回复、成功与断流两种先后顺序、同名不同 ID、取消与丢响应重试。核对旧草稿恢复、请求次数、实际 workspaceId、子代理 cwd 及主管会话。主管繁忙时不要中断当前轮；替换提示引发的旧轮取消不能覆盖新轮结果。审批重点检查并行提交、材料版本变化、拒绝与停止竞态、重载恢复、重复执行和输出路径冲突。只对适用项判断。",
                    "inputs": [
                      "request.json",
                      "baseline.json",
                      "plan.md",
                      "changes.json",
                      "changes.md",
                      "checks.json",
                      "checks.md",
                      "experience.md"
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
                    "prompt": "先读取 baseline.json，仅在其中 root 指定且经核对的 Paseo 源码仓库中处理项目。若未能确认根目录，不得执行项目操作。所有项目命令显式定位该根目录，遵守根目录和相关子目录的 AGENTS.md。用 workflow_read_artifact 读取所有声明输入，用 workflow_write_artifact 写齐本节点声明的每个输出，文件名按声明，JSON 写原始合法 JSON，不加代码围栏。中文简报。不得重启 6767 主服务、安装或热重载插件、替换桌面版或操作用户实际会话。 只读核查，不改项目文件或 Git 状态，不启动测试套件，不派生其他 Agent。\n检查真实用户路径、交互反馈、边界条件、桌面端和移动端表现，以及涉及的 API、协议、插件和旧版兼容。纯后端改动重点看调用方、接口契约与迁移风险。 独立阅读实际改动及相关源码、未跟踪文件与回归测试，不依赖实现者的结论。用当前轮次与 checks.json 中的内容摘要核验审查版本。复查历史问题是否真正解决。只报告与本需求关联且有依据的可操作问题，不为凑数提风格偏好。\n每轮覆盖 compat.json，包含 round、head、核对的文件摘要、passed 布尔值、findings 数组和未核实范围。每项问题给出严重程度、文件与行号、触发条件、影响、证据和修复建议。若无问题明确写空数组，证据不全时说明原因。\n\n按 experience.md 站在用户入口核对真实流程。界面需要让第一次使用的人直接看懂。截图应包含点击前入口，按钮展开后可能已改名。检查宽屏、窄屏、明暗主题和滚动可达性。审批材料应在独立页直接查看，多页切换保留各自表单，拒绝无需手填 JSON，旧版自由文本、负向条件和循环路由保持原意。Bunny 关注目标显示与提交位置一致、用户切走后不被拉回、错误不串表单。涉及 macOS 时区分 Electron 与浏览器行为，不能把 Web 截图作为桌面授权验证。",
                    "inputs": [
                      "request.json",
                      "baseline.json",
                      "plan.md",
                      "changes.json",
                      "changes.md",
                      "checks.json",
                      "checks.md",
                      "experience.md"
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
                    "prompt": "先读取 baseline.json，仅在其中 root 指定且经核对的 Paseo 源码仓库中处理项目。若未能确认根目录，不得执行项目操作。所有项目命令显式定位该根目录，遵守根目录和相关子目录的 AGENTS.md。用 workflow_read_artifact 读取所有声明输入，用 workflow_write_artifact 写齐本节点声明的每个输出，文件名按声明，JSON 写原始合法 JSON，不加代码围栏。中文简报。不得重启 6767 主服务、安装或热重载插件、替换桌面版或操作用户实际会话。 只读核查，不改项目文件或 Git 状态，不启动测试套件，不派生其他 Agent。\n核对测试是否能捕获原问题，检查反例、未覆盖分支、验证结果可信度及打包后独立运行风险。不要重复执行测试。 独立阅读实际改动及相关源码、未跟踪文件与回归测试，不依赖实现者的结论。用当前轮次与 checks.json 中的内容摘要核验审查版本。复查历史问题是否真正解决。只报告与本需求关联且有依据的可操作问题，不为凑数提风格偏好。\n每轮覆盖 evidence.json，包含 round、head、核对的文件摘要、passed 布尔值、findings 数组和未核实范围。每项问题给出严重程度、文件与行号、触发条件、影响、证据和修复建议。若无问题明确写空数组，证据不全时说明原因。\n\n从 experience.md 的历史失败反推尚未证实的环节。核查用例名实际命中、场景时序与断言匹配、无跳过冒充通过，截图和测试产物来自同版改动。核对宿主是否隔离，无生产会话被触碰。涉及分发时必须区分仓库内源码、仓库外独立复制品、最终桌面包和本机正在使用的副本，检查是否误用上层依赖。核对命令、实际输出、退出状态与文件摘要；证据缺失时写清最小补验方法。",
                    "inputs": [
                      "request.json",
                      "baseline.json",
                      "plan.md",
                      "changes.json",
                      "changes.md",
                      "checks.json",
                      "checks.md",
                      "experience.md"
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
              "label": "核实问题并决定是否需要再改",
              "kind": "agent-turn",
              "agent": "lead",
              "prompt": "先读取 baseline.json，仅在其中 root 指定且经核对的 Paseo 源码仓库中处理项目。若未能确认根目录，不得执行项目操作。所有项目命令显式定位该根目录，遵守根目录和相关子目录的 AGENTS.md。用 workflow_read_artifact 读取所有声明输入，用 workflow_write_artifact 写齐本节点声明的每个输出，文件名按声明，JSON 写原始合法 JSON，不加代码围栏。中文简报。不得重启 6767 主服务、安装或热重载插件、替换桌面版或操作用户实际会话。 只读核查，不改项目文件或 Git 状态，不启动测试套件，不派生其他 Agent。\n逐项核对验收条件、实际文件和三个独立结论。以节点路径中的当前轮次、HEAD 和实际内容摘要为准，拒绝过期、缺失或互相矛盾的结果。合并重复问题，用源码和验证证据裁定争议，写明排除误报的依据。禁止靠多数票放行。\n每轮全部重写。summary.md 是直接给用户的验收页，简明展示效果、主要差异、文件范围、测试证据与截图位置、三方意见、修复情况和剩余限制。next.md 标明轮次，列出下一轮要解决的问题、复现方法和验证步骤。最后写 gate.json，含 round、done、passed、reason。仅当所有验收点满足、本轮必需验证通过、三份意见均已核实且无待修问题、实际版本一致时，写布尔 done=true 和 passed=true。仍有可修问题时两者均为 false。等待外部条件、用户澄清或无法安全继续时 done=true、passed=false。未通过时不得进入交付审批。\n\n对照 experience.md、checks.json.scenarios 和真实 diff，检查有没有遗漏触发场景。任何适用场景缺少必要证据、测试失败、轮次或文件摘要不符时，gate.json.passed 必须为 false。下一轮优先重放原始失败场景并核查相邻行为。对已修正的问题列出原始现象、根因、改动位置和本轮证据。修复过程中新增的问题也要纳入复审。\n写 gate.json 前先覆盖 lessons.md，供用户在最后审批页直接查看。用短表列出本次用到的过往经验、实际观察、验证结果和证据位置，再用几句话提炼本次新增经验并写清适用版本与边界。没有新增经验就明确写明。不要把猜测写成结论，也不要自动修改长期记忆。\n若涉及本机升级，附后续人工切换清单。本流程只提供清单，不执行切换。升级前通过桌面包 CLI 的 plugin ls --home \"$HOME/.paseo\" --json 核对两个插件实际来源、路径、状态，记录主机、进程、原会话与活跃任务并备份安装、独立插件和账本；先在仓库外验证新产物。经另行授权后才可以切换，若只涉及插件优先等空闲再单独重载，核对主进程未重启、原会话与账本完整、两个插件 running 且无错误。若更换桌面版，核对新进程确实加载目标构建并保留恢复路径。",
              "inputs": [
                "request.json",
                "baseline.json",
                "plan.md",
                "changes.json",
                "changes.md",
                "checks.json",
                "checks.md",
                "logic.json",
                "compat.json",
                "evidence.json",
                "experience.md"
              ],
              "outputs": [
                "lessons.md",
                "gate.json",
                "next.md",
                "summary.md"
              ]
            }
          ],
          "onLimit": [
            {
              "id": "limit",
              "label": "汇总达到循环上限时的未解决问题",
              "kind": "agent-turn",
              "agent": "lead",
              "prompt": "先读取 baseline.json，仅在其中 root 指定且经核对的 Paseo 源码仓库中处理项目。若未能确认根目录，不得执行项目操作。所有项目命令显式定位该根目录，遵守根目录和相关子目录的 AGENTS.md。用 workflow_read_artifact 读取所有声明输入，用 workflow_write_artifact 写齐本节点声明的每个输出，文件名按声明，JSON 写原始合法 JSON，不加代码围栏。中文简报。不得重启 6767 主服务、安装或热重载插件、替换桌面版或操作用户实际会话。 只读核查，不改项目文件或 Git 状态，不启动测试套件，不派生其他 Agent。 已达到本次循环的运行上限。把仍未通过的验收点、具体证据、受影响文件和建议下一步写到 limit.md，明确保留本地改动且禁止交付。不要继续修改。",
              "inputs": [
                "baseline.json",
                "summary.md",
                "next.md",
                "gate.json",
                "lessons.md"
              ],
              "outputs": [
                "limit.md"
              ]
            }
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
              "id": "verify_before_accept",
              "label": "核对本轮验证确实通过",
              "kind": "condition",
              "condition": {
                "file": "checks.json",
                "key": "passed",
                "equals": true
              },
              "whenTrue": [
                {
                  "id": "accept",
                  "label": "验收改动并选择交付方式",
                  "kind": "approval",
                  "question": "请查看下方的改动摘要、验证结果和本次经验复盘，选择交付方式。默认提交并推送到 fork/main。推送目标仅限 lxy12306/paseo 的 main 分支。拒绝会停止流程，保留本地改动，不会提交或推送。",
                  "inputs": [
                    "summary.md",
                    "checks.md",
                    "lessons.md"
                  ],
                  "fields": [
                    {
                      "key": "delivery",
                      "label": "交付方式",
                      "type": "choice",
                      "required": true,
                      "options": [
                        "提交并推送到 fork/main",
                        "提交到本地分支",
                        "仅保留本地修改"
                      ]
                    }
                  ],
                  "onReject": "stop",
                  "output": "acceptance.json"
                },
                {
                  "id": "publish_choice",
                  "label": "是否明确选择推送到 fork/main",
                  "kind": "condition",
                  "condition": {
                    "file": "acceptance.json",
                    "key": "values.delivery",
                    "equals": "提交并推送到 fork/main"
                  },
                  "whenTrue": [
                    {
                      "id": "push_fork",
                      "label": "提交并核对 fork/main",
                      "kind": "agent-turn",
                      "agent": "engineer",
                      "prompt": "先读取 baseline.json，仅在其中 root 指定且经核对的 Paseo 源码仓库中处理项目。若未能确认根目录，不得执行项目操作。所有项目命令显式定位该根目录，遵守根目录和相关子目录的 AGENTS.md。用 workflow_read_artifact 读取所有声明输入，用 workflow_write_artifact 写齐本节点声明的每个输出，文件名按声明，JSON 写原始合法 JSON，不加代码围栏。中文简报。不得重启 6767 主服务、安装或热重载插件、替换桌面版或操作用户实际会话。 保留用户原有改动，禁止覆盖、回滚或暂存无关内容。不要切换分支或另开工作副本。\n只允许执行验收页已确认的“提交并推送到 fork/main”。核对 acceptance.json 中 approved 为布尔 true、values.delivery 完全匹配且备注无相反要求，gate.json.passed 和 checks.json.passed 均为布尔 true。复核轮次、仓库、分支、基线 HEAD、已审查文件摘要、暂存区和变更归属；如有漂移、用户已有暂存内容、无法拆分的重叠改动或存在未解决问题，停止并明确原因。若无本次修改，不创建空提交或推送。提交前按仓库规则运行 npm run format，确保不修改无关内容，再次核对审查版本。只按路径暂存本次已验收的变更，复核暂存差异与 git diff --cached --check，正常提交并保留钩子；禁止强推、重置、改写历史或重复提交。若本节点在恢复中，先核对仓库历史和已有结果再决定剩余步骤。\n推送前确认本地为 main，fork 的读取和推送地址都指向 GitHub lxy12306/paseo，远端 main 等于本轮基线，待推送仅本次已验收提交且内容未变化。任一不符就不推送。只允许 git push fork HEAD:refs/heads/main，禁止推送 origin。以 git ls-remote fork refs/heads/main 核对哈希，若已匹配则不重复推送。\n将实际结果、提交哈希、是否已推送、剩余改动与阻塞原因写入 delivery.md，并简短回复。禁止将失败报告成成功。\n\n引用 lessons.md 中与交付有关的已验证结论。交付时分别说明源码、本地提交、远端、独立构建与本机运行状态，只声明实际完成的部分。切勿把推送成功写成桌面端已更新。\n\n本仓库的 fork 可能通过 HTTPS 读取、SSH 推送，比较实际所有者与仓库名。区分 origin/main 与 fork/main。网络中断或推送返回不明时先读远端引用，若已是目标提交则记录已送达，未确认前不要重复提交、强推或覆盖他人的更新。",
                      "inputs": [
                        "request.json",
                        "baseline.json",
                        "changes.json",
                        "checks.json",
                        "gate.json",
                        "summary.md",
                        "acceptance.json",
                        "lessons.md"
                      ],
                      "outputs": [
                        "delivery.md"
                      ]
                    }
                  ],
                  "otherwise": [
                    {
                      "id": "commit_choice",
                      "label": "是否仅提交本地",
                      "kind": "condition",
                      "condition": {
                        "file": "acceptance.json",
                        "key": "values.delivery",
                        "equals": "提交到本地分支"
                      },
                      "whenTrue": [
                        {
                          "id": "commit_local",
                          "label": "仅提交到本地分支",
                          "kind": "agent-turn",
                          "agent": "engineer",
                          "prompt": "先读取 baseline.json，仅在其中 root 指定且经核对的 Paseo 源码仓库中处理项目。若未能确认根目录，不得执行项目操作。所有项目命令显式定位该根目录，遵守根目录和相关子目录的 AGENTS.md。用 workflow_read_artifact 读取所有声明输入，用 workflow_write_artifact 写齐本节点声明的每个输出，文件名按声明，JSON 写原始合法 JSON，不加代码围栏。中文简报。不得重启 6767 主服务、安装或热重载插件、替换桌面版或操作用户实际会话。 保留用户原有改动，禁止覆盖、回滚或暂存无关内容。不要切换分支或另开工作副本。\n只允许执行验收页已确认的“提交到本地分支”。核对 acceptance.json 中 approved 为布尔 true、values.delivery 完全匹配且备注无相反要求，gate.json.passed 和 checks.json.passed 均为布尔 true。复核轮次、仓库、分支、基线 HEAD、已审查文件摘要、暂存区和变更归属；如有漂移、用户已有暂存内容、无法拆分的重叠改动或存在未解决问题，停止并明确原因。若无本次修改，不创建空提交或推送。提交前按仓库规则运行 npm run format，确保不修改无关内容，再次核对审查版本。只按路径暂存本次已验收的变更，复核暂存差异与 git diff --cached --check，正常提交并保留钩子；禁止强推、重置、改写历史或重复提交。若本节点在恢复中，先核对仓库历史和已有结果再决定剩余步骤。\n严禁推送或发布。\n将实际结果、提交哈希、是否已推送、剩余改动与阻塞原因写入 delivery.md，并简短回复。禁止将失败报告成成功。\n\n引用 lessons.md 中与交付有关的已验证结论。交付时分别说明源码、本地提交、远端、独立构建与本机运行状态，只声明实际完成的部分。切勿把推送成功写成桌面端已更新。",
                          "inputs": [
                            "request.json",
                            "baseline.json",
                            "changes.json",
                            "checks.json",
                            "gate.json",
                            "summary.md",
                            "acceptance.json",
                            "lessons.md"
                          ],
                          "outputs": [
                            "delivery.md"
                          ]
                        },
                        {
                          "id": "push",
                          "label": "推送本地提交到 fork/main",
                          "kind": "agent-turn",
                          "agent": "engineer",
                          "prompt": "先读取 baseline.json，仅在其中 root 指定且经核对的 Paseo 源码仓库中处理项目。若未能确认根目录，不得执行项目操作。所有项目命令显式定位该根目录，遵守根目录和相关子目录的 AGENTS.md。用 workflow_read_artifact 读取所有声明输入，用 workflow_write_artifact 写齐本节点声明的每个输出，文件名按声明，JSON 写原始合法 JSON，不加代码围栏。中文简报。不得重启 6767 主服务、安装或热重载插件、替换桌面版或操作用户实际会话。 保留用户原有改动，禁止覆盖、回滚或暂存无关内容。不要切换分支或另开工作副本。\n在 commit_local 已完成本地提交后执行推送。核对本地为 main、HEAD 是本次已验收提交、待推送仅本次已验收提交且内容未变化，工作区没有混入本次交付的未提交改动。确认 fork 的读取和推送地址都指向 GitHub lxy12306/paseo，禁止推送 origin。推送前用 git ls-remote fork refs/heads/main 核对远端 main 等于本轮基线或已是目标提交；若远端已有其他新提交或无法确认，停止并说明原因，禁止强推、重置或改写历史。只允许 git push fork HEAD:refs/heads/main，若远端已是目标提交则不重复推送。\n推送后用 git ls-remote fork refs/heads/main 核对远端哈希与本地 HEAD 一致。将提交哈希、是否已推送、远端哈希、剩余改动与阻塞原因写入 delivery.md，并简短回复。禁止将失败报告成成功。\n\n引用 lessons.md 中与交付有关的已验证结论。交付时分别说明源码、本地提交、远端、独立构建与本机运行状态，只声明实际完成的部分。切勿把推送成功写成桌面端已更新。\n\n本仓库的 fork 可能通过 HTTPS 读取、SSH 推送，比较实际所有者与仓库名。区分 origin/main 与 fork/main。网络中断或推送返回不明时先读远端引用，若已是目标提交则记录已送达，未确认前不要重复提交、强推或覆盖他人的更新。",
                          "inputs": [
                            "request.json",
                            "baseline.json",
                            "changes.json",
                            "checks.json",
                            "gate.json",
                            "summary.md",
                            "acceptance.json",
                            "lessons.md"
                          ],
                          "outputs": [
                            "delivery.md"
                          ]
                        }
                      ],
                      "otherwise": [
                        {
                          "id": "local",
                          "label": "保留改动并汇报本地状态",
                          "kind": "agent-turn",
                          "agent": "lead",
                          "prompt": "先读取 baseline.json，仅在其中 root 指定且经核对的 Paseo 源码仓库中处理项目。若未能确认根目录，不得执行项目操作。所有项目命令显式定位该根目录，遵守根目录和相关子目录的 AGENTS.md。用 workflow_read_artifact 读取所有声明输入，用 workflow_write_artifact 写齐本节点声明的每个输出，文件名按声明，JSON 写原始合法 JSON，不加代码围栏。中文简报。不得重启 6767 主服务、安装或热重载插件、替换桌面版或操作用户实际会话。 只读核查，不改项目文件或 Git 状态，不启动测试套件，不派生其他 Agent。 用当前真实状态核对验收版本，输出 delivery.md，说明完成了什么、有无新变化、如何验证、修改保留在哪个分支，明确没有提交或推送。\n\n引用 lessons.md 中与交付有关的已验证结论。交付时分别说明源码、本地提交、远端、独立构建与本机运行状态，只声明实际完成的部分。切勿把推送成功写成桌面端已更新。",
                          "inputs": [
                            "baseline.json",
                            "summary.md",
                            "checks.json",
                            "acceptance.json",
                            "lessons.md"
                          ],
                          "outputs": [
                            "delivery.md"
                          ]
                        }
                      ]
                    }
                  ]
                }
              ],
              "otherwise": [
                {
                  "id": "checks_mismatch",
                  "label": "验证未通过，停止交付",
                  "kind": "agent-turn",
                  "agent": "lead",
                  "prompt": "先读取 baseline.json，仅在其中 root 指定且经核对的 Paseo 源码仓库中处理项目。若未能确认根目录，不得执行项目操作。所有项目命令显式定位该根目录，遵守根目录和相关子目录的 AGENTS.md。用 workflow_read_artifact 读取所有声明输入，用 workflow_write_artifact 写齐本节点声明的每个输出，文件名按声明，JSON 写原始合法 JSON，不加代码围栏。中文简报。不得重启 6767 主服务、安装或热重载插件、替换桌面版或操作用户实际会话。 只读核查，不改项目文件或 Git 状态，不启动测试套件，不派生其他 Agent。 根据本轮实际证据在 delivery.md 和最终回复中列出未通过项、具体原因、现有改动、可行的下一步及需用户决定的事项。明确尚未验收，不提交、不推送。\n\n引用 lessons.md 中与交付有关的已验证结论。交付时分别说明源码、本地提交、远端、独立构建与本机运行状态，只声明实际完成的部分。切勿把推送成功写成桌面端已更新。\n复审结论与验证结果不一致，核对 checks.json 并报告具体差异。即使复审显示通过，只要验证结果未明确通过就停止。",
                  "inputs": [
                    "baseline.json",
                    "summary.md",
                    "gate.json",
                    "next.md",
                    "lessons.md",
                    "checks.json",
                    "checks.md"
                  ],
                  "outputs": [
                    "delivery.md"
                  ]
                }
              ]
            }
          ],
          "otherwise": [
            {
              "id": "blocked",
              "label": "报告阻塞，保留工作现场",
              "kind": "agent-turn",
              "agent": "lead",
              "prompt": "先读取 baseline.json，仅在其中 root 指定且经核对的 Paseo 源码仓库中处理项目。若未能确认根目录，不得执行项目操作。所有项目命令显式定位该根目录，遵守根目录和相关子目录的 AGENTS.md。用 workflow_read_artifact 读取所有声明输入，用 workflow_write_artifact 写齐本节点声明的每个输出，文件名按声明，JSON 写原始合法 JSON，不加代码围栏。中文简报。不得重启 6767 主服务、安装或热重载插件、替换桌面版或操作用户实际会话。 只读核查，不改项目文件或 Git 状态，不启动测试套件，不派生其他 Agent。 根据本轮实际证据在 delivery.md 和最终回复中列出未通过项、具体原因、现有改动、可行的下一步及需用户决定的事项。明确尚未验收，不提交、不推送。\n\n引用 lessons.md 中与交付有关的已验证结论。交付时分别说明源码、本地提交、远端、独立构建与本机运行状态，只声明实际完成的部分。切勿把推送成功写成桌面端已更新。",
              "inputs": [
                "baseline.json",
                "summary.md",
                "gate.json",
                "next.md",
                "lessons.md"
              ],
              "outputs": [
                "delivery.md"
              ]
            }
          ]
        }
      ],
      "otherwise": [
        {
          "id": "preflight_stop",
          "label": "说明无法开始的原因",
          "kind": "agent-turn",
          "agent": "lead",
          "prompt": "先读取 baseline.json，仅在其中 root 指定且经核对的 Paseo 源码仓库中处理项目。若未能确认根目录，不得执行项目操作。所有项目命令显式定位该根目录，遵守根目录和相关子目录的 AGENTS.md。用 workflow_read_artifact 读取所有声明输入，用 workflow_write_artifact 写齐本节点声明的每个输出，文件名按声明，JSON 写原始合法 JSON，不加代码围栏。中文简报。不得重启 6767 主服务、安装或热重载插件、替换桌面版或操作用户实际会话。 只读核查，不改项目文件或 Git 状态，不启动测试套件，不派生其他 Agent。 将未开始修改的原因和继续所需的最少信息写入 delivery.md 并简要回复，不做项目变更。",
          "inputs": [
            "baseline.json",
            "plan.md",
            "experience.md"
          ],
          "outputs": [
            "delivery.md"
          ]
        }
      ]
    }
  ]
}
""")
