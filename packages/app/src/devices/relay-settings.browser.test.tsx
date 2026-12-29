import { page } from "vitest/browser";
import React from "react";
import { test, expect, vi, afterEach } from "vitest";
import { render, cleanup, fireEvent } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { i18n } from "@/i18n/i18next";
import { SettingsCard } from "@/components/settings";
import { RelaySettings } from "./relay-settings";

const mock = vi.hoisted(() => ({ confirm: vi.fn(), set: vi.fn(), status: vi.fn() }));
vi.mock("./use-relay-host", () => ({
  useRelayHost: (serverId: string) => ({
    supported: serverId === "new",
    online: true,
    client: { getDaemonStatus: mock.status, setRelayConfig: mock.set },
    confirmDialog: mock.confirm,
  }),
}));
const relay = {
  enabled: true,
  endpoint: "relay.example.test:443",
  publicEndpoint: "relay.example.test:443",
  useTls: true,
  publicUseTls: true,
  state: "connected",
  connectedClientCount: 2,
  disconnectsCurrentConnection: true,
};
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
function mount(serverId: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const open = vi.fn();
  const ui = render(
    <CoreRegistriesProvider>
      <QueryClientProvider client={client}>
        <SettingsCard>
          <RelaySettings serverId={serverId} openPairing={open} />
        </SettingsCard>
      </QueryClientProvider>
    </CoreRegistriesProvider>,
  );
  return { ui, open };
}
test("older hosts keep QR pairing and never receive the new control RPC", async () => {
  const { open } = mount("old");
  await page.getByTestId("devices-relay").click();
  expect(open).toHaveBeenCalledOnce();
  expect(mock.status).not.toHaveBeenCalled();
  expect(mock.set).not.toHaveBeenCalled();
});
test.each([true, false])(
  "uses the host preflight count and respects the disconnect decision %s",
  async (accepted) => {
    mock.status.mockResolvedValue({ relay });
    mock.set
      .mockResolvedValueOnce({ confirmationRequired: true, disconnectedSessionCount: 0, relay })
      .mockResolvedValue({ confirmationRequired: false, relay: { ...relay, enabled: false } });
    mock.confirm.mockResolvedValue(accepted);
    const { ui } = mount("new");
    fireEvent.click(await ui.findByRole("switch"));
    await expect.poll(() => mock.confirm.mock.calls.length).toBe(1);
    expect(mock.confirm.mock.calls[0]![0].message).toContain(
      i18n.t("devices.relay.server.deviceCount", { count: 2 }),
    );
    expect(mock.set.mock.calls[0]![0]).toEqual({ enabled: false, confirmed: false });
    expect(mock.set).toHaveBeenCalledTimes(accepted ? 2 : 1);
    if (accepted) expect(mock.set.mock.calls[1]![0]).toEqual({ enabled: false, confirmed: true });
  },
);
