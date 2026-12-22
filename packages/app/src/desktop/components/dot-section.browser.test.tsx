import { page } from "vitest/browser";
import { cleanup, render, screen, fireEvent } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nextProvider } from "react-i18next";
import { i18n } from "@/i18n/i18next";
import { DotSection } from "./dot-section";
const openChat = vi.hoisted(() => vi.fn());
vi.mock("./personal-chat", () => ({ openPersonalChat: openChat }));
const provider = vi.hoisted(() => vi.fn());
const methods = vi.hoisted(() => ({ current: undefined as undefined | ReturnType<typeof vi.fn> }));
const bridge = vi.hoisted(() => vi.fn());
vi.mock("@/desktop/host", async (original) => ({
  ...(await original<typeof import("@/desktop/host")>()),
  isElectronRuntimeMac: () => true,
  getDesktopHost: () => ({
    platform: "darwin",
    macControl: provider,
    dotLink: bridge,
    personalMethod: methods.current,
  }),
}));
afterEach(() => {
  cleanup();
  bridge.mockReset();
  methods.current = undefined;
});
it("opens both personal chats without a tunnel or API key form", async () => {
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
    const clickProvider = (index: number) =>
      page.elementLocator(screen.getAllByText(i18n.t("dotLink.openChat"))[index]).click();
    expect(provider).not.toHaveBeenCalled();
    provider.mockResolvedValueOnce({ dot: "ready" }).mockResolvedValueOnce({ duet: "minimized" });
    await clickProvider(0);
    await screen.findByText(i18n.t("dotLink.detected"));
    await clickProvider(1);
    await screen.findByText(i18n.t("dotLink.sleeping"));
    expect(provider.mock.calls).toEqual([["open-dot"], ["open-duet"]]);
    expect(openChat).not.toHaveBeenCalled();
    provider.mockResolvedValueOnce({ duet: "dialog" });
    await clickProvider(1);
    await screen.findByText(i18n.t("dotLink.blocked"));
    provider.mockResolvedValueOnce({ duet: "ready" });
    await clickProvider(1);
    await vi.waitFor(() => expect(screen.getAllByText(i18n.t("dotLink.detected"))).toHaveLength(2));
    provider.mockResolvedValueOnce({ dot: "missing" });
    await clickProvider(0);
    await screen.findByText(i18n.t("dotLink.unidentified"));
    expect(openChat).not.toHaveBeenCalled();
    openChat.mockResolvedValueOnce("opened");
    fireEvent.click(screen.getByText(i18n.t("dotLink.browser")));
    await screen.findByText(i18n.t("dotLink.opened"));
    expect(openChat.mock.calls).toEqual([["dot"]]);
    expect(bridge.mock.calls.every(([input]) => input.action === "status")).toBe(true);
    expect(screen.queryByText(i18n.t("dotLink.tunnel"))).toBeNull();
    expect(document.querySelector("input")).toBeNull();
  } finally {
    await i18n.changeLanguage(lang);
  }
});
it("allows removal of an existing tunnel without offering credential entry", async () => {
  bridge.mockResolvedValue("paired");
  provider.mockResolvedValue({ duet: "ready" });
  render(
    <I18nextProvider i18n={i18n}>
      <DotSection />
    </I18nextProvider>,
  );
  await screen.findByText(i18n.t("dotLink.paired"));
  bridge.mockResolvedValue("off");
  fireEvent.click(screen.getByText(i18n.t("dotLink.remove")));
  await vi.waitFor(() => expect(screen.queryByText(i18n.t("dotLink.tunnel"))).toBeNull());
  expect(bridge).toHaveBeenCalledWith({ action: "disconnect" });
  expect(document.querySelector("input")).toBeNull();
});

it("shows the Dot grant on first use and revokes only Dot", async () => {
  bridge.mockResolvedValue("off");
  let granted = false;
  provider.mockReset().mockImplementation(async (action: string) => {
    if (action === "open-dot") return { dot: "access" };
    if (action === "allow") granted = true;
    if (action === "revoke-dot") granted = false;
    return {
      accessibility: true,
      desktop: false,
      claude: true,
      dotGranted: granted,
      requestId: !granted && action === "status" ? "first-dot" : "",
      scope: "dot",
    };
  });
  render(
    <I18nextProvider i18n={i18n}>
      <DotSection />
    </I18nextProvider>,
  );
  expect(provider).not.toHaveBeenCalled();
  await page.elementLocator(screen.getAllByText(i18n.t("dotLink.openChat"))[0]).click();
  const modal = await screen.findByRole("dialog");
  expect(modal.textContent).toContain(i18n.t("macControl.dot"));
  expect(modal.textContent).not.toContain(i18n.t("macControl.full"));
  await page.elementLocator(screen.getByText(i18n.t("macControl.allow"))).click();
  expect(provider).toHaveBeenCalledWith("allow", "first-dot");
  await vi.waitFor(() => expect(screen.getAllByText(i18n.t("macControl.revoke"))).toHaveLength(2));
  await page.elementLocator(screen.getAllByText(i18n.t("macControl.revoke"))[0]).click();
  expect(provider).toHaveBeenCalledWith("revoke-dot", undefined);
  await vi.waitFor(() => expect(screen.getAllByText(i18n.t("macControl.revoke"))).toHaveLength(1));
  expect(screen.getByText("Claude · Duet")).toBeTruthy();
});

it("offers CLI and native for Dot and native alone for Duet without opening an app", async () => {
  const save = vi.fn(
    async ({ provider: target, method }) => method ?? (target === "dot" ? "cli" : "native"),
  );
  methods.current = save;
  provider.mockClear();
  bridge.mockResolvedValue("off");
  render(
    <I18nextProvider i18n={i18n}>
      <DotSection />
    </I18nextProvider>,
  );
  await screen.findByText(i18n.t("dotLink.cliHint"));
  expect(screen.getAllByText("CLI")).toHaveLength(1);
  expect(screen.getAllByText(i18n.t("dotLink.nativeMethod"))).toHaveLength(2);
  expect(screen.getAllByText(i18n.t("dotLink.openChat"))).toHaveLength(1);
  await page.elementLocator(screen.getAllByText(i18n.t("dotLink.nativeMethod"))[0]).click();
  await vi.waitFor(() => expect(screen.getAllByText(i18n.t("dotLink.openChat"))).toHaveLength(2));
  expect(save).toHaveBeenCalledWith({ provider: "dot", method: "native" });
  await page.elementLocator(screen.getByText("CLI")).click();
  await screen.findByText(i18n.t("dotLink.cliHint"));
  expect(save).toHaveBeenCalledWith({ provider: "dot", method: "cli" });
  expect(provider).not.toHaveBeenCalled();
});
