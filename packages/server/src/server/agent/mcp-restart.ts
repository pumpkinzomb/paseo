import { z } from "zod";
import type { AgentSession } from "./agent-sdk-types.js";
import { PASEO_MCP_SERVER_NAME } from "./runtime-mcp-config.js";

export interface McpRefresh {
  scope: "server" | "session";
  tools: string[] | null;
}
export const pendingMcpReload = new WeakSet<AgentSession>();
const running = new WeakSet<AgentSession>();

export async function restartMcp(
  session: AgentSession,
  server?: string,
  expectedTool?: string,
  verifyOnly = false,
) {
  const servers = (session.externalMcpNames?.() ?? []).filter(
    (name) => name !== PASEO_MCP_SERVER_NAME,
  );
  if (!server) return { status: "listed", servers };
  if (!servers.includes(server)) return { status: "not_configured", servers };
  if (running.has(session)) return { status: "in_progress", server };
  if (verifyOnly && !session.inspectMcp)
    return { status: "unverified", server, message: "Check the provider tool list in this turn." };
  if (!verifyOnly && !session.refreshMcp) {
    pendingMcpReload.add(session);
    return {
      status: "queued",
      server,
      scope: "session",
      message: "Reconnect on the next idle prompt. Verify tools then, not during this turn.",
    };
  }
  running.add(session);
  try {
    const operation = verifyOnly ? session.inspectMcp : session.refreshMcp;
    if (!operation) return { status: "unverified", server };
    const { scope, tools } = await operation.call(session, server);
    if (!tools) return { status: "unverified", server, scope };
    const found = expectedTool === undefined || tools.includes(expectedTool);
    return {
      status: found ? "connected" : "missing_tool",
      server,
      scope,
      toolCount: tools.length,
      tools: tools.slice(0, 100),
      expectedTool,
    };
  } catch {
    // SDK errors may contain transport headers or the launch command.
    return {
      status: "failed",
      server,
      message: "Check MCP connection and authentication before retrying.",
    };
  } finally {
    running.delete(session);
  }
}

interface ClaudeConnection {
  reconnectMcpServer(name: string): Promise<void>;
  mcpServerStatus(): Promise<{ name: string; status: string; tools?: { name: string }[] }[]>;
}
export async function refreshClaude(
  query: ClaudeConnection | null,
  server: string,
  verifyOnly = false,
): Promise<McpRefresh> {
  if (!query) throw Error("No active Claude query");
  if (!verifyOnly) await query.reconnectMcpServer(server);
  const row = (await query.mcpServerStatus()).find((s) => s.name === server);
  if (row && ["failed", "disabled", "needs-auth"].includes(row.status)) throw Error("Disconnected");
  return {
    scope: "server",
    tools: row?.status === "connected" ? (row.tools?.map((t) => t.name) ?? null) : null,
  };
}

const page = z.object({
  data: z.array(
    z.object({
      name: z.string(),
      runtimeStatus: z.string().nullish(),
      toolsError: z.string().nullish(),
      tools: z.record(z.string(), z.unknown()),
    }),
  ),
  nextCursor: z.string().nullish(),
});
interface CodexConnection {
  request(method: string, params?: unknown, timeoutMs?: number): Promise<unknown>;
}
export async function inspectCodex(
  client: CodexConnection | null,
  threadId: string | null,
  server: string,
): Promise<McpRefresh> {
  if (!client || !threadId) throw Error("No active Codex thread");
  // config/mcpServer/reload may acknowledge while the thread keeps its old stdio child.
  // Read the thread's real catalog here. Restart via a persisted session resume.
  let cursor: string | undefined;
  for (let i = 0; i < 5; i++) {
    const result = page.parse(
      await client.request("mcpServerStatus/list", { serverName: server, threadId, cursor }, 5000),
    );
    const row = result.data.find((r) => r.name === server);
    if (row) {
      if (
        row.toolsError ||
        ["failed", "authenticationRequired", "cancelled", "disabled"].includes(
          row.runtimeStatus ?? "",
        )
      )
        throw Error("Disconnected");
      return {
        scope: "session",
        tools: row.runtimeStatus === "connected" ? Object.keys(row.tools) : null,
      };
    }
    if (!result.nextCursor) break;
    cursor = result.nextCursor;
  }
  return { scope: "session", tools: null };
}
