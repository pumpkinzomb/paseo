import { test, expect } from "../support/fixtures";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";

test("outgoing message rounds the body without rounding away the top-right tail", async ({ page }) => {
  const prompt = "Outgoing bubble corner fixture";
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "outgoing-bubble-corners-",
    title: "Outgoing bubble corners",
    initialPrompt: prompt,
  });

  try {
    await agent.client.waitForFinish(agent.agentId, 15_000);
    await openAgentRoute(page, { workspaceId: agent.workspaceId, agentId: agent.agentId });
    const bubble = page.getByTestId("user-message-bubble").filter({ hasText: prompt });
    await expect(bubble).toBeVisible();
    await expect(bubble).toHaveCSS("border-top-left-radius", "20px");
    await expect(bubble).toHaveCSS("border-bottom-left-radius", "20px");
    await expect(bubble).toHaveCSS("border-bottom-right-radius", "20px");
    await expect(bubble).toHaveCSS("border-top-right-radius", "2px");
  } finally {
    await agent.cleanup();
  }
});
