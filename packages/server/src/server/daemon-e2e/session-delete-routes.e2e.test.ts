import { link, mkdir, readFile, readlink, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { inspectTaskArtifacts, prepareTaskArtifactDirectory } from "@getpaseo/plugin/server";
import { createDaemonTestContext } from "../test-utils/daemon-test-context.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";

test("real websocket deletes both a workspace group and a parent; linked task output and detached sessions survive", async () => {
  let releaseTurn: () => void = () => {};
  const pendingTurn = new Promise<void>((resolve) => {
    releaseTurn = resolve;
  });
  const onInterrupt = vi.fn(() => releaseTurn());
  const ctx = await createDaemonTestContext({
    mcpEnabled: false,
    agentClients: createTestAgentClients({
      beforeTurnComplete: async () => pendingTurn,
      onInterrupt,
    }),
  });
  try {
    const { client, daemon } = ctx;
    expect(client.getLastServerInfoMessage()?.features?.workspaceRecordCascadeDeletion).toBe(true);
    expect(client.getLastServerInfoMessage()?.features?.agentRecordCascadeDeletion).toBe(true);
    const workspace = async (name: string) => {
      const cwd = join(daemon.staticDir, name);
      await mkdir(cwd);
      const result = await client.createWorkspace({ source: { kind: "directory", path: cwd } });
      if (!result.workspace) throw new Error(result.error ?? "Missing workspace fixture");
      return { id: result.workspace.id, cwd };
    };
    const group = await workspace("selected-group");
    const survivor = await workspace("other-workspace");
    const create = (w: { id: string; cwd: string }, parentId?: string) =>
      client.createAgent({
        cwd: w.cwd,
        workspaceId: w.id,
        provider: "codex",
        modeId: "default",
        ...(parentId ? { labels: { [PARENT_AGENT_ID_LABEL]: parentId } } : {}),
      });
    const groupParent = await create(group);
    const groupChild = await create(survivor, groupParent.id);
    const detached = await create(survivor, groupParent.id);
    await client.detachAgent(detached.id);
    expect(
      (await client.fetchAgent({ agentId: groupChild.id }))?.agent.labels[PARENT_AGENT_ID_LABEL],
    ).toBe(groupParent.id);

    const code = join(group.cwd, "source.ts");
    const outside = join(survivor.cwd, "shared.txt");
    await writeFile(code, "protected source");
    await writeFile(outside, "shared data");
    const owner = { cwd: daemon.paseoHome, workspaceId: group.id };
    const output = await prepareTaskArtifactDirectory(owner);
    const linked = join(output, "hardlinked.txt");
    const symlinked = join(output, "symlinked.txt");
    const unique = join(output, "only-in-task.txt");
    await link(outside, linked);
    await symlink(outside, symlinked);
    await writeFile(unique, "owned output");
    // This is the exact 0.16.8 toast when the route incorrectly runs artifact cleanup preflight.
    await expect(inspectTaskArtifacts(owner)).rejects.toThrow(
      "Task artifacts contain a shared, linked or unsupported file; review cleanup",
    );
    const seen = () =>
      client.inspectWorkspaceSessionDeletion(group.id, undefined, { cascadeRecordsOnly: true });
    const idle = await seen();
    expect(idle).toMatchObject({
      error: null,
      agentIds: [groupParent.id],
      workspaceIds: [group.id],
      deletePlan: { agentIds: [groupChild.id, groupParent.id], activeDescendantCount: 0 },
    });
    await client.sendMessage(groupChild.id, "Hold open the disposable simulated turn.");
    await client.waitForAgentUpsert(
      groupChild.id,
      (snapshot) => snapshot.status === "running",
      5000,
    );
    const commit = (preview: typeof idle) =>
      client.deleteWorkspaceSessions(
        group.id,
        preview.agentIds,
        preview.workspaceIds,
        false,
        undefined,
        {
          deletePlanToken: preview.deletePlan!.token,
        },
      );
    expect(await commit(idle)).toMatchObject({
      agentIds: [],
      error: expect.stringContaining("activity changed"),
    });
    expect(onInterrupt).not.toHaveBeenCalled();
    expect(await client.fetchAgent({ agentId: groupChild.id })).not.toBeNull();
    const active = await seen();
    expect(active.deletePlan).toMatchObject({
      activeDescendantCount: 1,
      runningAgentIds: [groupChild.id],
    });
    expect(await commit(active)).toMatchObject({
      agentIds: [groupChild.id, groupParent.id],
      workspaceIds: [group.id],
      error: null,
    });
    expect(onInterrupt).toHaveBeenCalledTimes(1);
    expect(await client.fetchAgent({ agentId: groupParent.id })).toBeNull();
    expect(await client.fetchAgent({ agentId: groupChild.id })).toBeNull();
    expect(await client.fetchAgent({ agentId: detached.id })).not.toBeNull();
    expect(await readFile(code, "utf8")).toBe("protected source");
    expect(await readFile(outside, "utf8")).toBe("shared data");
    expect(await readFile(linked, "utf8")).toBe("shared data");
    expect((await stat(linked)).ino).toBe((await stat(outside)).ino);
    expect(await readlink(symlinked)).toBe(outside);
    expect(await readFile(unique, "utf8")).toBe("owned output");

    const individual = await create(survivor);
    const individualChild = await create(survivor, individual.id);
    const individualPreview = await client.prepareAgentRecordDeletion(individual.id, survivor.id);
    expect(individualPreview).toMatchObject({
      error: null,
      plan: { agentIds: [individualChild.id, individual.id], activeDescendantCount: 0 },
    });
    expect(
      await client.cascadeDeleteAgentRecord(individual.id, individualPreview.plan!.token),
    ).toMatchObject({
      error: null,
      agentIds: [individualChild.id, individual.id],
    });
    expect(await client.fetchAgent({ agentId: individual.id })).toBeNull();
    expect(await client.fetchAgent({ agentId: individualChild.id })).toBeNull();
    expect(await client.fetchAgent({ agentId: detached.id })).not.toBeNull();
    expect(await readFile(unique, "utf8")).toBe("owned output");
  } finally {
    releaseTurn();
    await ctx.cleanup();
  }
}, 30_000);

test("real websocket returns partial grouped affected IDs and does not hide the surviving parent", async () => {
  const ctx = await createDaemonTestContext({ mcpEnabled: false });
  try {
    const { client, daemon } = ctx;
    const result = await client.createWorkspace({
      source: { kind: "directory", path: daemon.staticDir },
    });
    if (!result.workspace) throw Error(result.error ?? "Missing workspace fixture");
    const workspaceId = result.workspace.id;
    const parent = await client.createAgent({
      provider: "codex",
      cwd: daemon.staticDir,
      workspaceId,
    });
    const child = await client.createAgent({
      provider: "codex",
      cwd: daemon.staticDir,
      workspaceId,
      labels: { [PARENT_AGENT_ID_LABEL]: parent.id },
    });
    const plan = await client.inspectWorkspaceSessionDeletion(workspaceId, undefined, {
      cascadeRecordsOnly: true,
    });
    if (!plan.deletePlan) throw Error(plan.error ?? "Missing exact deletion plan");
    const manager = daemon.daemon.agentManager;
    const state = manager.deleteAgentState.bind(manager);
    const inject = vi.spyOn(manager, "deleteAgentState").mockImplementation(async (id) => {
      if (id === parent.id) throw Error("synthetic parent timeline I/O failure");
      await state(id);
    });
    try {
      expect(
        await client.deleteWorkspaceSessions(
          workspaceId,
          plan.agentIds,
          plan.workspaceIds,
          false,
          undefined,
          {
            deletePlanToken: plan.deletePlan.token,
          },
        ),
      ).toMatchObject({
        agentIds: [child.id],
        error: expect.stringContaining("partially completed"),
      });
    } finally {
      inject.mockRestore();
    }
    expect(await client.fetchAgent({ agentId: child.id })).toBeNull();
    expect(await client.fetchAgent({ agentId: parent.id })).not.toBeNull();
    const inspectAgain = await client.inspectWorkspaceSessionDeletion(workspaceId, undefined, {
      cascadeRecordsOnly: true,
    });
    expect(inspectAgain).toMatchObject({
      agentIds: [parent.id],
      workspaceIds: [workspaceId],
      error: null,
    });
  } finally {
    await ctx.cleanup();
  }
}, 30_000);
