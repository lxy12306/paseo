import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import type { PaseoAgent, PaseoApi, PaseoWorkspace } from "@getpaseo/client";
import { execCommand } from "@getpaseo/plugin/server";
import type { Run } from "../shared/contracts.js";

type Target = NonNullable<Run["target"]>;

async function checkout(cwd: string) {
  const git = (args: string[]) =>
    execCommand("git", args, { cwd, env: { ...process.env, LC_ALL: "C" } });
  let root: string;
  try {
    root = (await git(["rev-parse", "--show-toplevel"])).stdout.trim();
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr;
    if (stderr?.startsWith("fatal: not a git repository")) return null;
    throw error;
  }
  const branch = (await git(["branch", "--show-current"])).stdout.trim();
  const revision = branch || (await git(["rev-parse", "HEAD"])).stdout.trim();
  return { root: await realpath(root), branch: branch || null, revision };
}

async function directory(path: string) {
  if (!isAbsolute(path)) throw new Error("The workflow target requires an absolute path.");
  const resolved = await realpath(path);
  const info = await stat(resolved, { bigint: true });
  if (!info.isDirectory()) throw new Error("The workflow target is no longer a directory.");
  return { path: resolved, identity: `${info.dev}:${info.ino}` };
}

async function launchWorkspace(paseo: PaseoApi, workspaceId: string): Promise<PaseoWorkspace> {
  const snapshot = await paseo.workspaces.ref(workspaceId).refresh();
  if (snapshot?.id !== workspaceId || snapshot.archivingAt || !snapshot.workspaceDirectory)
    throw new Error("The launch workspace is unavailable.");
  return snapshot;
}

async function readTarget(paseo: PaseoApi, parent: Pick<PaseoAgent, "workspaceId" | "cwd">) {
  const workspaceId = parent.workspaceId ?? null;
  const workspace = workspaceId ? await launchWorkspace(paseo, workspaceId) : undefined;
  const current = await directory(parent.cwd);
  const target = workspace?.workspaceDirectory
    ? await directory(workspace.workspaceDirectory)
    : current;
  const subdirectory = relative(target.path, current.path);
  if (subdirectory === ".." || subdirectory.startsWith(".." + sep) || isAbsolute(subdirectory))
    throw new Error("The owner is outside its launch workspace.");
  const git = await checkout(target.path);
  if (workspace?.workspaceKind === "worktree") {
    const ownerRoot =
      current.path === target.path ? git?.root : (await checkout(current.path))?.root;
    if (git?.root !== target.path || ownerRoot !== target.path)
      throw new Error("The workspace no longer points at the launch worktree root.");
  }
  const value: Target = {
    directory: target.path,
    identity: target.identity,
    workspaceId,
    branch: git?.branch ?? null,
    revision: git?.revision ?? null,
  };
  return { target: value, workspace };
}

export async function resolveWorkflowTarget(
  paseo: PaseoApi,
  parent: Pick<PaseoAgent, "workspaceId" | "cwd">,
  expected?: Target,
) {
  try {
    const binding = await readTarget(paseo, parent);
    const { target } = binding;
    if (
      expected &&
      (expected.directory !== target.directory ||
        expected.identity !== target.identity ||
        expected.workspaceId !== target.workspaceId ||
        expected.revision !== target.revision ||
        expected.branch !== target.branch)
    ) {
      throw new Error("The recorded directory, workspace, or branch no longer matches.");
    }
    return binding;
  } catch (error) {
    throw new Error(
      expected
        ? `The workflow target changed or is unavailable: ${expected.directory}. ${String(error)}`
        : `Could not verify the workflow target: ${String(error)}`,
      { cause: error },
    );
  }
}

export async function assertWorkflowWorker(
  agent: { workspaceId?: string | null; cwd: string | null },
  target: Target,
) {
  if (
    !agent.cwd ||
    (agent.workspaceId ?? null) !== target.workspaceId ||
    (await directory(agent.cwd)).path !== target.directory
  ) {
    throw new Error("The Agent is no longer in its original workspace.");
  }
}
