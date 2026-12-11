import type { Page } from "@playwright/test";

/** These fixtures don't test or authorize Google connections. Decline only their
 * isolated host's unrelated built-in plugin rather than bypassing all consent. */
export async function declineExternalConnectionsInFixture(page: Page): Promise<void> {
  const pluginId = page
    .getByTestId("plugin-execution-approval-plugin")
    .filter({ hasText: /^external-connections$/ });
  const consent = page
    .getByRole("dialog")
    .or(page.getByRole("slider", { name: "Bottom Sheet", exact: true }))
    .filter({ has: pluginId });
  await page.addLocatorHandler(
    consent,
    async (dialog) => {
      const hostLabel = (
        await dialog.getByTestId("plugin-execution-approval-host").innerText()
      ).trim();
      const originalPrompt = consent.filter({
        has: page
          .getByTestId("plugin-execution-approval-host")
          .and(page.getByText(hostLabel, { exact: true })),
      });
      await dialog.getByTestId("plugin-execution-approval-decline").click();
      // The next connected host may request the same plugin immediately. Wait for
      // this exact host, not for the shared approval sheet to disappear.
      await originalPrompt.waitFor({ state: "hidden" });
    },
    { noWaitAfter: true },
  );
}
