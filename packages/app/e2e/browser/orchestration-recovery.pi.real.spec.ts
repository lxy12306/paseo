import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { submitMessage } from "../support/helpers/composer";
import { buildAgentRoute } from "../support/helpers/mock-agent";
import { approveClientPluginsInUi } from "../support/helpers/plugin-execution-approval";
import { seedWorkspace } from "../support/helpers/seed-client";
import { ledgerWorkflow } from "../../../server/src/server/daemon-e2e/orchestration-ledger-fixture";
import { inspect, readArtifact } from "../../../../plugins/agent-orchestration/shared/contracts";

async function copyPluginWithTransientArtifactLoss(destination: string) {
  const source = path.resolve(__dirname, "../../../../plugins/agent-orchestration");
  await cp(source, destination, { recursive: true });
  const runtime = path.join(destination, "server/structured-workflow.ts");
  const original = await readFile(runtime, "utf8");
  const check = "const missing = await this.missingOutputs(node);";
  if (!original.includes(check)) throw new Error("Could not install the artifact-loss fixture.");

  // Move the first verification output away before it is checked, regardless of how it was written.
  const injected = original.replace(
    check,
    `const run = this.ctx.run;
      if (node.id === "verify" && !run.recovery) {
        const directory = run.sharedDirectory!;
        await rename(join(directory, "tests.json"), join(directory, "tests-before-retry.json"))
          .catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
          });
      }
      ${check}`,
  );
  await writeFile(
    runtime,
    'import { rename } from "node:fs/promises";\nimport { join } from "node:path";\n' + injected,
  );
}

test.use({ e2eInjectPaseoTools: true });

test("one click diagnoses and retries a failed Pi worker in a four-worker workflow", async ({
  page,
}, testInfo) => {
  test.setTimeout(300_000);
  const unexpectedTextNodes: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error" && message.text().includes("Unexpected text node"))
      unexpectedTextNodes.push(message.text());
  });
  const { client, workspaceId, repoPath, cleanup } = await seedWorkspace({
    repoPrefix: "pi-workflow-recovery-",
  });
  const plugin = "agent-orchestration";
  const directory = await mkdtemp(
    path.resolve(__dirname, "../../../../plugins/.orchestration-recovery-"),
  );
  let coordinatorId: string | undefined;
  try {
    await client.patchDaemonConfig({ pluginsEnabled: true });
    await copyPluginWithTransientArtifactLoss(directory);
    expect(await client.installDirectoryPlugin(directory)).toMatchObject({
      id: plugin,
      status: "running",
    });
    const coordinator = await client.createAgent({
      provider: "pi",
      cwd: repoPath,
      workspaceId,
      thinkingOptionId: "off",
    });
    coordinatorId = coordinator.id;
    const run = async () =>
      inspect.output.parse(
        await client.invokePluginRpc(plugin, inspect.name, { agentId: coordinator.id }),
      ).run;

    await writeFile(path.join(repoPath, "ledger.py"), ledgerWorkflow());
    await page.setViewportSize({ width: 1280, height: 900 });
    await gotoAppShell(page);
    await approveClientPluginsInUi(page, [plugin]);
    await page.goto(buildAgentRoute(workspaceId, coordinator.id));
    await submitMessage(page, "/run-workflow ledger.py");
    const approve = page.getByRole("button", { name: "Approve and run", exact: true });
    await expect(approve).toBeVisible();
    await approve.click();

    const step = page.getByTestId("workflow-step-review-loop:1/verify");
    await expect(step.getByText("Failed", { exact: true })).toBeVisible({ timeout: 160_000 });
    await expect(step.getByRole("alert")).toContainText("tests.json");
    const completed = page.getByRole("button", { name: /^Completed steps/ });
    await expect(completed).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByTestId("workflow-step-draft")).toHaveCount(0);
    await step.scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath("failed-pi-worker.png") });
    await expect(step.getByRole("button", { name: "Step details" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    const retry = step.getByRole("button", { name: "Diagnose and retry with AI", exact: true });
    await expect(retry).toBeEnabled();
    const failed = (await run())!;
    expect(failed.status).toBe("failed");
    expect(failed.members.map(({ provider }) => provider)).toEqual(["pi", "pi", "pi", "pi"]);
    const originalStep = failed.execution!.find(({ key }) => key === "review-loop:1/verify")!;
    expect(originalStep).toMatchObject({ attempt: 1, status: "failed" });
    expect(failed.members.find(({ agentId }) => agentId === originalStep.agentId)).toMatchObject({
      status: "failed",
      error: expect.stringContaining("tests.json"),
    });
    const completedBeforeFailure = failed.execution!.filter(({ status }) => status === "done");

    await retry.click();
    await expect
      .poll(
        async () => {
          const recovery = (await run())?.recovery;
          if (recovery?.status === "failed")
            throw new Error(recovery.error ?? "Pi recovery failed.");
          return recovery?.status;
        },
        { timeout: 180_000 },
      )
      .toBe("done");
    await expect(page.getByText(/Retried successfully · Cross-check/)).toBeVisible();
    await expect(step).toHaveCount(0);
    await completed.click();
    await expect(step.getByText("Completed", { exact: true })).toBeVisible();
    await expect(step.getByText("Attempt 2", { exact: true })).toBeVisible();

    const finished = (await run())!;
    expect(finished).toMatchObject({
      id: failed.id,
      status: "done",
      digest: failed.digest,
      sharedDirectory: failed.sharedDirectory,
      recovery: {
        status: "done",
        node: originalStep.key,
        cause: expect.stringContaining("tests.json"),
        previousError: expect.stringContaining("tests.json"),
      },
    });
    expect(finished.members.map(({ agentId }) => agentId)).toEqual(
      failed.members.map(({ agentId }) => agentId),
    );
    for (const entry of completedBeforeFailure) {
      expect(finished.execution!.find(({ key }) => key === entry.key)).toEqual(entry);
    }
    expect(finished.execution!.find(({ key }) => key === originalStep.key)).toMatchObject({
      status: "done",
      agentId: originalStep.agentId,
      attempt: 2,
    });
    expect(finished.execution!.find(({ key }) => key === "review-loop")).toMatchObject({
      status: "done",
      iteration: 2,
      decision: true,
    });
    const artifact = readArtifact.output.parse(
      await client.invokePluginRpc(plugin, readArtifact.name, {
        agentId: coordinator.id,
        runId: finished.id,
        path: "verdict.json",
      }),
    );
    expect(JSON.parse(artifact.contents)).toMatchObject({
      observed: 15,
      expected: 15,
      approved: true,
    });

    const diagnosis = page.getByRole("button", { name: "AI diagnosis", exact: true });
    await expect(diagnosis).toHaveAttribute("aria-expanded", "false");
    await diagnosis.click();
    await expect(page.getByText(finished.recovery!.cause!, { exact: true })).toBeVisible();
    await diagnosis.click();
    await page.getByRole("button", { name: "Original step error" }).click();
    await page.screenshot({ path: testInfo.outputPath("recovered-pi-workflow.png") });

    const workspaceUrl = page.url();
    const shared = page.getByTestId("workflow-shared-directory");
    await shared.getByRole("button", { name: "verdict.json", exact: true }).click();
    const pane = page.getByTestId("workflow-artifact-pane").filter({ visible: true });
    await expect(pane.getByText(/"approved"\s*:\s*true/)).toBeVisible();
    const artifactTab = page
      .getByTestId(/^workspace-tab-plugin_key_workspace_.*_workflow-artifact_/)
      .filter({ hasText: "verdict.json" });
    await expect(artifactTab).toHaveAttribute("aria-selected", "true");
    await expect(page).toHaveURL(workspaceUrl);
    await page.screenshot({ path: testInfo.outputPath("pi-workflow-artifact-tab.png") });
    await pane.getByRole("button", { name: "Close artifact", exact: true }).click();
    await expect(shared).toBeVisible();
    expect(unexpectedTextNodes).toEqual([]);
  } finally {
    if (coordinatorId) console.log("Recovery fixture coordinator:", coordinatorId);
    await client.removePlugin(plugin).catch(() => undefined);
    await cleanup();
    await rm(directory, { recursive: true, force: true });
  }
});
