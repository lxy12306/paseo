#!/usr/bin/env bash
set -euo pipefail

export ONNXRUNTIME_NODE_INSTALL=skip NPM_CONFIG_AUDIT=false NPM_CONFIG_FUND=false E2E_WORKERS=1
# Node resolves module paths through symlinks, including macOS's /var.
TMPDIR=$(cd "${TMPDIR:-/tmp}" && pwd -P)
export TMPDIR

node scripts/npm-retry.mjs ci
npm run build:server
npm run build --workspace=@getpaseo/expo-two-way-audio
npm run format:check
npm run lint
npm run typecheck

node --test scripts/builtin-plugins-dist.test.mjs scripts/trace-daemon*.test.mjs
npx --no-install vitest run --maxWorkers=1 --bail=1 \
  packages/cli/src/cli-surface.test.ts packages/cli/src/startup-boundary.test.ts \
  plugins/agent-orchestration/server/planning.test.ts
npm exec --workspace=@getpaseo/server --offline -- vitest run --maxWorkers=1 --bail=1 \
  src/server/plugins/plugin-paseo-api.e2e.test.ts

if [[ $(uname -s) == Linux ]]; then
  npx --no-install playwright install --with-deps chromium --only-shell
else
  npx --no-install playwright install chromium --only-shell
fi
npm run test:e2e --workspace=@getpaseo/app -- e2e/browser/plugin-workspace-panels.spec.ts
