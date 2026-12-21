import { cp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bundlePluginTarget } from "../dist/server/server/plugins/compiler-build.js";

const source = fileURLToPath(new URL("../../../plugins/", import.meta.url));
const output = fileURLToPath(new URL("../dist/server/builtin-plugins/", import.meta.url));
const standalone = new Set(["bunny", "agent-orchestration", "agent-auto-retry"]);

await rm(output, { recursive: true, force: true });
await cp(source, output, {
  recursive: true,
  filter(file) {
    const parts = path.relative(source, file).split(path.sep);
    if (parts.includes("node_modules") || parts.includes("test")) return false;
    if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(file) || file.endsWith(".tsbuildinfo")) return false;
    const [id, entry] = parts;
    return !standalone.has(id) || (entry !== "server" && entry !== "index.server.ts");
  },
});

// These opt-in plugins are copied out of the app one directory at a time. Resolve type
// imports and bundle npm dependencies here, while the workspace is still available.
for (const id of standalone) {
  const entry = path.join(id, "index.server.ts");
  const code = await bundlePluginTarget(path.join(source, entry), "server");
  await writeFile(path.join(output, entry), code);
}
