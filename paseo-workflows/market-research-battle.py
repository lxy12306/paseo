# Paseo workflow v1
await workflow(r"""
{
  "version": 1,
  "nodes": [
    {
      "id": "request",
      "label": "填写调研主题",
      "kind": "approval",
      "question": "要调研 GitHub 上哪些功能或产品方向？请填写主题与关注点。确认后多位调研 Agent 会分头检索官网、文档、博客、社区讨论、GitHub 等公开来源，由中继 Agent 汇总并逐轮回复各方问题，推动互相质疑与修正，最终输出带引用和落地方案的调研报告。",
      "inputs": [],
      "fields": [
        {
          "key": "topic",
          "label": "调研主题",
          "type": "text",
          "required": true
        },
        {
          "key": "scope",
          "label": "关注范围或对标产品（选填）",
          "type": "text",
          "required": false
        },
        {
          "key": "constraints",
          "label": "约束条件或希望产出的方案方向（选填）",
          "type": "text",
          "required": false
        }
      ],
      "onReject": "stop",
      "output": "request.json"
    },
    {
      "id": "relay",
      "label": "中继汇总员",
      "kind": "create-agent",
      "provider": "pi",
      "access": "read-only"
    },
    {
      "id": "researcher_a",
      "label": "调研员 A · 产品与用户工作流",
      "kind": "create-agent",
      "provider": "pi",
      "access": "read-only"
    },
    {
      "id": "researcher_b",
      "label": "调研员 B · 技术架构与实现",
      "kind": "create-agent",
      "provider": "pi",
      "access": "read-only"
    },
    {
      "id": "researcher_c",
      "label": "调研员 C · 社区痛点与维护成本",
      "kind": "create-agent",
      "provider": "pi",
      "access": "read-only"
    },
    {
      "id": "initial_research",
      "label": "三方并行初查市场与公开资料",
      "kind": "parallel",
      "branches": [
        [
          {
            "id": "research_a_1",
            "label": "初查：产品与用户工作流",
            "kind": "agent-turn",
            "agent": "researcher_a",
            "prompt": "用 workflow_read_artifact 读取 request.json，按主题通过公开网络资料做只读调研（GitHub 只是来源之一）。你负责产品形态、用户工作流、交互入口、功能边界与采用场景：检索相关仓库、README、文档、Release、Issue、Discussion 与 PR，找出当前市面已有功能、差异、可借鉴设计和用户真正需要的缺口。优先使用可用的网页/GitHub 检索工具或命令行只读查询，记录具体仓库、链接、Issue/PR 编号、版本或提交与日期；不要编造来源，无法核实的标记为待核实。只读调研，不修改项目文件或 Git 状态，不派生其他 Agent。用 workflow_write_artifact 写入 research_a.md，中文整理：关键发现、竞品对比、用户价值、证据链接、待质疑点。最后简短汇报。",
            "inputs": [
              "request.json"
            ],
            "outputs": [
              "research_a.md"
            ]
          }
        ],
        [
          {
            "id": "research_b_1",
            "label": "初查：技术架构与实现",
            "kind": "agent-turn",
            "agent": "researcher_b",
            "prompt": "用 workflow_read_artifact 读取 request.json，按主题通过公开网络资料做只读调研（GitHub 只是来源之一）。你负责技术架构、数据模型、API/协议、扩展机制、性能与兼容实现：检索相关产品官网、文档、源码仓库、PR、提交记录和设计讨论，梳理可复用的实现方案、依赖与迁移成本。优先使用可用的网页/GitHub 检索工具或命令行只读查询，记录具体仓库、链接、Issue/PR 编号、版本或提交与日期；不要编造来源，无法核实的标记为待核实。只读调研，不修改项目文件或 Git 状态，不派生其他 Agent。用 workflow_write_artifact 写入 research_b.md，中文整理：关键实现、架构对比、接入成本、证据链接、待质疑点。最后简短汇报。",
            "inputs": [
              "request.json"
            ],
            "outputs": [
              "research_b.md"
            ]
          }
        ],
        [
          {
            "id": "research_c_1",
            "label": "初查：社区痛点与维护成本",
            "kind": "agent-turn",
            "agent": "researcher_c",
            "prompt": "用 workflow_read_artifact 读取 request.json，按主题通过公开网络资料做只读调研（GitHub 只是来源之一）。你负责社区反馈、失败案例、Issue 高频痛点、维护负担、兼容与升级风险：检索相关产品的 Issue、Discussion、PR 争议、Release note、社区评论与评测，找出已有方案的坑、长期维护成本和被忽略的边界条件。优先使用可用的网页/GitHub 检索工具或命令行只读查询，记录具体仓库、链接、Issue/PR 编号、版本或提交与日期；不要编造来源，无法核实的标记为待核实。只读调研，不修改项目文件或 Git 状态，不派生其他 Agent。用 workflow_write_artifact 写入 research_c.md，中文整理：社区痛点、风险清单、维护成本、证据链接、待质疑点。最后简短汇报。",
            "inputs": [
              "request.json"
            ],
            "outputs": [
              "research_c.md"
            ]
          }
        ]
      ]
    },
    {
      "id": "battle",
      "label": "多轮交锋与中继反馈",
      "kind": "loop",
      "maxIterations": 20,
      "until": {
        "file": "consensus.json",
        "key": "done",
        "equals": true
      },
      "body": [
        {
          "id": "relay_turn",
          "label": "中继汇总并向各调研员提问",
          "kind": "agent-turn",
          "agent": "relay",
          "prompt": "用 workflow_read_artifact 读取 request.json、research_a.md、research_b.md、research_c.md。你是中继 Agent：汇总三方观点，列出共识、冲突、证据强弱与遗漏，并分别给 A/B/C 写出具体质疑、反例要求和下一轮必须回答的问题。不要替调研员编造结论，发现无来源断言要要求补充链接。用 workflow_write_artifact 写入 relay.md，必须包含：本轮摘要、A/B/C 各自问题清单、需要交叉验证的分歧、下一轮收敛标准。再用 workflow_write_artifact 写入 consensus.json：{\"round\": 当前轮次数字, \"done\": 布尔值, \"reason\": \"是否还需要下一轮交锋的理由\"}。只有在三方已回应至少一轮交锋、关键分歧已收敛或已明确无法收敛时才把 done 设为 true；首次汇总通常为 false，除非主题非常窄。只读核查，不改项目文件或 Git 状态，不派生其他 Agent。最后简短汇报。",
          "inputs": [
            "request.json",
            "research_a.md",
            "research_b.md",
            "research_c.md"
          ],
          "outputs": [
            "relay.md",
            "consensus.json"
          ]
        },
        {
          "id": "battle_round",
          "label": "三方回应中继并互相质疑",
          "kind": "parallel",
          "branches": [
            [
              {
                "id": "research_a_2",
                "label": "交锋：产品与用户工作流",
                "kind": "agent-turn",
                "agent": "researcher_a",
                "prompt": "用 workflow_read_artifact 读取 request.json、relay.md、research_a.md、research_b.md、research_c.md。按中继 Agent 给 A 的问题逐条回应，并主动质疑 B/C 的功能判断：指出证据不足、场景不成立、优先级争议或遗漏的公开案例。需要时补充只读检索和可核实链接。用 workflow_write_artifact 覆盖 research_a.md，保留仍然有效的原发现，新增“本轮交锋回应”“对 B/C 的质疑”“修正后的结论与证据”。只读调研，不改项目文件或 Git 状态，不派生其他 Agent。最后简短汇报。",
                "inputs": [
                  "request.json",
                  "relay.md",
                  "research_a.md",
                  "research_b.md",
                  "research_c.md"
                ],
                "outputs": [
                  "research_a.md"
                ]
              }
            ],
            [
              {
                "id": "research_b_2",
                "label": "交锋：技术架构与实现",
                "kind": "agent-turn",
                "agent": "researcher_b",
                "prompt": "用 workflow_read_artifact 读取 request.json、relay.md、research_a.md、research_b.md、research_c.md。按中继 Agent 给 B 的问题逐条回应，并主动质疑 A/C 的技术可行性与成本判断：指出实现约束、接口/数据兼容问题、维护成本或被忽略的边界。需要时补充只读检索和可核实链接。用 workflow_write_artifact 覆盖 research_b.md，保留仍然有效的原发现，新增“本轮交锋回应”“对 A/C 的质疑”“修正后的方案与证据”。只读调研，不改项目文件或 Git 状态，不派生其他 Agent。最后简短汇报。",
                "inputs": [
                  "request.json",
                  "relay.md",
                  "research_a.md",
                  "research_b.md",
                  "research_c.md"
                ],
                "outputs": [
                  "research_b.md"
                ]
              }
            ],
            [
              {
                "id": "research_c_2",
                "label": "交锋：社区痛点与维护成本",
                "kind": "agent-turn",
                "agent": "researcher_c",
                "prompt": "用 workflow_read_artifact 读取 request.json、relay.md、research_a.md、research_b.md、research_c.md。按中继 Agent 给 C 的问题逐条回应，并主动质疑 A/B 对用户价值和实现成本的乐观判断：补充反例、失败案例、迁移与长期维护风险，必要时给出替代方案。需要时补充只读检索和可核实链接。用 workflow_write_artifact 覆盖 research_c.md，保留仍然有效的原发现，新增“本轮交锋回应”“对 A/B 的质疑”“修正后的风险与证据”。只读调研，不改项目文件或 Git 状态，不派生其他 Agent。最后简短汇报。",
                "inputs": [
                  "request.json",
                  "relay.md",
                  "research_a.md",
                  "research_b.md",
                  "research_c.md"
                ],
                "outputs": [
                  "research_c.md"
                ]
              }
            ]
          ]
        }
      ],
      "onLimit": []
    },
    {
      "id": "proposal_pair",
      "label": "最重要方案由两位不同 Agent 独立起草",
      "kind": "parallel",
      "branches": [
        [
          {
            "id": "proposal_a",
            "label": "方案草案 A（产品与用户价值）",
            "kind": "agent-turn",
            "agent": "researcher_a",
            "prompt": "用 workflow_read_artifact 读取 request.json、research_a.md、research_b.md、research_c.md、relay.md、consensus.json。这是本次调研最重要的产出：请由你独立起草一份完整的推荐落地方案到 proposal_a.md，不要只写自己负责的产品视角，需覆盖：目标用户与场景、功能范围与优先级、关键流程、与市面方案的差异、依赖与兼容、风险与验收标准、证据链接。明确标注仍存分歧或待核实项。与另一位 Agent 的草案并行独立完成，不要假设对方结论。只读调研，不改项目文件或 Git 状态，不派生其他 Agent。最后简短汇报。",
            "inputs": [
              "request.json",
              "research_a.md",
              "research_b.md",
              "research_c.md",
              "relay.md",
              "consensus.json"
            ],
            "outputs": [
              "proposal_a.md"
            ]
          }
        ],
        [
          {
            "id": "proposal_b",
            "label": "方案草案 B（技术与落地风险）",
            "kind": "agent-turn",
            "agent": "researcher_b",
            "prompt": "用 workflow_read_artifact 读取 request.json、research_a.md、research_b.md、research_c.md、relay.md、consensus.json。这是本次调研最重要的产出：请由你独立起草一份完整的推荐落地方案到 proposal_b.md，不要只写自己负责的技术视角，需覆盖：目标用户与场景、功能范围与优先级、关键流程、与市面方案的差异、依赖与兼容、风险与验收标准、证据链接。明确标注仍存分歧或待核实项。与另一位 Agent 的草案并行独立完成，不要假设对方结论。只读调研，不改项目文件或 Git 状态，不派生其他 Agent。最后简短汇报。",
            "inputs": [
              "request.json",
              "research_a.md",
              "research_b.md",
              "research_c.md",
              "relay.md",
              "consensus.json"
            ],
            "outputs": [
              "proposal_b.md"
            ]
          }
        ]
      ]
    },
    {
      "id": "final_report",
      "label": "输出调研报告与落地方案",
      "kind": "agent-turn",
      "agent": "relay",
      "prompt": "用 workflow_read_artifact 读取 request.json、research_a.md、research_b.md、research_c.md、relay.md、consensus.json、proposal_a.md、proposal_b.md。综合全部轮次与两份独立方案草案，写一份可直接决策的中文调研报告到 research-report.md。必须包含：1) 调研主题、范围与检索方法；2) 市面现有功能对比表（产品、功能、实现方式、证据链接、日期）；3) 多轮交锋与争议结论，区分已证实、存在分歧、待核实；4) 推荐方案：合并 proposal_a.md 与 proposal_b.md，明确一致点、分歧点与取舍理由，按优先级列出可落地设计、涉及模块/接口/数据、迁移与兼容策略、风险与验证方式；5) 备选方案与否决理由；6) 参考来源清单（仓库、Issue/PR、Release/提交链接）。不要把未核实内容写成结论，引用需对应原文或链接。用 workflow_write_artifact 写入 research-report.md，最后用中文简短汇报报告路径与核心建议。",
      "inputs": [
        "request.json",
        "research_a.md",
        "research_b.md",
        "research_c.md",
        "relay.md",
        "consensus.json",
        "proposal_a.md",
        "proposal_b.md"
      ],
      "outputs": [
        "research-report.md"
      ]
    }
  ]
}
""")
