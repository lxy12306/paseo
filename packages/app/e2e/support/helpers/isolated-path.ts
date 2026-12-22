import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";

// Git discovers enclosing worktrees even across daemon homes. The worker's
// directory may not exist yet, so also inspect the nearest existing ancestor.
export function assertOutsideGitCheckout(candidate: string): void {
  let current = path.resolve(candidate);
  while (!lstatSync(current, { throwIfNoEntry: false })) {
    const parent = path.dirname(current);
    if (parent === current) throw new Error("Cannot resolve E2E directory: " + candidate);
    current = parent;
  }
  for (const start of [current, realpathSync(current)]) {
    for (let dir = start; ; dir = path.dirname(dir)) {
      if (lstatSync(path.join(dir, ".git"), { throwIfNoEntry: false })) {
        throw new Error("E2E directory must be outside Git checkouts: " + candidate);
      }
      if (dir === path.dirname(dir)) break;
    }
  }
}
