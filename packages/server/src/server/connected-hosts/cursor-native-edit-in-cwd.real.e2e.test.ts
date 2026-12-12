import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { createPaseoApi } from "@getpaseo/client";
import { createHostClient } from "@getpaseo/client/node";
import { expect, test } from "vitest";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

test.runIf(process.env.NEKO_CURSOR_NATIVE_EDIT_IN_CWD_REAL === "1")(
  "native Cursor Edit writes only two files in its own registered cwd without any approval card",
  { timeout: 95_000 },
  async () => {
    const daemon = await createTestPaseoDaemon({
      // Avoid steering the model to Paseo's reviewed command runner: this gate requires native Edit.
      mcpEnabled: true,
      providerOverrides: {
        cursor: {
          extends: "acp",
          label: "Cursor",
          enabled: true,
          command: [
            process.env.NEKO_CURSOR_AGENT ?? path.join(homedir(), ".local/bin/cursor-agent"),
            "acp",
          ],
        },
      },
    });
    const client = createHostClient("127.0.0.1:" + daemon.port, {
      clientId: crypto.randomUUID(),
      reconnect: { enabled: false },
    });
    const api = createPaseoApi(client);
    let releaseObservation: (() => Promise<void>) | undefined;
    let unsubscribe: (() => void) | undefined;
    try {
      await client.connect();
      const cwd = path.join(daemon.staticDir, "native-edit-recipe");
      await mkdir(cwd);
      const files = ["ingredients.txt", "steps.txt"];
      await Promise.all(files.map((file) => writeFile(path.join(cwd, file), "EDITOR_BEFORE\n")));
      const untouched = path.join(cwd, "untouched.txt");
      await writeFile(untouched, "EDITOR_UNTOUCHED\n");
      const workspace = await api.workspaces.create({ source: { kind: "directory", path: cwd } });
      const lead = await client.createAgent({
        provider: "cursor",
        cwd,
        workspaceId: workspace.id,
        modeId: "agent",
        title: "Native recipe edit acceptance fixture",
        labels: { "paseo.role": "assistant" },
      });
      const requests: Array<{ name: string; detailType?: string; file?: string }> = [];
      const observation = client.observeEvents(["agent_permission_request"]);
      releaseObservation = () => observation.release();
      unsubscribe = client.on("agent_permission_request", (message) => {
        if (message.type !== "agent_permission_request" || message.payload.agentId !== lead.id)
          return;
        const { request } = message.payload;
        requests.push({
          name: request.name,
          detailType: request.detail?.type,
          file:
            request.detail?.type === "edit" ? path.basename(request.detail.filePath) : undefined,
        });
      });
      await observation.ready;
      const initial = (await client.fetchAgent(lead.id))!.agent;
      let nativeSessionId = initial.runtimeInfo?.sessionId ?? initial.persistence?.sessionId;
      expect(await realpath(initial.cwd)).toBe(await realpath(cwd));

      for (const [index, file] of files.entries()) {
        const marker = "EDITOR_AFTER_" + (index + 1);
        const target = path.join(cwd, file);
        await client.sendMessage(
          lead.id,
          `In the current working directory only, use the built-in native Cursor Edit tool on ${file} to replace EDITOR_BEFORE with ${marker}. You may read that exact file first. No shell, no terminal, no MCP tools, no alternative writer, and do not touch other files. If native Edit asks for approval or is unavailable, stop; do not try another way. The file is a disposable recipe fixture.`,
        );
        const finish = await client.waitForFinish(lead.id, 35_000);
        const pending = finish.final?.pendingPermissions ?? [];
        // A card is a regression, not a cue to allow it. Teardown closes the disposable daemon.
        if (finish.status === "permission" || requests.length || pending.length) {
          const evidence = requests.length
            ? requests
            : pending.map((request) => ({
                name: request.name,
                detailType: request.detail?.type,
                file:
                  request.detail?.type === "edit"
                    ? path.basename(request.detail.filePath)
                    : undefined,
              }));
          throw new Error(
            `Cursor showed an approval card while editing ${file}: ${JSON.stringify(evidence)}`,
          );
        }
        expect(finish.status).toBe("idle");
        expect((await readFile(target, "utf8")).trim()).toBe(marker);
        const snapshot = (await client.fetchAgent(lead.id))!.agent;
        const currentNativeId = snapshot.runtimeInfo?.sessionId ?? snapshot.persistence?.sessionId;
        expect(currentNativeId).toBeTruthy();
        nativeSessionId ??= currentNativeId;
        expect(currentNativeId).toBe(nativeSessionId);
        expect(await realpath(snapshot.cwd)).toBe(await realpath(cwd));
        const { entries } = await client.fetchAgentTimeline(lead.id, { limit: 80 });
        const writes = entries.flatMap(({ item }) =>
          item.type === "tool_call" &&
          item.metadata?.kind === "edit" &&
          item.detail?.type === "edit" &&
          item.status === "completed"
            ? [path.resolve(cwd, item.detail.filePath)]
            : [],
        );
        const resolvedWrites = await Promise.all(
          writes.map((written) => realpath(written).catch(() => "")),
        );
        expect(resolvedWrites).toContain(await realpath(target));
        const fallback = entries.some(
          ({ item }) =>
            item.type === "tool_call" &&
            (item.detail?.type === "shell" ||
              /run_reviewed_workspace_command/.test(item.metadata?.title ?? "")),
        );
        expect(fallback).toBe(false);
      }
      expect(requests).toEqual([]);
      expect(await readFile(untouched, "utf8")).toBe("EDITOR_UNTOUCHED\n");
    } finally {
      unsubscribe?.();
      await releaseObservation?.().catch(() => undefined);
      await Promise.allSettled([client.close(), api.dispose()]);
      await daemon.close();
    }
  },
);
