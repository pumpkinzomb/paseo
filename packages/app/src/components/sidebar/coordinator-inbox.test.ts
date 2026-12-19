import { expect, it, vi } from "vitest";
import { readInbox, changeInbox, resolveCoordinator } from "./coordinator-inbox";
const anchor = "3db61e11-b7f3-4425-a184-217490745d50";
const agentId = "73420593-10e2-4d84-80e9-c029b00cb2a1";
const wake = {
  digest: null,
  urgentLabel: "Important",
  reviewNew: false,
  uncertain: true,
  recommendations: { topics: ["Neko"], muted: ["Sales"] },
};
const grant = { agentId, pending: 2, gap: false, wake };
function fixture() {
  const rpc = vi.fn(async (_plugin: string, method: string, _input: unknown): Promise<unknown> => {
    if (method === "google.gmail.access")
      return { state: "watching", grants: [{ ...grant, agentId: anchor }, grant] };
    if (method === "google.gmail.diagnose")
      return { stage: "ready", route: "paseo-tool", verification: "not-run" };
    if (method === "google.gmail.change") return { grants: [grant] };
    throw Error(method);
  });
  const client = {
    invokePluginRpc: rpc,
    getDefaultAssistantConversation: vi.fn().mockResolvedValue({
      conversation: { activeAgentId: agentId, segments: [{ agentId: anchor }, { agentId }] },
    }),
  };
  return { client, rpc };
}
it("reads only connector state and never probes the inbox when displaying the brief", async () => {
  const { client, rpc } = fixture();
  const current = await resolveCoordinator(client, anchor);
  const data = await readInbox(client, current.activeAgentId);
  expect(data.grant).toEqual(grant);
  expect(rpc.mock.calls).toEqual([
    ["external-connections", "google.gmail.access", {}],
    ["external-connections", "google.gmail.diagnose", { agentId, verify: false }],
  ]);
});
it("enables a local morning digest without widening the existing label filter or dropping interests", async () => {
  const { client, rpc } = fixture();
  await changeInbox(client, anchor, await readInbox(client, agentId), "digest", "Asia/Seoul");
  expect(rpc).toHaveBeenLastCalledWith("external-connections", "google.gmail.change", {
    agentId,
    allowed: true,
    wake: {
      digest: { time: "09:00", timezone: "Asia/Seoul" },
      urgentLabel: "Important",
      reviewNew: false,
      recommendations: wake.recommendations,
    },
  });
});
it("keeps grant and scheduling separate", async () => {
  const { client, rpc } = fixture();
  rpc.mockImplementation(async (_, method) =>
    method === "google.gmail.diagnose"
      ? { stage: "agent-not-granted", route: "none", verification: "not-run" }
      : { state: "inactive", grants: [] },
  );
  await changeInbox(client, anchor, await readInbox(client, agentId), "allow", "UTC");
  expect(rpc).toHaveBeenLastCalledWith("external-connections", "google.gmail.change", {
    agentId,
    allowed: true,
  });
});
it("rejects stale or archived coordinator settings", async () => {
  const { client, rpc } = fixture();
  const data = await readInbox(client, agentId);
  client.getDefaultAssistantConversation.mockResolvedValue({
    conversation: { activeAgentId: anchor, segments: [{ agentId: anchor }] },
  });
  await expect(changeInbox(client, anchor, data, "urgent", "UTC")).rejects.toThrow("changed");
  client.getDefaultAssistantConversation.mockResolvedValue({
    conversation: {
      archivedAt: "now",
      activeAgentId: agentId,
      segments: [{ agentId: anchor }, { agentId }],
    },
  });
  await expect(changeInbox(client, anchor, data, "allow", "UTC")).rejects.toThrow("unavailable");
  expect(rpc).toHaveBeenCalledTimes(2);
});
it("never overwrites an externally edited schedule", async () => {
  const { client, rpc } = fixture();
  const data = await readInbox(client, agentId);
  rpc.mockResolvedValueOnce({
    state: "watching",
    grants: [{ ...grant, wake: { ...wake, digest: { time: "08:30", timezone: "UTC" } } }],
  });
  await expect(changeInbox(client, anchor, data, "urgent", "UTC")).rejects.toThrow(
    "settings changed",
  );
  expect(rpc.mock.calls.some(([, method]) => method === "google.gmail.change")).toBe(false);
});
