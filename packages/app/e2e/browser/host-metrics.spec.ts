import { expect, test } from "../support/fixtures";
import { openSettings } from "../support/helpers/app";
import { daemonWsRoutePattern, getE2EDaemonPort } from "../support/helpers/daemon-port";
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
    await openHostSection(page, primary, "daemon");
    const panel = page.getByTestId("host-metrics-section");
    await expect(panel.getByTestId("host-metrics-live")).toBeVisible();
    await expect(panel).toContainText("CPU usage");
    await expect(panel).toContainText("Memory pressure");
    await expect(panel).toContainText("System disk free");
    await expect(panel).toContainText("Running Leads");

    await selectSettingsHost(page, secondary.serverId);
    await openHostSection(page, secondary.serverId, "daemon");
    await expect(panel.getByTestId("host-metrics-live")).toBeVisible();

    await secondary.close();
    await expect(panel.getByTestId("host-metrics-stale")).toBeVisible();
    await expect(panel).toContainText("Not connected");
    await expect(panel).toContainText("System disk free");

    await selectSettingsHost(page, primary);
    await openHostSection(page, primary, "daemon");
    await expect(panel.getByTestId("host-metrics-live")).toBeVisible();
  } finally {
    await secondary.close();
  }
});

test("an online daemon without the metrics capability stays connected and prompts for update", async ({
  page,
}) => {
  let legacyHandshakes = 0;
  let metricRequests = 0;
  await page.routeWebSocket(daemonWsRoutePattern(), (client) => {
    const server = client.connectToServer();
    client.onMessage((frame) => {
      if (
        typeof frame === "string" &&
        JSON.parse(frame).message?.type === "daemon.get_host_metrics.request"
      ) {
        metricRequests++;
      }
      server.send(frame);
    });
    server.onMessage((frame) => {
      if (typeof frame !== "string") return client.send(frame);
      const envelope = JSON.parse(frame);
      if (envelope.type === "session" && envelope.message?.payload?.status === "server_info") {
        delete envelope.message.payload.features?.hostMetrics;
        legacyHandshakes++;
        client.send(JSON.stringify(envelope));
        return;
      }
      client.send(frame);
    });
  });
  await page.goto("/");
  await openSettings(page);
  await openHostSection(page, getServerId(), "daemon");
  const panel = page.getByTestId("host-metrics-section");
  await expect(panel).toContainText("Update this host to view metrics.");
  await expect(panel).not.toContainText("Not connected");
  await expect(panel.getByTestId("host-metrics-stale")).toHaveCount(0);
  await expect.poll(() => legacyHandshakes).toBeGreaterThan(0);
  expect(metricRequests).toBe(0);
});
