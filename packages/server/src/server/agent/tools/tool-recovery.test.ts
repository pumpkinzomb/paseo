import { expect, it, vi } from "vitest";
import { recoverTool } from "./tool-recovery.js";
const offline = () => Object.assign(new Error("disconnected"), { code: "ECONNRESET" });
it.each(["list_hosts", "list_agents", "get_agent_status"])(
  "repairs one transient %s read",
  async (name) => {
    const run = vi.fn().mockRejectedValueOnce(offline()).mockResolvedValue({ content: [] });
    expect(await recoverTool(name, run)).toEqual({ content: [] });
    expect(run).toHaveBeenCalledTimes(2);
  },
);
it.each([
  "send_agent_prompt",
  "external_agent",
  "complete_task",
  "run_reviewed_workspace_command",
  "create_agent",
])("never replays %s after a lost reply", async (name) => {
  const run = vi.fn().mockRejectedValue(offline());
  await expect(recoverTool(name, run)).rejects.toMatchObject({ code: "ECONNRESET" });
  expect(run).toHaveBeenCalledTimes(1);
});
it("bounds persistent network failures", async () => {
  const run = vi
    .fn()
    .mockResolvedValue({ isError: true, content: [], structuredContent: { code: "ETIMEDOUT" } });
  expect(await recoverTool("list_agents", run)).toMatchObject({
    structuredContent: { code: "ETIMEDOUT", recovery: expect.stringContaining("reachability") },
  });
  expect(run).toHaveBeenCalledTimes(2);
});
it("never retries denials or cancellation", async () => {
  const run = vi
    .fn()
    .mockRejectedValue(Object.assign(Error("permission denied"), { code: "ECONNRESET" }));
  await expect(recoverTool("list_agents", run)).rejects.toThrow("permission denied");
  expect(run).toHaveBeenCalledTimes(1);
  const ctrl = new AbortController();
  const read = vi.fn().mockRejectedValue(offline());
  const pending = recoverTool("list_hosts", read, ctrl.signal);
  ctrl.abort();
  await expect(pending).rejects.toThrow();
  expect(read).toHaveBeenCalledTimes(1);
});
it("keeps scope error and gives a repair path", async () => {
  const result = await recoverTool("ensure_task_dependencies", async () => ({
    isError: true,
    content: [],
    structuredContent: { error: "task_scope_unavailable" },
  }));
  expect(result).toMatchObject({
    structuredContent: {
      error: "task_scope_unavailable",
      recovery: expect.stringContaining("list_workspaces"),
    },
  });
});
