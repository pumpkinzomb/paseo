import { expect, test } from "../support/fixtures";
import { openSettings } from "../support/helpers/app";
import { getE2EDaemonPort } from "../support/helpers/daemon-port";
import { TEST_HOST_LABEL } from "../support/helpers/daemon-registry";
import { startIsolatedHostDaemon } from "../support/helpers/isolated-host-daemon";
import { getServerId } from "../support/helpers/server-id";
import {
  openHostSection,
  seedSavedSettingsHosts,
  selectSettingsHost,
} from "../support/helpers/settings";

test("shows separate host metrics and marks the last sample after the selected host disconnects", async ({
  page,
}) => {
  const primary = getServerId();
  const secondary = await startIsolatedHostDaemon("srv_e2e_host_metrics");
  try {
    await seedSavedSettingsHosts(page, [
      { serverId: primary, label: TEST_HOST_LABEL, endpoint: `127.0.0.1:${getE2EDaemonPort()}` },
      { serverId: secondary.serverId, label: "Secondary", endpoint: `127.0.0.1:${secondary.port}` },
    ]);
    await page.reload();
    await openSettings(page);
    await selectSettingsHost(page, primary);
    await openHostSection(page, primary, "host");
    const panel = page.getByTestId("host-metrics-section");
    await expect(panel.getByTestId("host-metrics-live")).toBeVisible();
    await expect(panel).toContainText("CPU usage");
    await expect(panel).toContainText("Memory pressure");
    await expect(panel).toContainText("System disk free");
    await expect(panel).toContainText("Running Leads");

    await selectSettingsHost(page, secondary.serverId);
    await openHostSection(page, secondary.serverId, "host");
    await expect(panel.getByTestId("host-metrics-live")).toBeVisible();

    await secondary.close();
    await expect(panel.getByTestId("host-metrics-stale")).toBeVisible();
    await expect(panel).toContainText("Not connected");
    await expect(panel).toContainText("System disk free");

    await selectSettingsHost(page, primary);
    await openHostSection(page, primary, "host");
    await expect(panel.getByTestId("host-metrics-live")).toBeVisible();
  } finally {
    await secondary.close();
  }
});
