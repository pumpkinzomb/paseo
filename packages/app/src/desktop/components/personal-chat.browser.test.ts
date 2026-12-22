import { it, expect, vi, beforeEach } from "vitest";
import { openPersonalChat } from "./personal-chat";
const m = vi.hoisted(() => ({
  pin: vi.fn(),
  navigate: vi.fn(),
  lookup: vi.fn(),
  record: vi.fn(),
  create: vi.fn(),
  reveal: vi.fn(),
  beside: vi.fn(),
  tabs: vi.fn(),
  openTab: vi.fn(),
}));
vi.mock("@/default-assistant/coordinator-pin", () => ({ readPin: m.pin }));
vi.mock("@/default-assistant/conversation-navigation", () => ({
  navigateAssistantConversation: m.navigate,
}));
vi.mock("@/runtime/host-runtime", () => {
  const client = { getDefaultAssistantConversation: m.lookup };
  return { getHostRuntimeStore: () => ({ getClient: () => client }) };
});
vi.mock("@/stores/workspace-layout-store", () => ({
  useWorkspaceLayoutStore: { getState: () => ({ getWorkspaceTabs: m.tabs, openTab: m.openTab }) },
}));
vi.mock("@/workspace-tabs/model", () => ({
  buildWorkspaceTabPersistenceKey: ({
    serverId,
    workspaceId,
  }: {
    serverId: string;
    workspaceId: string;
  }) => serverId + "/" + workspaceId,
}));
vi.mock("../browser/store", () => ({
  createWorkspaceBrowser: m.create,
  getBrowserRecord: m.record,
  waitForBrowserHydration: async () => {},
}));
vi.mock("../browser/workspace-navigation", () => ({
  showBrowserBeside: m.beside,
  revealExistingWorkspaceBrowserPage: m.reveal,
}));
beforeEach(() => {
  vi.resetAllMocks();
  m.pin.mockResolvedValue({ serverId: "local", agentId: "a" });
  m.lookup.mockResolvedValue({
    conversation: {
      segments: [
        { agentId: "a", workspaceId: "w" },
        { agentId: "b", workspaceId: "w" },
      ],
      activeAgentId: "b",
    },
  });
  m.create.mockReturnValue({ browserId: "new" });
  m.tabs.mockReturnValue([]);
  m.beside.mockReturnValue(true);
});
it.each([
  ["dot", "https://chatgpt.com/dots/home"],
  ["duet", "https://claude.ai/duet"],
] as const)("opens %s locally alongside the coordinator", async (provider, initialUrl) => {
  expect(await openPersonalChat(provider)).toBe("opened");
  expect(m.create).toHaveBeenCalledWith({ initialUrl, routingMode: "local" });
  expect(m.beside).toHaveBeenCalledWith("local/w", "new");
  expect(m.openTab).not.toHaveBeenCalled();
});
it("reuses only a matching shared tab", async () => {
  m.tabs.mockReturnValue(
    ["private", "other", "existing"].map((browserId) => ({
      target: { kind: "browser", browserId },
    })),
  );
  m.record
    .mockReturnValueOnce({ url: "https://claude.ai/duet", agentScopeKey: "hidden" })
    .mockReturnValueOnce({ url: "https://chatgpt.com/dots/home" })
    .mockReturnValueOnce({ url: "https://claude.ai/duet/chan_12345678" });
  m.reveal.mockReturnValue(true);
  expect(await openPersonalChat("duet")).toBe("opened");
  expect(m.reveal).toHaveBeenCalledWith("local/w", "existing");
  expect(m.create).not.toHaveBeenCalled();
});
it("stops before navigation if coordinator changes while opening", async () => {
  m.pin
    .mockResolvedValueOnce({ serverId: "local", agentId: "a" })
    .mockResolvedValueOnce({ serverId: "other", agentId: "a" });
  expect(await openPersonalChat("dot")).toBe("noCoordinator");
  expect(m.navigate).not.toHaveBeenCalled();
  expect(m.create).not.toHaveBeenCalled();
});
