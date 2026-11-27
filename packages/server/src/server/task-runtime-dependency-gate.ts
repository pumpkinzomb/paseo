import { isDeepStrictEqual } from "node:util";
import { assertWorkspaceTaskStorage } from "./project-worktree-volume.js";
import type { WorkspaceRegistry } from "./workspace-registry.js";
import { readBoundPreparedTaskDependencyReceipt } from "./workspace-managed-dependencies.js";

export const taskRuntimeDependencyProblem =
  "Managed task dependencies are not ready. Source-only work can continue.";

function problemDetail(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  if (/writer|still running/.test(message) && /preparation|closure/.test(message))
    return "Wait for setup to finish and check Setup for any writer-closure error before retrying.";
  if (message === "Managed task frozen dependency inputs changed")
    return "The package or lock inputs changed. Use a verified donor matching this checkout before retrying setup.";
  if (message.startsWith("Task-owned Paseo declarations are missing"))
    return "Build protocol, client and server declarations inside this task before starting typecheck.";
  if (
    message.includes("ancestor PATH fallback") ||
    message.startsWith("Tool is not in the managed dependency receipt") ||
    message.startsWith("Task dependency executable")
  )
    return "A required compiler or tool is not verified inside this task. Ancestor copies are not used.";
  if (
    /route|foreign managed task|shadow|unrecorded node_modules|outside the (exact task|checkout)/.test(
      message,
    )
  )
    return "A dependency path is linked, foreign or not recorded for this checkout. Check task-local dependencies before retrying.";
  if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT")
    return "An expected task-owned dependency file or receipt is missing. See Setup for the original failure and retry there.";
  return "See Setup for the original preparation result; retry with a verified project donor.";
}

function runtimeProblem(detail: string, cause?: unknown): Error {
  return Error(`${taskRuntimeDependencyProblem} ${detail}`, { cause });
}

/** Gates daemon-launched commands, not source-only agent turns or manual repair. */
export async function assertManagedTaskRuntimeReady(
  registry: WorkspaceRegistry,
  serverId: string | null | undefined,
  workspaceId: string,
  scriptName?: string,
): Promise<void> {
  const record = await registry.get(workspaceId);
  if (!record) throw Error("Workspace not found");
  if (record.externalOwnerTaskOrigin && record.archivedAt)
    throw Error(
      "This external workspace is parked; unpark it in Paseo before starting managed work",
    );
  await assertWorkspaceTaskStorage(record);
  if (!record.isPaseoOwnedWorktree || record.workspacePurpose !== "task") return;
  const preparation = record.managedDependencyPreparation;
  if (preparation?.writerState && preparation.writerState !== "closed")
    throw runtimeProblem(
      "Wait for setup to finish and check Setup for any writer-closure error before retrying.",
    );
  if (!serverId || preparation?.state !== "prepared")
    throw runtimeProblem(
      "Setup has not completed. See Setup for the original failure and retry with a verified project donor.",
    );
  try {
    const { receipt } = await readBoundPreparedTaskDependencyReceipt(registry, serverId, record);
    const modulePath = import.meta.url.endsWith(".ts")
      ? "../../../../scripts/verify-task-dependencies.mjs"
      : "../../scripts/managed-dependencies/verify-task-dependencies.mjs";
    const { verifyTaskDependencyPaths } = (await import(
      new URL(modulePath, import.meta.url).href
    )) as {
      verifyTaskDependencyPaths(
        root: string,
        receipt: unknown,
        options: { paseoTypecheck: false | "if-paseo" },
      ): Promise<unknown>;
    };
    await verifyTaskDependencyPaths(preparation.root, receipt.value, {
      paseoTypecheck: scriptName === "typecheck" ? "if-paseo" : false,
    });
    const latest = await registry.get(workspaceId);
    if (
      !latest ||
      latest.cwd !== record.cwd ||
      latest.archivedAt ||
      latest.untrustedSource ||
      !isDeepStrictEqual(latest.managedDependencyPreparation, preparation)
    )
      throw Error("Task dependency preparation changed before dispatch");
  } catch (error) {
    throw runtimeProblem(problemDetail(error), error);
  }
}
