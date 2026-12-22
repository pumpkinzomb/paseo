import {
  personalHome,
  personalSite,
  type PersonalProvider,
} from "@getpaseo/protocol/personal-chat";
import { isAgentBrowserId } from "@getpaseo/protocol/browser-automation/rpc-schemas";
import { readPin } from "@/default-assistant/coordinator-pin";
import { navigateAssistantConversation } from "@/default-assistant/conversation-navigation";
import { planAssistantConversationNavigation } from "@/default-assistant/conversation-navigation-plan";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";
import {
  createWorkspaceBrowser,
  getBrowserRecord,
  waitForBrowserHydration,
} from "../browser/store";
import {
  showBrowserBeside,
  revealExistingWorkspaceBrowserPage,
} from "../browser/workspace-navigation";

export async function openPersonalChat(provider: PersonalProvider) {
  const pin = await readPin();
  if (!pin) return "noCoordinator";
  const { agentId, serverId } = pin;
  const runtime = getHostRuntimeStore();
  const client = runtime.getClient(serverId);
  if (!client) return "noCoordinator";
  const { conversation, error } = await client.getDefaultAssistantConversation({ agentId });
  if (
    error ||
    !conversation ||
    conversation.archivedAt ||
    !conversation.segments.some((s) => s.agentId === agentId)
  )
    return "noCoordinator";
  const { workspaceId } = planAssistantConversationNavigation(conversation);
  if (!workspaceId) return "noCoordinator";
  const workspaceKey = buildWorkspaceTabPersistenceKey({ serverId, workspaceId });
  if (!workspaceKey) return "noCoordinator";
  await waitForBrowserHydration();
  const current = await readPin();
  if (
    current?.agentId !== agentId ||
    current.serverId !== serverId ||
    runtime.getClient(serverId) !== client
  )
    return "noCoordinator";
  navigateAssistantConversation({ serverId, conversation });
  return revealPersonalChat(workspaceKey, provider);
}
function revealPersonalChat(workspaceKey: string, provider: PersonalProvider) {
  const layout = useWorkspaceLayoutStore.getState();
  const initialUrl = personalHome[provider];
  for (const { target } of layout.getWorkspaceTabs(workspaceKey)) {
    if (target.kind !== "browser" || isAgentBrowserId(target.browserId)) continue;
    const record = getBrowserRecord(target.browserId);
    if (!record || record.agentScopeKey || record.routingMode === "host") continue;
    if (
      (record.url === initialUrl || personalSite(record.url) === provider) &&
      revealExistingWorkspaceBrowserPage(workspaceKey, target.browserId)
    )
      return "opened" as const;
  }
  const { browserId } = createWorkspaceBrowser({ initialUrl, routingMode: "local" });
  if (!showBrowserBeside(workspaceKey, browserId))
    layout.openTab({ workspaceKey, target: { kind: "browser", browserId }, intent: "reveal" });
  return "opened" as const;
}
