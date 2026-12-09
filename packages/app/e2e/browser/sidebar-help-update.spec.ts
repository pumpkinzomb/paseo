import { expect, test, type Page } from "../support/fixtures";
import { gotoAppShell, openSettings } from "../support/helpers/app";
import { declineExternalConnectionsInFixture } from "../support/helpers/decline-external-connections";
import { addOfflineHostAndReload } from "../support/helpers/hosts";
import { getServerId } from "../support/helpers/server-id";
import { openSettingsSection } from "../support/helpers/settings";

interface UpdateProbe {
  checks: number;
  confirms: number;
  installs: number;
}
const REMOTE_SERVER = "srv_sidebar_help_remote";

async function setupAppUpdate(
  page: Page,
  options: { available: boolean; ready?: boolean; localHost?: boolean },
) {
  await page.addInitScript(
    ({ localServerId, available, ready }) => {
      const probe: UpdateProbe = { checks: 0, confirms: 0, installs: 0 };
      Object.defineProperty(window, "sidebarUpdateProbe", { value: probe });
      window.paseoDesktop = {
        platform: "linux",
        invoke: async (command: string) => {
          if (command === "desktop_daemon_status") {
            return { serverId: localServerId, status: "running", desktopManaged: true };
          }
          if (command === "get_cli_install_status") return { installed: false };
          if (command === "desktop_daemon_logs") return {};
          if (command === "get_desktop_settings") return { updates: { mode: "notify" } };
          if (command === "check_app_update") {
            probe.checks++;
            return {
              hasUpdate: available && probe.installs === 0,
              readyToInstall: available && ready && probe.installs === 0,
              downloading: false,
              latestVersion: "9.0.0",
            };
          }
          if (command === "install_app_update") {
            probe.installs++;
            return { installed: true, version: "9.0.0", message: "Test update installed" };
          }
          return null;
        },
        dialog: { ask: async () => ++probe.confirms > 1 },
        getPendingOpenProject: async () => null,
        events: { on: async () => () => undefined },
      } as typeof window.paseoDesktop;
    },
    {
      available: options.available,
      ready: options.ready ?? true,
      localServerId: options.localHost === false ? "" : getServerId(),
    },
  );

  await declineExternalConnectionsInFixture(page);
  await gotoAppShell(page);
}

function readProbe(page: Page): Promise<UpdateProbe> {
  return page.evaluate(() => Reflect.get(window, "sidebarUpdateProbe"));
}

test("offers a ready update only next to the local host and uses the app updater", async ({
  page,
}) => {
  await setupAppUpdate(page, { available: true });
  await addOfflineHostAndReload(page, { serverId: REMOTE_SERVER, label: "Remote host" });

  const trigger = page.getByTestId("sidebar-help");
  const action = page.getByTestId("sidebar-help-local-update");
  await trigger.click();
  await expect(action).toBeVisible();
  await expect(page.getByTestId(`sidebar-help-host-version-${getServerId()}`)).toContainText(
    "Update",
  );
  await expect(page.getByTestId(`sidebar-help-host-version-${REMOTE_SERVER}`)).not.toContainText(
    "Update",
  );
  await expect(page.getByTestId("sidebar-help-version")).not.toContainText("Update");
  const checks = (await readProbe(page)).checks;

  await action.click();
  await expect.poll(async () => (await readProbe(page)).confirms).toBe(1);
  expect((await readProbe(page)).installs).toBe(0);

  await trigger.click();
  // The inline action remains reachable and activatable by keyboard.
  await page.getByTestId("sidebar-help-menu").focus();
  await page.keyboard.press("Tab");
  await expect(action).toBeFocused();
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await readProbe(page)).installs).toBe(1);
  expect((await readProbe(page)).checks).toBe(checks);

  await trigger.click();
  await expect(action).toHaveCount(0);
});

test("Settings still exposes the existing install action", async ({ page }) => {
  await setupAppUpdate(page, { available: true });
  await openSettings(page);
  await openSettingsSection(page, "about");
  await expect(page.getByRole("button", { name: "Update to v9.0.0" })).toBeEnabled();
});

for (const [label, options] of [
  ["no available update", { available: false }],
  ["an update not ready to install", { available: true, ready: false }],
  ["no known local host", { available: true, localHost: false }],
] as const) {
  test(`does not show the sidebar action with ${label}`, async ({ page }) => {
    await setupAppUpdate(page, options);
    await expect.poll(async () => (await readProbe(page)).checks).toBeGreaterThan(0);
    await page.getByTestId("sidebar-help").click();
    await expect(page.getByTestId("sidebar-help-menu")).toBeVisible();
    await expect(page.getByTestId("sidebar-help-local-update")).toHaveCount(0);
  });
}
