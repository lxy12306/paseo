import {
  workflowSource,
  type WorkflowNode,
} from "../../../../../plugins/agent-orchestration/shared/workflow-definition.js";

export function ledgerWorkflow() {
  const worker = (id: string, label: string): WorkflowNode => ({
    kind: "create-agent",
    id,
    label,
    provider: "pi",
    access: "read-only",
  });
  const turn = (
    id: string,
    label: string,
    agent: string,
    inputs: string[],
    output: string,
    prompt: string,
  ): WorkflowNode => ({
    kind: "agent-turn",
    id,
    label,
    agent,
    inputs,
    outputs: [output],
    prompt: [
      prompt,
      "In Pi codemode, use tools.mcp__paseo__workflow_read_artifact, tools.mcp__paseo__workflow_write_artifact, and tools.mcp__paseo__workflow_finish.",
      "Use the supplied artifact paths. If you need a tool schema, query the codemode tool list. Do not search the host filesystem for workflow tools.",
    ].join("\n"),
  });

  return workflowSource({
    version: 1,
    nodes: [
      worker("proxy", "Proxy and adjudicator"),
      worker("preparer", "Ledger preparer"),
      worker("reviewer", "Ledger reviewer"),
      worker("tester", "Independent tester"),
      turn(
        "brief",
        "Publish ledger brief",
        "proxy",
        [],
        "ledger.json",
        'Publish ledger.json containing exactly this fixture: {"case":"PI-LEDGER-327","amounts":[12,-5,8]}. Use workflow_write_artifact.',
      ),
      {
        kind: "parallel",
        id: "preflight",
        label: "Independent review preparation",
        branches: [
          [
            turn(
              "policy",
              "Define the review rule",
              "reviewer",
              ["ledger.json"],
              "policy.json",
              'Read ledger.json. Publish policy.json with {"case": <case from ledger>, "expected_count": <number of amounts>, "rule":"include-all"}.',
            ),
          ],
          [
            turn(
              "expectations",
              "Calculate the independent expectation",
              "tester",
              ["ledger.json"],
              "expected.json",
              'Read ledger.json. Independently sum every amount including negatives. Publish expected.json as {"case": <case from ledger>, "total": <independent sum>}.',
            ),
          ],
        ],
      },
      turn(
        "draft",
        "Publish the deliberately incomplete first draft",
        "preparer",
        ["ledger.json", "policy.json", "expected.json"],
        "candidate.json",
        "Read all three inputs. This is a fault-injection demo. In this first draft only, omit the last ledger amount. Publish candidate.json with keys case, amounts (the included amounts) and total (sum of included amounts). Do not fix the deliberate omission yet.",
      ),
      {
        kind: "loop",
        id: "review-loop",
        label: "Review, test and repair",
        maxIterations: 2,
        until: { file: "verdict.json", key: "approved", equals: true },
        body: [
          turn(
            "review",
            "Review the current candidate",
            "reviewer",
            ["ledger.json", "policy.json", "candidate.json"],
            "review.json",
            "Read all inputs anew. Check whether the candidate has every amount in order and the exact total. Publish review.json with case, observed (the candidate total), expected (the complete ledger sum), and approved (JSON boolean).",
          ),
          turn(
            "verify",
            "Cross-check the reviewer with independent cases",
            "tester",
            ["candidate.json", "expected.json", "review.json"],
            "tests.json",
            "Read all inputs anew, including the reviewer result. Publish tests.json using workflow_write_artifact with case, observed (the candidate total), expected (independent total), reviewApproved (the reviewer boolean read from review.json), and passed (true only if the observed total is correct and the reviewer approved).",
          ),
          turn(
            "arbitrate",
            "Decide from both agents’ reports",
            "proxy",
            ["review.json", "tests.json"],
            "verdict.json",
            "Read both input files and arbitrate. Publish verdict.json with case, observed, expected and approved. approved must be a JSON boolean and true only when review.json approved and tests.json passed are both true.",
          ),
          {
            kind: "condition",
            id: "needs-repair",
            label: "Route rejected work to the preparer",
            condition: { file: "verdict.json", key: "approved", equals: false },
            whenTrue: [
              turn(
                "diagnose",
                "Record the reviewer and tester feedback",
                "preparer",
                ["review.json", "tests.json", "ledger.json"],
                "repair.json",
                "Read both feedback files. Publish repair.json with case, reviewObserved (review.json observed), testObserved (tests.json observed), fixedTotal (the sum of all ledger.json amounts). Preserve these first-pass facts for follow-up.",
              ),
              turn(
                "repair",
                "Repair the candidate from both reports",
                "preparer",
                ["ledger.json", "review.json", "tests.json", "repair.json"],
                "candidate.json",
                "Read all inputs. Based on the feedback, replace candidate.json with case, amounts (all amounts from ledger.json in order), and total (sum of those amounts).",
              ),
            ],
            otherwise: [],
          },
        ],
        onLimit: [
          turn(
            "limit",
            "Report unresolved discrepancies",
            "proxy",
            ["verdict.json"],
            "unresolved.json",
            "Publish unresolved.json with the last verdict and state that the review limit was reached.",
          ),
        ],
      },
    ],
  });
}
