# Agent orchestration

Use `/swarm <task>` for a live team or `/run-workflow <task>` for a Python workflow. Both start from an existing Paseo agent conversation. The aliases `/paseo-swarm` and `/paseo-workflow` open the same modes. Open **Orchestration** from the Command Center to return to a run.

## Swarm

The main conversation coordinates the team. Give it new instructions while the workers run. It can add and retire named members, assign groups, choose a model for a worker, or change the model of a waiting worker in the same conversation. Member briefs, reports and reviews appear on the shared board. Address `@name`, `@group`, or `@all` to wake the recipients. The panel shows the roster, searchable posts and a graph that replays mentions in order.

Members inherit the coordinator's provider and model unless you choose another. In a Codex conversation, `/swarm Have scan use Pi to read the test fixtures and review use Codex to summarize the results` creates a mixed team. Ask for a specific model ID from the selected provider or a saved Paseo agent profile such as `pi-scan`. The roster shows the provider and model for each member. A waiting member can switch models within its provider and keep its conversation.

The coordinator gets an independent verifier for each group of up to four workers. Verifiers inspect the changes, run tests and send findings to their authors. Updated results trigger another review. The monitor can alert the team when work is idle before sign-off. The coordinator reports the outcome in the original conversation.

## Dynamic workflows

Describe the task to generate a script, or use `/run-workflow scripts/review.py` to load a project file. Review its source in the panel. You can approve once or remember approval for those exact bytes in the conversation or workspace. **Save a copy** writes a new project file. The executor uses the approved snapshot even if the file changes afterward.

Scripts support top-level Python `await`, conditions and loops. Call `phase(name)` and `log(*values)` to report progress. Use `parallel(items, fn)` for concurrent work and `pipeline(items, fn)` for ordered work. Results retain the input order. A parallel failure cancels outstanding siblings. A worker returns a JSON value validated against its supplied JSON Schema. Keeping an `agent` object preserves its conversation across calls.

```python
phase("Review")
reviewer = agent(role="Reviewer")
review = {"type": "object", "required": ["passed"],
          "properties": {"passed": {"type": "boolean"}}}
result = await reviewer("Run the checks and report whether they passed.", review)
while not result["passed"]:
    await agent("Inspect the failed checks, fix them and report the changes.",
                {"type": "string"}, role="Fixer")
    result = await reviewer("Repeat the checks on the fixes.", review)
log("Checks passed")
```

Workers inherit the parent provider, model, mode and workspace by default. Set `model` to a model ID the provider offers. Set `type_name` to `self`, `research`, or a Paseo agent profile ID or name. Both `workspace="branch"` and `workspace="share"` use Paseo-managed Git worktrees with separate working files and shared Git storage. A removed swarm member's isolated checkout must be clean and its commits landed first. Finished workflow workspaces remain available for inspecting and integrating changes.

## Structured workflows

Describe a task with `/run-workflow <task>` and ask the Agent for a draft. It proposes a structured workflow that opens in the canvas when the task fits the available nodes. Open **Orchestration** and select **New workflow** to assemble a draft yourself. Switch to **Python** to edit the same definition and apply the changes before approval. A structured Python file consists of a versioned JSON definition passed to `await workflow(r"""…""")`. The runtime displays free-form Python runs in the same panel, and the canvas accepts definitions written in this structured format.

Use **Open workflow** in Orchestration to browse Python files or reopen a recent workflow from the conversation. Use **Parent folder** to browse outside the workspace or enter a folder on the Paseo host and select **Browse folder**. Opening creates a new draft for review, and the workflow executes in the original workspace. To export a copy outside the workspace, enter a folder on the Paseo host under **Save a copy**. When you switch while editing, the previous draft retains your local changes in recent workflows.

During review, enter a request under **Changes for AI** and select **Ask AI to edit**. The Agent reads the saved draft, including any local changes submitted with the request, and proposes a revision for review. The Agent can also use `workflow_get_draft` and `workflow_propose` from the conversation. If a draft changes while you are editing locally, the panel keeps your changes and lets you choose which version to use.

The first node creates a shared directory for the run. Add **Create Agent** and **Run Agent** nodes to choose a Provider or Agent Profile, select a model and thinking level, and reuse the conversation across turns. Declare the relative input and output paths on each turn. Agents can use `workflow_read_artifact` and `workflow_write_artifact` to exchange metadata. Use the shared directory section of the panel to inspect and edit artifacts. Existing Python scripts receive the path in `WORKFLOW_SHARED_DIR`.

Connect ordered nodes and add parallel branches, conditions based on artifacts, bounded loops, and **Wait for input** nodes. Use a separate Agent to arbitrate conflicting reviews and route the result with a condition. Code edits run in the original workspace. Write-capable nodes targeting the same workspace wait for each other across runs. Providers with enforced workspace read-only access can review while a writer runs.

With **Automatically diagnose and retry with AI** enabled, a failed Agent step resumes on its original Agent. If the coordinator is busy, the worker checks its progress and continues without interrupting the conversation. Retries wait half a second at first. The delay doubles up to one minute. Recoverable Agent steps, temporary diagnosis failures and read-only AI reviews retry without an attempt limit. A diagnosis can retry only after its previous turn has been resolved. Authentication failures, unavailable models and unsupported regions require a configuration change. Each attempt may incur model charges. Select **Stop run** to cancel pending retries.

Completed steps, decisions and shared files are kept. Pending approvals still need a response. Ambiguous turn results, multiple failed workers, unsafe recovery plans and storage failures require review. Free-form Python has no safe step to resume. Its AI review can retry independently.

Select **Automatically optimize workflow after run** before starting, or turn on **Enable automatic optimization by default** in the canvas, to review a completed run with a read-only optimizer Agent. Before any shared-file cleanup runs, the optimizer records reusable lessons and extracts helper scripts into the workflow's optimization store, keeping unverified items marked as candidates so they cannot overwrite verified entries. Later runs with automatic optimization enabled receive those lessons and read-only script paths (`WORKFLOW_OPTIMIZATION_DIR` in free-form Python).

Add **End** once at the end of the main sequence. Files are kept by default. Enable **Delete shared files on success** (`cleanupSharedDirectory: true`) to permanently remove this run’s shared files, including review materials and outputs, after all branches succeed. The run record, responses, project files and Git worktrees stay available. Stopping or failing before completion keeps the files. If removal fails, retry it in **Shared directory**.

### Review a workflow step

Choose **Approval** on the canvas for a decision. Enter the question, shared files to review and a unique result path. Add text, number, single-choice or yes/no fields as needed. Each field has a label for the reviewer and a key for downstream steps. Fields are required by default. Use **Convert to approval** to change a text prompt. The editor updates a single matching condition or loop automatically and preserves its rejection route. If other steps rely on the answer format, update their references first.

During a run, select a pending step above the canvas or click its node. Each step opens a separate workspace tab with the review files and the form. Switch tabs to work on parallel decisions without losing drafts. If a declared file changes, refresh the materials and check the new version before confirming. Parallel reviewers can read the same files. Keep their results and review materials separate from files written by sibling branches. Reopen a read-only response from the canvas or **Completed steps**.

**Confirm** writes a result such as `{"approved":true,"values":{"audience":"Pilot","days":7}}`. **Reject** skips the required fields, records `{"approved":false,"values":{}}` and stops the workflow by default. Either decision can include a `comment`. To route a rejection to another step, choose **Continue to next node** and add a condition on the result file with key `approved` and value `true`.

**Wait for input** keeps the original answer format. Decision buttons appear when a single adjacent condition or enclosing loop compares the answer with a boolean, a boolean `approved` key or `yes`/`no` and no other step references that path. Choose **Write a custom answer** to enter a different value.

Structured runs save their state on the daemon. After a restart or plugin reload, an unanswered question remains available and completed nodes retain their results. An interrupted Agent turn resumes in the original conversation, using the workspace and existing artifacts to determine what remains. The panel shows nodes that are waiting for user input or the workspace.

## Terminal

```sh
paseo swarm <agent> "Review the API and its tests"
paseo swarm <agent> board --follow
paseo swarm <agent> --post "Please rerun the contract tests" --to api
paseo run-workflow <agent> scripts/review.py --args '{"scope":"api"}'
paseo run-workflow <agent> --approve <displayed-sha256> --follow
```

The app and daemon require Paseo 0.17.6 or later. Use the CLI and SDK from this checkout for the terminal commands and live model switching. Swarm coordination requires a provider that accepts Paseo agent tools. Python workflows run as the daemon user in the project directory using Python 3.8 or later from the host. Set `PASEO_WORKFLOW_PYTHON` to select an interpreter. Worker prompts and results go through the selected providers. Run state and the board live in the plugin process. Paseo keeps child conversations and project files after a run.
