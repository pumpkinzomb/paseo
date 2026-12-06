import type { Page } from "@playwright/test";

/** These fixtures don't test or authorize Google connections. Decline only their
 * isolated host's unrelated built-in plugin rather than bypassing all consent. */
export async function declineExternalConnectionsInFixture(page: Page): Promise<void> {
  const consent = page.getByRole("dialog").filter({
    hasText: "Allow plugin in this app?",
  }).filter({ hasText: "external-connections" });
  await page.addLocatorHandler(consent, async (dialog) => {
    await dialog.getByRole("button", { name: "Don't allow", exact: true }).click();
  });
}
