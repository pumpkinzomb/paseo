#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

# Refresh ignored validators after switching branches or merging protocol changes.
(
  cd packages/protocol
  corepack pnpm run build
)

(
  cd packages/app
  corepack pnpm exec vitest run src/{types/stream,components/sidebar/workspaces/internal/model,hooks/use-fork-agent,composer/actions,agent-stream/presentation,command-center/sections}.test.* --maxWorkers=1
)
(
  cd packages/server
  corepack pnpm exec vitest run src/server/{workspace-projectless-compat,workspace-archive-service,workspace-archive/index,session/workspace-provisioning/workspace-provisioning-service,agent/{native-task-cleanup-plan,agent-subscriptions/{agent-subscriptions,integration,internal/sqlite-store},finish-subscriptions/{finish-subscriptions,internal/management-outcomes},tools/tool-registry}}.test.ts --maxWorkers=2
)
(
  cd packages/server
  corepack pnpm exec vitest run src/server/session.workspaces.test.ts --maxWorkers=1 -t 'projectless|managed_directory'
)
(
  cd packages/server
  corepack pnpm exec vitest run src/server/{daemon-e2e/{project-lead-links,project-retrospectives,owner-memory}.e2e,agent/{project-retrospective-store,project-retrospectives,owner-memory,providers/codex/avatar-reaction},workspace-folder-reassignment,retained-workspace-services,daemon-config-store}.test.ts --maxWorkers=2
)
(
  cd packages/server
  corepack pnpm exec vitest run src/server/agent/agent-mcp.e2e.test.ts --maxWorkers=1 -t "durable agent subscriptions MCP lifecycle"
)
(
  cd packages/server
  corepack pnpm exec vitest run src/server/{agent/finish-subscriptions/management-assignment,connected-hosts/cleanup-preview,daemon-e2e/project-lead-reports}.e2e.test.ts --maxWorkers=1
)
