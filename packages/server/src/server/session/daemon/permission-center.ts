import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import type { PermissionCenter } from "@getpaseo/protocol/messages";
import type { ManagedAgent } from "../../agent/agent-manager.js";

type Incident = PermissionCenter["history"][number];
type Kind = Incident["kind"];
type Agent = Pick<ManagedAgent, "id" | "provider" | "pendingPermissions" | "workspaceId">;

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}
function label(value: unknown) {
  return typeof value === "string" && /^[a-zA-Z0-9_.:/-]{1,100}$/.test(value) ? value : "unknown";
}

// Only inspect execution results. Never return commands, file names, output or credentials.
export function barrier(item: Record<string, unknown>): Kind | undefined {
  if (item.type === "notification") {
    return item.level === "warning" &&
      typeof item.message === "string" &&
      /^\w+ automatic review denied the action/i.test(item.message)
      ? "review"
      : undefined;
  }
  return toolBarrier(item);
}
function readEvidence(item: Record<string, unknown>) {
  const detail = object(item.detail);
  const output = object(detail.output);
  const content = Array.isArray(output.content) ? output.content : [];
  const text = content
    .map((x) => object(x).text)
    .filter((x) => typeof x === "string")
    .join("\n");
  let result = output;
  if (text.startsWith("{")) {
    try {
      result = object(JSON.parse(text));
    } catch {
      /* unstructured provider output */
    }
  }
  const exit = result.exitCode ?? detail.exitCode;
  const failed =
    item.status === "failed" ||
    output.isError === true ||
    result.ok === false ||
    result.success === false ||
    (typeof exit === "number" && exit !== 0);
  const error = object(item.error);
  const evidence = [
    error.message,
    error.code,
    item.error,
    result.code,
    result.error,
    object(result.error).message,
    object(result.error).code,
    failed ? detail.output : null,
    failed ? text : null,
    failed ? result.output : null,
  ]
    .filter((x) => typeof x === "string")
    .join("\n");
  return { detail, failed, result, evidence };
}
function toolBarrier(item: Record<string, unknown>): Kind | undefined {
  const { detail, failed, result, evidence } = readEvidence(item);
  if (
    /automatic review denied|rejected by (?:the )?user|user (?:denied|rejected)|approval (?:denied|declined)|permission request (?:rejected|denied)|tool use rejected/i.test(
      evidence,
    )
  )
    return "review";
  if (
    /no current owner grant|not available for delegated review|outside [^\n]{0,100}delegat|task_scope_unavailable|\bowner[-_ ]only\b|delegation_required|not authorized for this (?:project|workspace)/i.test(
      evidence,
    )
  )
    return "scope";
  if (
    /(?:bind|listen|connect)[^\n]{0,100}(?:EPERM|EACCES|operation not permitted|permission denied)/i.test(
      evidence,
    )
  )
    return "network";
  if (/sandbox (?:violation|denied|restriction)|denied by sandbox/i.test(evidence))
    return "sandbox";
  if (
    /\b(?:EPERM|EACCES)\b|permission denied|operation not permitted|read-only file system/i.test(
      evidence,
    )
  )
    return "access";
  // Wrappers can exit successfully after a failing subprocess. Keep these separate.
  const nested = typeof result.output === "string" ? result.output : detail.output;
  if (
    !failed &&
    typeof nested === "string" &&
    (detail.type === "shell" ||
      item.name === "shell" ||
      item.name === "paseo.run_reviewed_workspace_command") &&
    /^(?:Error: )?(?:listen|connect|bind) (?:EPERM|EACCES)\b/im.test(nested)
  )
    return "signal";
  return undefined;
}

export async function permissionHistory(home: string, limit = 10000) {
  const Database = process.getBuiltinModule("node:sqlite").DatabaseSync;
  const db = new Database(join(home, "paseo.db"), { readOnly: true });
  const groups = new Map<string, Incident>();
  let cursor = Number.MAX_SAFE_INTEGER;
  let scanned = 0;
  let skipped = 0;
  try {
    const query =
      db.prepare(`SELECT r.rowid AS position,s.agent_id AS agent, CASE WHEN length(CAST(r.row AS BLOB)) <= 1048576 THEN r.row END AS data
 FROM timeline_rows r JOIN timeline_scopes s ON s.id=r.scope_id
 WHERE r.rowid < ? AND r.retired_by IS NULL AND r.item_type IN ('tool_call','notification') AND s.child_retired=0
 ORDER BY r.rowid DESC LIMIT ?`);
    while (scanned < limit) {
      const rows = query.all(cursor, Math.min(64, limit - scanned));
      if (!rows.length) break;
      for (const row of rows) {
        cursor = Number(row.position);
        scanned++;
        if (typeof row.data !== "string") {
          skipped++;
          continue;
        }
        let value;
        try {
          value = object(JSON.parse(row.data));
        } catch {
          skipped++;
          continue;
        }
        const item = object(value.item);
        const kind = barrier(item);
        if (!kind) continue;
        const agentId = String(row.agent);
        const provider = label(value.provider);
        const tool = item.type === "notification" ? "auto-review" : label(item.name);
        const last = typeof value.timestamp === "string" ? Date.parse(value.timestamp) : NaN;
        if (!Number.isFinite(last)) {
          skipped++;
          continue;
        }
        const key = JSON.stringify([agentId, provider, tool, kind]);
        const group = groups.get(key);
        if (group) {
          group.count++;
          group.last = Math.max(group.last, last);
        } else groups.set(key, { agentId, provider, tool, kind, last, count: 1 });
      }
      await setImmediate();
    }
    return { scanned, skipped, history: [...groups.values()].sort((a, b) => b.last - a.last) };
  } finally {
    db.close();
  }
}

const inFlight = new Map<string, ReturnType<typeof permissionHistory>>();

export async function permissionCenter(
  home: string,
  list: () => Agent[],
): Promise<PermissionCenter> {
  let current = inFlight.get(home);
  if (!current) {
    current = permissionHistory(home).finally(() => inFlight.delete(home));
    inFlight.set(home, current);
  }
  const scan = await current.catch(() => ({
    history: [],
    scanned: 0,
    skipped: 0,
    unavailable: true,
  }));
  const agents = new Map(list().map((agent) => [agent.id, agent]));
  const pending = [...agents.values()].flatMap((agent) =>
    [...agent.pendingPermissions.values()].map((request) => ({
      agentId: agent.id,
      workspaceId: agent.workspaceId,
      provider: agent.provider,
      tool: label(request.name),
      requestId: request.id,
    })),
  );
  return {
    ...scan,
    pending,
    history: scan.history.map((row) => ({
      agentId: row.agentId,
      provider: row.provider,
      tool: row.tool,
      kind: row.kind,
      last: row.last,
      count: row.count,
      workspaceId: agents.get(row.agentId)?.workspaceId,
    })),
  };
}
