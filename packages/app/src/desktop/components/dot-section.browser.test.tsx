import { cleanup, render, screen, fireEvent } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nextProvider } from "react-i18next";
import { i18n } from "@/i18n/i18next";
import { DotSection } from "./dot-section";
const provider = vi.hoisted(() => vi.fn());
const bridge = vi.hoisted(() => vi.fn());
vi.mock("@/desktop/host", async (original) => ({
  ...(await original<typeof import("@/desktop/host")>()),
  isElectronRuntimeMac: () => true,
  getDesktopHost: () => ({ platform: "darwin", macControl: provider, dotLink: bridge }),
}));
afterEach(() => {
  cleanup();
  bridge.mockReset();
});
it("keeps the key hidden and distinguishes a reachable tunnel from a Dot subscription", async () => {
  const lang = i18n.language;
  try {
    await i18n.changeLanguage("ko");
    provider.mockResolvedValue({ duet: "minimized" });
    bridge.mockResolvedValue("off");
    render(
      <I18nextProvider i18n={i18n}>
        <DotSection />
      </I18nextProvider>,
    );
    for (const name of ["OpenAI", "Anthropic", "ChatGPT Dot", "Claude Duet"])
      await screen.findByText(name);
    expect(screen.queryByText("Muse")).toBeNull();
    expect(screen.queryByText("Codex")).toBeNull();
    await screen.findByText(i18n.t("dotLink.minimized"));
    expect(provider).toHaveBeenCalledWith("duet");
    provider.mockResolvedValue({ duet: "missing" });
    fireEvent.click(screen.getByText(i18n.t("dotLink.check")));
    await screen.findByText(i18n.t("dotLink.missing"));
    const field = await screen.findByLabelText("OpenAI Tunnels API key");
    expect(field.getAttribute("type")).toBe("password");
    fireEvent.change(screen.getByLabelText("Tunnel ID"), {
      target: { value: "tunnel_0123456789abcdef" },
    });
    fireEvent.change(field, { target: { value: "sk-test-no-credential-01234567890" } });
    bridge.mockResolvedValue("online");
    fireEvent.click(screen.getByText(i18n.t("dotLink.connect")));
    await screen.findByText(i18n.t("dotLink.online"));
    expect(screen.queryByText(i18n.t("dotLink.paired"))).toBeNull();
    expect(screen.queryByLabelText("OpenAI Tunnels API key")).toBeNull();
    bridge.mockResolvedValue("off");
    fireEvent.click(screen.getByText(i18n.t("dotLink.remove")));
    expect(
      ((await screen.findByLabelText("OpenAI Tunnels API key")) as HTMLInputElement).value,
    ).toBe("");
  } finally {
    await i18n.changeLanguage(lang);
  }
});
