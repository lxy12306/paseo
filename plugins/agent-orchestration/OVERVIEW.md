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

## Terminal

```sh
paseo swarm <agent> "Review the API and its tests"
paseo swarm <agent> board --follow
paseo swarm <agent> --post "Please rerun the contract tests" --to api
paseo run-workflow <agent> scripts/review.py --args '{"scope":"api"}'
paseo run-workflow <agent> --approve <displayed-sha256> --follow
```

The app and daemon require Paseo 0.17.6 or later. Use the CLI and SDK from this checkout for the terminal commands and live model switching. Swarm coordination requires a provider that accepts Paseo agent tools. Python workflows run as the daemon user in the project directory using Python 3.8 or later from the host. Set `PASEO_WORKFLOW_PYTHON` to select an interpreter. Worker prompts and results go through the selected providers. Run state and the board live in the plugin process. Paseo keeps child conversations and project files after a run.
