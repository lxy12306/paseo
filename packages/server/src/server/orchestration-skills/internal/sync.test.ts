import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { removeSkill, syncSkills } from "./sync";

interface Sandbox {
  root: string;
  sourceDir: string;
  agentsDir: string;
  claudeDir: string;
  codexDir: string;
  antigravityDir: string;
  installDirs: string[];
}

async function makeSandbox(): Promise<Sandbox> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-skill-sync-"));
  const sourceDir = path.join(root, "bundle");
  const agentsDir = path.join(root, "home", ".agents", "skills");
  const claudeDir = path.join(root, "home", ".claude", "skills");
  const codexDir = path.join(root, "home", ".codex", "skills");
  const antigravityDir = path.join(root, "home", ".gemini", "config", "skills");
  const installDirs = [agentsDir, claudeDir, antigravityDir];
  await fs.mkdir(sourceDir, { recursive: true });
  return { root, sourceDir, agentsDir, claudeDir, codexDir, antigravityDir, installDirs };
}

async function writeBundleSkill(
  sourceDir: string,
  name: string,
  files: Record<string, string>,
): Promise<void> {
  const skillDir = path.join(sourceDir, name);
  await fs.mkdir(skillDir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(skillDir, rel);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content);
  }
}

async function readSkillTargets({ root, installDirs }: Sandbox) {
  return Promise.all(
    installDirs.map(async (dir) => {
      const files = (await fs.readdir(dir, { recursive: true, withFileTypes: true })).filter((f) =>
        f.isFile(),
      );
      return Promise.all(
        files
          .map((f) => path.join(f.parentPath, f.name))
          .sort()
          .map(async (file) => ({
            target: path.relative(root, file),
            sha256: createHash("sha256")
              .update(await fs.readFile(file))
              .digest("hex"),
            modified: (await fs.stat(file)).mtimeMs,
          })),
      );
    }),
  );
}

async function recordSkillSync(sandbox: Sandbox, phase: string, evidence: object) {
  const json = JSON.stringify(evidence);
  const directory =
    process.env.PASEO_WORKFLOW_EXECUTION_ID && process.env.TMPDIR
      ? await fs.mkdtemp(path.join(os.tmpdir(), "r25-sync-receipt-"))
      : sandbox.root;
  const file = path.join(directory, phase + ".json");
  const output = await fs.open(file, "wx");
  try {
    await output.writeFile(json);
  } finally {
    await output.close();
  }
  const saved = JSON.parse(await fs.readFile(file, "utf8"));
  expect(saved).toEqual(evidence);
  console.info("R25.1-S2", phase, file, json);
}

function syntheticSkillSnapshot(sandbox: Sandbox, skill: string) {
  return sandbox.installDirs.map((dir) =>
    ["SKILL.md", ".paseo-managed-files.json"].map((name) => ({
      target: path.join(path.relative(sandbox.root, dir), skill, name),
      sha256: createHash("sha256").update(name).digest("hex"),
      modified: 1,
    })),
  );
}

function checkSkillSnapshot(
  snapshot: Awaited<ReturnType<typeof readSkillTargets>>,
  directories: string[],
) {
  expect(snapshot).toHaveLength(directories.length);
  for (const files of snapshot) {
    for (const name of ["SKILL.md", ".paseo-managed-files.json"]) {
      expect(files.some((file) => file.target.endsWith(path.join("paseo-workflow", name)))).toBe(
        true,
      );
    }
  }
}

describe("syncSkills", () => {
  let sandbox: Sandbox;

  beforeEach(async () => {
    sandbox = await makeSandbox();
  });

  afterEach(async () => {
    await fs.rm(sandbox.root, { recursive: true, force: true });
  });

  it("R25.1-S1 选装工作流技能并重复同步保留其他选择", async () => {
    const { sourceDir, installDirs, codexDir } = sandbox;
    const file = "paseo-workflow/SKILL.md";
    const source = path.resolve(import.meta.dirname, "../../../../../../skills/paseo-workflow");
    await fs.cp(source, path.join(sourceDir, "paseo-workflow"), { recursive: true });
    await writeBundleSkill(sourceDir, "paseo", { "SKILL.md": "chosen" });
    const prior = ["paseo"];
    const options = { sourceDir, installDirs, codexDir };
    await syncSkills({ ...options, skillNames: prior });
    for (const dir of installDirs) {
      await expect(fs.stat(path.join(dir, file))).rejects.toMatchObject({ code: "ENOENT" });
      await writeBundleSkill(dir, "personal", { "SKILL.md": "untouched" });
    }
    const selected = [...prior, "paseo-workflow"];
    async function syncSelected() {
      const writes = vi.spyOn(fs, "writeFile");
      try {
        const result = await syncSkills({ ...options, skillNames: selected });
        const targets = writes.mock.calls.map(([target]) => String(target)).sort();
        return { ...result, targets };
      } finally {
        writes.mockRestore();
      }
    }
    const skill = "paseo-workflow";
    const manifest = ".paseo-managed-files.json";
    const installed = await syncSelected();
    console.info(
      "R25.1-S1 writes",
      JSON.stringify(installed.targets.map((target) => path.relative(sandbox.root, target))),
    );
    expect(installed.processedSkills).toBe(2);
    expect(installed.changedFiles).toBe(installDirs.length);
    expect(installed.targets).toEqual(
      installDirs.flatMap((dir) => [path.join(dir, file), path.join(dir, skill, manifest)]).sort(),
    );
    const contents = await fs.readFile(path.join(sourceDir, file), "utf8");
    const hash = (value: string) => createHash("sha256").update(value).digest("hex");
    const managed = { version: 1, files: { "SKILL.md": hash(contents) } };
    const first = await readSkillTargets(sandbox);
    const again = await syncSelected();
    expect(again.changedFiles).toBe(0);
    expect(again.targets).toEqual([]);
    expect(await readSkillTargets(sandbox)).toEqual(first);
    for (const dir of installDirs) {
      expect(JSON.parse(await fs.readFile(path.join(dir, skill, manifest), "utf8"))).toEqual(
        managed,
      );
      expect(await fs.readFile(path.join(dir, file), "utf8")).toBe(contents);
      expect(await fs.readFile(path.join(dir, "personal/SKILL.md"), "utf8")).toBe("untouched");
      expect(await fs.readFile(path.join(dir, "paseo/SKILL.md"), "utf8")).toBe("chosen");
    }
    expect(prior).toEqual(["paseo"]);
    await expect(fs.stat(path.join(codexDir, file))).rejects.toMatchObject({ code: "ENOENT" });

    const active = path.join(sandbox.agentsDir, skill);
    const activeManifest = path.join(active, manifest);
    await fs.rm(activeManifest);
    const repaired = await syncSelected();
    expect(repaired.changedFiles).toBe(0);
    expect(repaired.targets).toEqual([activeManifest]);
    expect(JSON.parse(await fs.readFile(activeManifest, "utf8"))).toEqual(managed);

    // Both copies have one stale managed file, one user edit and one untracked file.
    const stale = { "obsolete.md": hash("old"), "edited.md": hash("original") };
    async function seedOldCopy(dir: string, files: Record<string, string>) {
      await writeBundleSkill(dir, skill, {
        "obsolete.md": "old",
        "edited.md": "user edit",
        "personal.md": "unmanaged",
        [manifest]: JSON.stringify({ version: 1, files: { ...files, ...stale } }),
      });
    }
    async function checkPreserved(dir: string) {
      await expect(fs.stat(path.join(dir, "obsolete.md"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(await fs.readFile(path.join(dir, "edited.md"), "utf8")).toBe("user edit");
      expect(await fs.readFile(path.join(dir, "personal.md"), "utf8")).toBe("unmanaged");
    }
    await seedOldCopy(sandbox.agentsDir, managed.files);
    const pruned = await syncSelected();
    expect(pruned.changedFiles).toBe(1);
    expect(pruned.targets).toEqual([activeManifest]);
    expect(JSON.parse(await fs.readFile(activeManifest, "utf8"))).toEqual(managed);
    await checkPreserved(active);

    await seedOldCopy(codexDir, {});
    const legacy = path.join(codexDir, skill);
    const retired = await syncSelected();
    expect(retired.changedFiles).toBe(1);
    expect(retired.targets).toEqual([]);
    await expect(fs.stat(path.join(legacy, manifest))).rejects.toMatchObject({ code: "ENOENT" });
    await checkPreserved(legacy);
    const stable = await syncSelected();
    expect(stable.changedFiles).toBe(0);
    expect(stable.targets).toEqual([]);
    await checkPreserved(active);
    await checkPreserved(legacy);
  });

  it("R25 second sync preserves selected workflow skills without writes", async () => {
    const { sourceDir, installDirs, codexDir } = sandbox;
    const skill = "paseo-workflow";
    const options = { sourceDir, installDirs, codexDir };
    const source = path.resolve(import.meta.dirname, "../../../../../../skills/paseo-workflow");
    await fs.cp(source, path.join(sourceDir, skill), { recursive: true });
    await writeBundleSkill(sourceDir, "paseo", { "SKILL.md": "chosen" });
    const prior = ["paseo"];
    await syncSkills({ ...options, skillNames: prior });
    for (const dir of installDirs) await writeBundleSkill(dir, "personal", { "SKILL.md": "keep" });
    const selected = [...prior, skill];
    const original = await readSkillTargets(sandbox);
    const synthetic = syntheticSkillSnapshot(sandbox, skill);
    checkSkillSnapshot(synthetic, installDirs);
    const incomplete = synthetic.map((files) => files.slice(1));
    expect(() => checkSkillSnapshot(incomplete, installDirs)).toThrow();
    await recordSkillSync(sandbox, "capture-check", { synthetic, missingRejected: true });
    const writes = vi.spyOn(fs, "writeFile");
    try {
      const installed = await syncSkills({ ...options, skillNames: selected });
      const first = await readSkillTargets(sandbox);
      const targets: string[] = [];
      for (const [target] of writes.mock.calls)
        targets.push(path.relative(sandbox.root, String(target)));
      await recordSkillSync(sandbox, "first", { original, first, targets, installed });
      checkSkillSnapshot(first, installDirs);
      expect(installed.processedSkills).toBe(2);
      const content = await fs.readFile(path.join(source, "SKILL.md"), "utf8");
      for (const [i, dir] of installDirs.entries()) {
        expect(first[i]).toEqual(expect.arrayContaining(original[i]));
        expect(await fs.readFile(path.join(dir, skill, "SKILL.md"), "utf8")).toBe(content);
        const manifest = JSON.parse(
          await fs.readFile(path.join(dir, skill, ".paseo-managed-files.json"), "utf8"),
        );
        expect(manifest.files["SKILL.md"]).toBe(createHash("sha256").update(content).digest("hex"));
      }
      writes.mockClear();
      const again = await syncSkills({ ...options, skillNames: selected });
      const second = await readSkillTargets(sandbox);
      await recordSkillSync(sandbox, "second", {
        second,
        writes: writes.mock.calls.length,
        targets: writes.mock.calls.map(([target]) => path.relative(sandbox.root, String(target))),
        again,
      });
      checkSkillSnapshot(second, installDirs);
      expect(again.changedFiles).toBe(0);
      expect(writes).not.toHaveBeenCalled();
      expect(second).toEqual(first);
      expect(prior).toEqual(["paseo"]);
      await expect(fs.stat(path.join(codexDir, skill))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      writes.mockRestore();
    }
  });

  it("overwrites on-disk skill content when the bundle differs", async () => {
    await writeBundleSkill(sandbox.sourceDir, "paseo", {
      "SKILL.md": "new paseo content",
    });
    const onDiskSkill = path.join(sandbox.agentsDir, "paseo");
    await fs.mkdir(onDiskSkill, { recursive: true });
    await fs.writeFile(path.join(onDiskSkill, "SKILL.md"), "old paseo content");

    const result = await syncSkills({
      sourceDir: sandbox.sourceDir,
      installDirs: sandbox.installDirs,
      codexDir: sandbox.codexDir,
      skillNames: ["paseo"],
    });

    expect(result.processedSkills).toBe(1);
    expect(result.changedFiles).toBeGreaterThan(0);
    const agentsContent = await fs.readFile(
      path.join(sandbox.agentsDir, "paseo", "SKILL.md"),
      "utf-8",
    );
    expect(agentsContent).toBe("new paseo content");
    const claudeContent = await fs.readFile(
      path.join(sandbox.claudeDir, "paseo", "SKILL.md"),
      "utf-8",
    );
    expect(claudeContent).toBe("new paseo content");
    const antigravityContent = await fs.readFile(
      path.join(sandbox.antigravityDir, "paseo", "SKILL.md"),
      "utf-8",
    );
    expect(antigravityContent).toBe("new paseo content");
    await expect(fs.stat(path.join(sandbox.codexDir, "paseo", "SKILL.md"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("installs new bundled skills, including references/, when not present on disk", async () => {
    await writeBundleSkill(sandbox.sourceDir, "paseo-committee", {
      "SKILL.md": "committee content",
      "references/roles.md": "roles content",
    });

    await syncSkills({
      sourceDir: sandbox.sourceDir,
      installDirs: sandbox.installDirs,
      codexDir: sandbox.codexDir,
      skillNames: ["paseo-committee"],
    });

    expect(
      await fs.readFile(path.join(sandbox.agentsDir, "paseo-committee", "SKILL.md"), "utf-8"),
    ).toBe("committee content");
    expect(
      await fs.readFile(
        path.join(sandbox.agentsDir, "paseo-committee", "references", "roles.md"),
        "utf-8",
      ),
    ).toBe("roles content");
    await expect(fs.stat(path.join(sandbox.codexDir, "paseo-committee"))).rejects.toMatchObject({
      code: "ENOENT",
    });

    const claudeSkillDir = path.join(sandbox.claudeDir, "paseo-committee");
    expect((await fs.lstat(claudeSkillDir)).isDirectory()).toBe(true);
    expect(await fs.readFile(path.join(claudeSkillDir, "SKILL.md"), "utf-8")).toBe(
      "committee content",
    );
    expect(await fs.readFile(path.join(claudeSkillDir, "references", "roles.md"), "utf-8")).toBe(
      "roles content",
    );

    const antigravitySkillDir = path.join(sandbox.antigravityDir, "paseo-committee");
    expect((await fs.lstat(antigravitySkillDir)).isDirectory()).toBe(true);
    expect(await fs.readFile(path.join(antigravitySkillDir, "SKILL.md"), "utf-8")).toBe(
      "committee content",
    );
    expect(
      await fs.readFile(path.join(antigravitySkillDir, "references", "roles.md"), "utf-8"),
    ).toBe("roles content");
  });

  it("leaves on-disk skills not in the bundle untouched", async () => {
    await writeBundleSkill(sandbox.sourceDir, "paseo", { "SKILL.md": "new" });
    const customSkill = path.join(sandbox.agentsDir, "user-custom-skill");
    await fs.mkdir(customSkill, { recursive: true });
    await fs.writeFile(path.join(customSkill, "SKILL.md"), "user content");
    const antigravityCustomSkill = path.join(sandbox.antigravityDir, "user-antigravity-skill");
    await fs.mkdir(antigravityCustomSkill, { recursive: true });
    await fs.writeFile(path.join(antigravityCustomSkill, "SKILL.md"), "antigravity user content");

    await syncSkills({
      sourceDir: sandbox.sourceDir,
      installDirs: sandbox.installDirs,
      codexDir: sandbox.codexDir,
      skillNames: ["paseo"],
    });

    expect(await fs.readFile(path.join(customSkill, "SKILL.md"), "utf-8")).toBe("user content");
    expect(await fs.readFile(path.join(antigravityCustomSkill, "SKILL.md"), "utf-8")).toBe(
      "antigravity user content",
    );
  });

  it("removes stale files previously written to managed skill dirs", async () => {
    await writeBundleSkill(sandbox.sourceDir, "paseo", {
      "SKILL.md": "old",
      "references/stale.md": "stale",
    });
    const onDiskSkill = path.join(sandbox.agentsDir, "paseo");

    await syncSkills({
      sourceDir: sandbox.sourceDir,
      installDirs: sandbox.installDirs,
      codexDir: sandbox.codexDir,
      skillNames: ["paseo"],
    });

    await fs.rm(path.join(sandbox.sourceDir, "paseo"), { recursive: true, force: true });
    await writeBundleSkill(sandbox.sourceDir, "paseo", { "SKILL.md": "new" });

    await syncSkills({
      sourceDir: sandbox.sourceDir,
      installDirs: sandbox.installDirs,
      codexDir: sandbox.codexDir,
      skillNames: ["paseo"],
    });

    expect(await fs.readFile(path.join(onDiskSkill, "SKILL.md"), "utf-8")).toBe("new");
    await expect(fs.access(path.join(onDiskSkill, "references", "stale.md"))).rejects.toThrow();
    await expect(fs.access(path.join(onDiskSkill, "references"))).rejects.toThrow();
    const antigravitySkill = path.join(sandbox.antigravityDir, "paseo");
    expect(await fs.readFile(path.join(antigravitySkill, "SKILL.md"), "utf-8")).toBe("new");
    await expect(
      fs.access(path.join(antigravitySkill, "references", "stale.md")),
    ).rejects.toThrow();
    await expect(fs.access(path.join(antigravitySkill, "references"))).rejects.toThrow();
  });

  it("preserves user-added files in managed skill dirs", async () => {
    await writeBundleSkill(sandbox.sourceDir, "paseo", { "SKILL.md": "new" });
    const onDiskSkill = path.join(sandbox.agentsDir, "paseo");
    await fs.mkdir(path.join(onDiskSkill, "references"), { recursive: true });
    await fs.writeFile(path.join(onDiskSkill, "SKILL.md"), "old");
    await fs.writeFile(path.join(onDiskSkill, "my-context.md"), "user context");
    await fs.writeFile(path.join(onDiskSkill, "references", "notes.md"), "user notes");
    const antigravitySkill = path.join(sandbox.antigravityDir, "paseo");
    await fs.mkdir(path.join(antigravitySkill, "references"), { recursive: true });
    await fs.writeFile(path.join(antigravitySkill, "SKILL.md"), "old");
    await fs.writeFile(path.join(antigravitySkill, "my-context.md"), "antigravity user context");

    await syncSkills({
      sourceDir: sandbox.sourceDir,
      installDirs: sandbox.installDirs,
      codexDir: sandbox.codexDir,
      skillNames: ["paseo"],
    });

    expect(await fs.readFile(path.join(onDiskSkill, "SKILL.md"), "utf-8")).toBe("new");
    expect(await fs.readFile(path.join(onDiskSkill, "my-context.md"), "utf-8")).toBe(
      "user context",
    );
    expect(await fs.readFile(path.join(onDiskSkill, "references", "notes.md"), "utf-8")).toBe(
      "user notes",
    );
    expect(await fs.readFile(path.join(antigravitySkill, "SKILL.md"), "utf-8")).toBe("new");
    expect(await fs.readFile(path.join(antigravitySkill, "my-context.md"), "utf-8")).toBe(
      "antigravity user context",
    );
  });

  it.skipIf(process.platform === "win32")(
    "rejects managed paths that would write through a symlink",
    async () => {
      await writeBundleSkill(sandbox.sourceDir, "paseo", {
        "SKILL.md": "new skill",
        "references/guide.md": "new guide",
      });
      const onDiskSkill = path.join(sandbox.agentsDir, "paseo");
      const externalReferences = path.join(sandbox.root, "external-references");
      await fs.mkdir(onDiskSkill, { recursive: true });
      await fs.mkdir(externalReferences, { recursive: true });
      await fs.writeFile(path.join(onDiskSkill, "SKILL.md"), "old skill");
      await fs.writeFile(path.join(externalReferences, "guide.md"), "external guide");
      await fs.symlink(externalReferences, path.join(onDiskSkill, "references"), "dir");

      await expect(
        syncSkills({
          sourceDir: sandbox.sourceDir,
          installDirs: sandbox.installDirs,
          codexDir: sandbox.codexDir,
          skillNames: ["paseo"],
        }),
      ).rejects.toThrow("Cannot sync through symbolic link");

      expect(await fs.readFile(path.join(onDiskSkill, "SKILL.md"), "utf-8")).toBe("old skill");
      expect(await fs.readFile(path.join(externalReferences, "guide.md"), "utf-8")).toBe(
        "external guide",
      );
      expect((await fs.lstat(path.join(onDiskSkill, "references"))).isSymbolicLink()).toBe(true);
    },
  );

  it.skipIf(process.platform === "win32")(
    "rejects managed paths that would write through a symlink in Antigravity",
    async () => {
      await writeBundleSkill(sandbox.sourceDir, "paseo", {
        "SKILL.md": "new skill",
        "references/guide.md": "new guide",
      });
      const onDiskSkill = path.join(sandbox.antigravityDir, "paseo");
      const externalReferences = path.join(sandbox.root, "external-antigravity-references");
      await fs.mkdir(onDiskSkill, { recursive: true });
      await fs.mkdir(externalReferences, { recursive: true });
      await fs.writeFile(path.join(onDiskSkill, "SKILL.md"), "old skill");
      await fs.writeFile(path.join(externalReferences, "guide.md"), "external guide");
      await fs.symlink(externalReferences, path.join(onDiskSkill, "references"), "dir");

      await expect(
        syncSkills({
          sourceDir: sandbox.sourceDir,
          installDirs: sandbox.installDirs,
          codexDir: sandbox.codexDir,
          skillNames: ["paseo"],
        }),
      ).rejects.toThrow("Cannot sync through symbolic link");

      expect(await fs.readFile(path.join(onDiskSkill, "SKILL.md"), "utf-8")).toBe("old skill");
      expect(await fs.readFile(path.join(externalReferences, "guide.md"), "utf-8")).toBe(
        "external guide",
      );
      expect((await fs.lstat(path.join(onDiskSkill, "references"))).isSymbolicLink()).toBe(true);
    },
  );

  it("reports zero changed files on a no-op resync", async () => {
    await writeBundleSkill(sandbox.sourceDir, "paseo", {
      "SKILL.md": "content",
      "references/extra.md": "ref",
    });

    const first = await syncSkills({
      sourceDir: sandbox.sourceDir,
      installDirs: sandbox.installDirs,
      codexDir: sandbox.codexDir,
      skillNames: ["paseo"],
    });
    expect(first.changedFiles).toBeGreaterThan(0);

    const second = await syncSkills({
      sourceDir: sandbox.sourceDir,
      installDirs: sandbox.installDirs,
      codexDir: sandbox.codexDir,
      skillNames: ["paseo"],
    });
    expect(second.changedFiles).toBe(0);
  });

  it("skips skills listed in skillNames that are missing from the bundle without raising", async () => {
    await writeBundleSkill(sandbox.sourceDir, "paseo", { "SKILL.md": "content" });
    // "paseo-removed" is in skillNames but not in the bundle on disk.

    const errors: Array<{ name: string; error: unknown }> = [];
    const result = await syncSkills({
      sourceDir: sandbox.sourceDir,
      installDirs: sandbox.installDirs,
      codexDir: sandbox.codexDir,
      skillNames: ["paseo", "paseo-removed"],
      onSkillError: (name, error) => errors.push({ name, error }),
    });

    expect(errors).toEqual([]);
    expect(result.processedSkills).toBe(1);
    expect(await fs.readFile(path.join(sandbox.agentsDir, "paseo", "SKILL.md"), "utf-8")).toBe(
      "content",
    );
    await expect(fs.access(path.join(sandbox.agentsDir, "paseo-removed"))).rejects.toThrow();
  });

  it("leaves on-disk skill content alone when the skill has been removed from the bundle", async () => {
    await writeBundleSkill(sandbox.sourceDir, "paseo", { "SKILL.md": "current" });
    const deprecatedDir = path.join(sandbox.agentsDir, "paseo-deprecated");
    await fs.mkdir(deprecatedDir, { recursive: true });
    await fs.writeFile(path.join(deprecatedDir, "SKILL.md"), "old content");

    await syncSkills({
      sourceDir: sandbox.sourceDir,
      installDirs: sandbox.installDirs,
      codexDir: sandbox.codexDir,
      skillNames: ["paseo", "paseo-deprecated"],
    });

    expect(await fs.readFile(path.join(deprecatedDir, "SKILL.md"), "utf-8")).toBe("old content");
  });

  it("does not crash when the source bundle directory is missing", async () => {
    const missingSourceDir = path.join(sandbox.root, "no-bundle-here");

    const errors: string[] = [];
    const result = await syncSkills({
      sourceDir: missingSourceDir,
      installDirs: sandbox.installDirs,
      codexDir: sandbox.codexDir,
      skillNames: ["paseo"],
      onSkillError: (skillName) => errors.push(skillName),
    });

    expect(errors).toEqual([]);
    expect(result).toEqual({ changedFiles: 0, processedSkills: 0 });
  });

  it("reports per-skill errors via onSkillError without throwing", async () => {
    await writeBundleSkill(sandbox.sourceDir, "paseo", { "SKILL.md": "content" });
    // Make agents skill path a file (not a directory) to force a write error
    await fs.mkdir(sandbox.agentsDir, { recursive: true });
    await fs.writeFile(path.join(sandbox.agentsDir, "paseo"), "blocking file");

    const errors: string[] = [];
    const result = await syncSkills({
      sourceDir: sandbox.sourceDir,
      installDirs: sandbox.installDirs,
      codexDir: sandbox.codexDir,
      skillNames: ["paseo"],
      onSkillError: (skillName) => errors.push(skillName),
    });

    expect(errors).toContain("paseo");
    expect(result.processedSkills).toBe(0);
  });
});

describe("removeSkill", () => {
  let sandbox: Sandbox;

  beforeEach(async () => {
    sandbox = await makeSandbox();
  });

  afterEach(async () => {
    await fs.rm(sandbox.root, { recursive: true, force: true });
  });

  it("removes the skill from all targets when present", async () => {
    await writeBundleSkill(sandbox.sourceDir, "paseo", { "SKILL.md": "content" });
    await syncSkills({
      sourceDir: sandbox.sourceDir,
      installDirs: sandbox.installDirs,
      codexDir: sandbox.codexDir,
      skillNames: ["paseo"],
    });

    await removeSkill("paseo", {
      installDirs: sandbox.installDirs,
      codexDir: sandbox.codexDir,
    });

    await expect(fs.access(path.join(sandbox.agentsDir, "paseo"))).rejects.toThrow();
    await expect(fs.access(path.join(sandbox.claudeDir, "paseo"))).rejects.toThrow();
    await expect(fs.access(path.join(sandbox.codexDir, "paseo"))).rejects.toThrow();
    await expect(fs.access(path.join(sandbox.antigravityDir, "paseo"))).rejects.toThrow();
  });

  it("does not throw when targets are missing", async () => {
    await expect(
      removeSkill("does-not-exist", {
        installDirs: sandbox.installDirs,
        codexDir: sandbox.codexDir,
      }),
    ).resolves.toBeUndefined();
  });
});
