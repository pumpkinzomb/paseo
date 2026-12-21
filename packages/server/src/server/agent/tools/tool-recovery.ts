import type { PaseoToolResult } from "./types.js";
import { setTimeout as pause } from "node:timers/promises";

// Only replay pure reads. Even a network failure can follow a successful remote write.
const reads = new Set([
  "list_hosts",
  "list_agents",
  "get_agent_status",
  "list_workspaces",
  "list_permissions",
  "list_terminals",
  "list_models",
  "list_providers",
  "list_project_leads",
  "list_workspace_scripts",
]);
function classify(x: unknown) {
  const obj = x && typeof x === "object" ? (x as Record<string, unknown>) : {};
  const value = [obj.code, obj.error, obj.message, typeof x === "string" ? x : ""]
    .filter((s) => typeof s === "string")
    .join(" ")
    .slice(0, 2048);
  if (
    /denied|forbidden|approval|permission|EACCES|EPERM|unauth|quota|rate.limit|429|cancel/i.test(
      value,
    )
  )
    return "blocked";
  if (
    /task_scope_unavailable|workspace.not.found|unknown.server|agent.not.found|stale/i.test(value)
  )
    return "scope";
  if (/ENOENT|not installed|dependency|dependencies|command not found/i.test(value)) return "setup";
  if (/\b(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN)\b/.test(value)) return "transient";
  return "other";
}
function guidance(name: string, reason: ReturnType<typeof classify>) {
  if (reason === "blocked")
    return "Check the actual approval, login or quota state. Use authorized review or reconnect. Respect denials and holds. Continue independent steps.";
  if (name === "external_agent")
    return "Reconcile prior sends first. Check native and conversations even with zero saved targets. Use repair_codex for Codex or connect_native for a requested Mac chat. Verify the exact destination.";
  if (reason === "scope")
    return "Refresh list_hosts, list_workspaces and get_agent_status on the target host. Resolve the original target by ID, including stored tasks. Never substitute the caller workspace.";
  if (reason === "setup")
    return "Inspect the target cwd, manifest, executable and PATH. Restore missing prerequisites using the authorized project setup and verify readiness.";
  if (reason === "transient")
    return "Check host reachability and reconnect. Verify remote state before another operation.";
  return "Inspect the actual failure and current state. Fix the cause in scope or use another supported path. Verify the original outcome.";
}
export async function recoverTool(
  name: string,
  run: () => Promise<PaseoToolResult>,
  signal?: AbortSignal,
) {
  for (let attempt = 0; ; attempt++) {
    let result: PaseoToolResult | undefined;
    let failure: unknown;
    try {
      result = await run();
      if (!result.isError || signal?.aborted) return result;
      failure = result.structuredContent ?? result.content.find((c) => c.type === "text")?.text;
    } catch (error) {
      if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
      failure = error;
    }
    const reason = classify(failure);
    if (attempt === 0 && reads.has(name) && reason === "transient") {
      await pause(250, undefined, { signal });
      signal?.throwIfAborted();
      continue;
    }
    const note =
      guidance(name, reason) + " Do not repeat unchanged failures or replay uncertain writes.";
    return explain(result, failure, note);
  }
}
function explain(result: PaseoToolResult | undefined, failure: unknown, note: string) {
  if (result) {
    const body = result.structuredContent;
    return {
      ...result,
      content: [...result.content, { type: "text", text: note }],
      ...(body && typeof body === "object" && !Array.isArray(body)
        ? { structuredContent: { ...body, recovery: note } }
        : {}),
    };
  }
  if (
    failure instanceof Error &&
    Object.getOwnPropertyDescriptor(failure, "message")?.writable &&
    !failure.message.includes(note)
  )
    failure.message += "\n" + note;
  throw failure;
}
