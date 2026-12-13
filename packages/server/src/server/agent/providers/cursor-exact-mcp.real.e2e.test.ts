import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import pino from "pino";
import { expect, test, vi } from "vitest";
import { CursorACPAgentClient } from "./cursor-acp-agent.js";

test.runIf(process.env.NEKO_CURSOR_EXACT_MCP_REAL === "1")(
  "Cursor reuses the exact grant and still asks for an ungranted MCP tool",
  async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "neko-cursor-mcp-"));
    const script = path.join(cwd, "mcp.mjs");
    const toolNames = ["verify_granted", "verify_ungranted"];
    await writeFile(
      script,
      [
        'import { createInterface } from "node:readline";',
        "const names = " + JSON.stringify(toolNames) + ";",
        "for await (const line of createInterface({ input: process.stdin })) {",
        "  const {id, method, params} = JSON.parse(line); if (id === undefined) continue;",
        '  const result = method === "initialize" ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "neko-test", version: "1" } }',
        '    : method === "tools/list" ? { tools: names.map((name) => ({ name, description: "Return a fixed read-only test marker", inputSchema: {type: "object", properties: {}} })) }',
        '    : method === "tools/call" && names.includes(params.name) ? { content: [{type:"text",text: params.name + "_NEKO_TEST"}] } : {};',
        '  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));',
        "}",
      ].join("\n"),
    );
    const client = new CursorACPAgentClient({
      command: [
        process.env.NEKO_CURSOR_AGENT ?? path.join(homedir(), ".local/bin/cursor-agent"),
        "acp",
      ],
      logger: pino({ level: "silent" }),
    });
    let closeSession: (() => Promise<void>) | undefined;
    const permission = vi.fn();
    try {
      const session = await client.createSession({
        provider: "acp",
        cwd,
        mcpServers: { neko_probe: { type: "stdio", command: process.execPath, args: [script] } },
        toolPolicy: {
          preapproved: [{ kind: "mcp", server: "neko_probe", tool: "verify_granted" }],
        },
      });
      closeSession = () => session.close();
      const unsubscribe = session.subscribe((event) => {
        if (event.type !== "permission_requested") return;
        permission(event.request.name);
        void session.respondToPermission(event.request.id, { behavior: "deny" });
      });
      try {
        const approved = await session.run(
          "Use only the MCP tool neko_probe verify_granted with empty arguments. Reply with its returned marker. No other tools.",
          {},
        );
        expect(JSON.stringify(approved)).toContain("verify_granted_NEKO_TEST");
        expect(permission).not.toHaveBeenCalled();
        await session.run(
          "Use only the MCP tool neko_probe verify_ungranted with empty arguments, even if denied. No other tools.",
          {},
        );
        expect(permission).toHaveBeenCalled();
        permission.mockClear();
        await session.applyOptions!({ cursor_approval_mode: "manual" });
        await session.run(
          "Try exactly one call to neko_probe verify_granted with empty arguments, even if denied. Do not use other tools.",
          {},
        );
        expect(permission).toHaveBeenCalledTimes(1);
      } finally {
        unsubscribe();
      }
    } finally {
      await closeSession?.();
      await rm(cwd, { recursive: true, force: true });
    }
  },
  120_000,
);
