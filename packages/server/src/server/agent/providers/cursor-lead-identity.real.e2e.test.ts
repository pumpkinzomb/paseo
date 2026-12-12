import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import pino from "pino";
import { expect, test } from "vitest";
import { CursorACPAgentClient } from "./cursor-acp-agent.js";

test.runIf(process.env.NEKO_CURSOR_IDENTITY_REAL === "1")(
  "a running Cursor ACP session uses the newly saved persona without showing the note",
  async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "neko-cursor-identity-test-"));
    const client = new CursorACPAgentClient({
      command: [
        process.env.NEKO_CURSOR_AGENT ?? path.join(homedir(), ".local/bin/cursor-agent"),
        "acp",
      ],
      logger: pino({ level: "silent" }),
    });
    const session = await client.createSession({ provider: "acp", cwd }).catch(async (error) => {
      await rm(cwd, { recursive: true });
      throw error;
    });
    const entered = "Without using tools, reply with just your current saved identity name.";
    const echoed: string[] = [];
    const unsubscribe = session.subscribe((event) => {
      if (event.type === "timeline" && event.item.type === "user_message")
        echoed.push(event.item.text);
    });
    try {
      const alpha = await session.run(entered, { cursorLeadPersona: "Your name is HAZEL-5274." });
      const beta = await session.run(entered, { cursorLeadPersona: "Your name is IRIS-8362." });
      expect(alpha.finalText.trim()).toMatch(/^HAZEL-5274[.]?$/i);
      expect(beta.finalText.trim()).toMatch(/^IRIS-8362[.]?$/i);
      expect(alpha.sessionId).toBe(beta.sessionId);
      expect(echoed).toEqual([entered, entered]);
      const handle = await session.describePersistence();
      if (!handle) throw new Error("Temporary Cursor conversation could not be reopened");
      await session.close();
      const replay = await client.resumeSession(handle, { cwd }, undefined, { purpose: "history" });
      try {
        const visibleHistory: string[] = [];
        for await (const event of replay.streamHistory()) {
          if (event.type === "timeline" && event.item.type === "user_message") {
            visibleHistory.push(event.item.text.trim());
          }
        }
        expect(visibleHistory).toEqual([entered, entered]);
      } finally {
        await replay.close();
      }
    } finally {
      unsubscribe();
      await session.close();
      await rm(cwd, { recursive: true });
    }
  },
  75_000,
);
