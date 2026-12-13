import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import type { DispatchOutcome } from "./coordinator.js";
import { serializePaseoToolInputParameters } from "../agent/tools/paseo-tool-serialization.js";
import {
  localWorkflowInputSchema,
  localWorkflowToolSchema,
  runLocalWorkflowTool,
} from "./local-workflow-tools.js";

test("native provider schema exposes the operation selector and plan fields", () => {
  const schema = serializePaseoToolInputParameters({
    name: "manage_local_workflow",
    description: "Coordinate opt-in worker plans",
    inputSchema: localWorkflowToolSchema,
    async handler() {
      return { content: [] };
    },
  });
  expect(schema).toHaveProperty("properties.request");
  expect(JSON.stringify(schema)).toContain('"advance"');
  expect(JSON.stringify(schema)).toContain('"dependsOn"');
});

test("planning does not start existing agents; explicit acceptance dispatches only the dependent step", async () => {
  const paseoHome = await mkdtemp(join(tmpdir(), "paseo-workflow-tool-"));
  try {
    const origin = { ownerAgentId: "lead", workspaceId: "ws", projectId: "project" };
    const launch = vi.fn(
      async ({ title }: { title: string }): Promise<DispatchOutcome> => ({
        state: "running",
        serverId: "host",
        agentId: title,
      }),
    );
    const deps = {
      paseoHome,
      serverId: "host",
      resolveScope: async () => origin,
      launch,
      lookup: vi.fn(async () => null),
      workerState: vi.fn(async () => "idle" as const),
    };
    const invoke = (input: unknown) =>
      runLocalWorkflowTool(deps, localWorkflowInputSchema.parse(input), {});
    const plan = await invoke({
      action: "plan",
      maxConcurrent: 2,
      nodes: [
        { id: "a", worker: { provider: "codex/model", title: "A", prompt: "Research" } },
        {
          id: "b",
          dependsOn: ["a"],
          worker: { provider: "codex/model", title: "B", prompt: "Synthesize" },
        },
      ],
    });
    const { workflowId } = plan.structuredContent as { workflowId: string };
    expect(launch).not.toHaveBeenCalled();
    const advance = await invoke({ action: "advance", workflowId });
    expect(launch).toHaveBeenCalledTimes(1);
    const { nodes } = advance.structuredContent as { nodes: { launchKey: string }[] };
    const approval = {
      action: "accept",
      workflowId,
      nodeId: "a",
      launchKey: nodes[0]?.launchKey,
      review: "A verified result",
    };
    await expect(
      runLocalWorkflowTool(
        { ...deps, resolveScope: async () => ({ ...origin, ownerAgentId: "other" }) },
        localWorkflowInputSchema.parse(approval),
        {},
      ),
    ).rejects.toThrow("not found");
    expect(launch).toHaveBeenCalledTimes(1);

    await invoke({ action: "pause", workflowId });
    await invoke(approval);
    expect(launch).toHaveBeenCalledTimes(1);
    await invoke({ action: "resume", workflowId });
    expect(launch).toHaveBeenCalledTimes(1);
    await invoke({ action: "advance", workflowId });
    expect(launch).toHaveBeenCalledTimes(2);
    expect(launch).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: "B", prompt: expect.stringContaining("A verified result") }),
      expect.any(String),
      {},
    );
  } finally {
    await rm(paseoHome, { force: true, recursive: true });
  }
});

test("abandon cannot race a launch that is still in flight", async () => {
  const paseoHome = await mkdtemp(join(tmpdir(), "paseo-workflow-inflight-"));
  let finish!: () => void;
  let started!: (key: string) => void;
  const launched = new Promise<string>((resolve) => {
    started = resolve;
  });
  const barrier = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let advance: ReturnType<typeof runLocalWorkflowTool> | undefined;
  try {
    const deps = {
      paseoHome,
      serverId: "host",
      resolveScope: async () => ({ ownerAgentId: "lead", workspaceId: "ws", projectId: "proj" }),
      async launch(_worker: unknown, launchKey: string): Promise<DispatchOutcome> {
        started(launchKey);
        await barrier;
        return { state: "unknown" };
      },
      lookup: vi.fn(async () => null),
      workerState: vi.fn(async () => "other" as const),
    };
    const call = (input: unknown) =>
      runLocalWorkflowTool(deps, localWorkflowInputSchema.parse(input), {});
    const result = await call({
      action: "plan",
      maxConcurrent: 1,
      nodes: [{ id: "a", worker: { title: "A", provider: "codex/model", prompt: "Task" } }],
    });
    const { workflowId } = result.structuredContent as { workflowId: string };
    advance = call({ action: "advance", workflowId });
    const launchKey = await launched;
    const abandon = {
      action: "abandon_uncertain",
      workflowId,
      nodeId: "a",
      launchKey,
      reason: "Lost response",
    };
    await expect(call(abandon)).rejects.toThrow("still in flight");
    finish();
    await advance;
    await expect(call(abandon)).resolves.toMatchObject({
      structuredContent: { nodes: [{ id: "a", state: "blocked" }] },
    });
  } finally {
    finish();
    await advance?.catch(() => undefined);
    await rm(paseoHome, { force: true, recursive: true });
  }
});
