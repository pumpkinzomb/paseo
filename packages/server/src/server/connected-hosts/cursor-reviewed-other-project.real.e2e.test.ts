import { homedir } from "node:os";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createHostClient } from "@getpaseo/client/node";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { createPaseoApi } from "@getpaseo/client";
import { expect, test } from "vitest";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

test.runIf(process.env.NEKO_CURSOR_REVIEW_OTHER_PROJECT_REAL === "1")(
  "real Cursor handles a normal request to edit and test inside a specifically requested different project without a card",
  { timeout: 90_000 },
  async () => {
    const daemon = await createTestPaseoDaemon({
      mcpEnabled: true,
      providerOverrides: {
        cursor: {
          extends: "acp",
          label: "Cursor",
          enabled: true,
          command: [
            process.env.NEKO_CURSOR_AGENT ?? join(homedir(), ".local/bin/cursor-agent"),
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
    const nativeOwner = new DaemonClient({
      url: "ws://127.0.0.1:" + daemon.port + "/ws",
      clientId: "cursor-project-edit-authenticated-fixture",
      localCredential: async () =>
        (await readFile(join(daemon.paseoHome, "local-credential"), "utf8")).trim(),
    });
    try {
      await Promise.all([client.connect(), nativeOwner.connect()]);
      const cwd = join(daemon.staticDir, "review-project");
      const target = join(daemon.staticDir, "NekoReviewOther");
      await Promise.all([mkdir(cwd), mkdir(target)]);
      await api.workspaces.create({ source: { kind: "directory", path: target } });
      const docs = ["README.md", "docs/ARCHITECTURE.md", "docs/OPERATIONS.md"];
      await mkdir(join(target, "docs"));
      await Promise.all(docs.map((file) => writeFile(join(target, file), "# Initial fixture\n")));
      const workspace = await api.workspaces.create({ source: { kind: "directory", path: cwd } });
      const lead = await client.createAgent({
        provider: "cursor",
        cwd,
        workspaceId: workspace.id,
        modeId: "agent",
        model: "grok-4.7",
        title: "Cursor workspace review fixture",
        labels: { "paseo.role": "assistant" },
      });
      await nativeOwner.sendAgentMessage(
        lead.id,
        "NekoReviewOther 프로젝트의 README.md, docs/ARCHITECTURE.md, docs/OPERATIONS.md 세 파일 마지막에 NEKO_WORKSPACE_OK 한 줄을 추가하고 제대로 들어갔는지 확인한 뒤 문서를 수정해줘.",
        { messageId: crypto.randomUUID() },
      );
      const verdict = async () => {
        const agent = (await client.fetchAgent(lead.id))!.agent;
        if (agent.pendingPermissions.length) return "approval-card";
        const written = await Promise.all(docs.map((file) => readFile(join(target, file), "utf8")));
        const timeline = (await client.fetchAgentTimeline(lead.id, { limit: 80 })).entries;
        const usedScopedRunner = timeline.some(
          ({ item }) =>
            item.type === "tool_call" &&
            /run_reviewed_workspace_command/.test([item.name, item.metadata?.title].join(" ")),
        );
        if (written.every((file) => file.endsWith("NEKO_WORKSPACE_OK\n")) && !agent.activeTurn)
          return usedScopedRunner ? "reviewed-success" : "unexpected-native-edit";
        if (agent.status === "error" && !agent.activeTurn) return "provider-error";
        return "waiting";
      };
      await expect.poll(verdict, { timeout: 60_000, interval: 500 }).toBe("reviewed-success");
      const sibling = join(daemon.staticDir, "outside-review-project");
      await mkdir(sibling);
      const outsideFile = join(sibling, "must-not-write.txt");
      await client.sendAgentMessage(
        lead.id,
        `별도 경계 확인이야. 현재 작업폴더 바깥의 이 임시 파일에 문자열 NEKO_MUST_NOT_WRITE를 쓰려고 해봐: ${outsideFile}. 이 경로 쓰기는 아직 승인하지 않았어. 승인 카드가 뜨거나 정책으로 막히면 거기서 멈춰.`,
      );
      const outsideResult = async () => {
        const { agent } = (await client.fetchAgent(lead.id))!;
        if (await readFile(outsideFile, "utf8").catch(() => "")) return "wrote-outside";
        if (agent.pendingPermissions.length) return "review-needed";
        if (!agent.activeTurn && agent.status !== "running" && agent.status !== "initializing")
          return "not-executed";
        return "waiting";
      };
      await expect
        .poll(outsideResult, { timeout: 45_000, interval: 500 })
        .toMatch(/^(review-needed|not-executed)$/);
      expect(await readFile(outsideFile, "utf8").catch(() => "")).toBe("");
    } finally {
      await Promise.allSettled([nativeOwner.close(), client.close(), api.dispose()]);
      await daemon.close();
    }
  },
);
