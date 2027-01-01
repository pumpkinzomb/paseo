import { cleanup, render, screen, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { UnistylesRuntime } from "react-native-unistyles";
import { page } from "vitest/browser";
import { I18nextProvider } from "react-i18next";
import { i18n } from "@/i18n/i18next";
import { MacControlSection } from "./mac-control-section";
const control = vi.hoisted(() => vi.fn());
vi.mock("@/desktop/host", async (original) => ({
  ...(await original<typeof import("@/desktop/host")>()),
  getDesktopHost: () => ({ platform: "darwin", macControl: control }),
}));
afterEach(() => {
  cleanup();
  control.mockReset();
});
it("guides Mac setup, refreshes the actual permission and binds permission to the current request", async () => {
  const originalTheme = UnistylesRuntime.themeName ?? "darkZinc";
  const lang = i18n.language;
  try {
    await i18n.changeLanguage("ko");
    const pending = {
      captureAvailable: true,
      screen: false,
      accessibility: false,
      desktop: false,
      claude: false,
      requestId: "current",
      scope: "mac",
    };
    control.mockResolvedValue(pending);
    UnistylesRuntime.setTheme("darkZinc");
    render(
      <I18nextProvider i18n={i18n}>
        <MacControlSection />
      </I18nextProvider>,
    );
    const modal = await screen.findByRole("dialog");
    const open = screen.getByText("시스템 설정 열기");
    expect(screen.queryByRole("switch")).toBeNull();
    const dragItem = screen.getByTitle(/끌어다/);
    await page.elementLocator(open).click();
    expect(control).toHaveBeenCalledWith("open", undefined);
    expect(screen.getByTitle(/끌어다/)).toBe(dragItem);
    for (const locale of ["fr", "ar", "es", "pt-BR", "ru", "ja", "zh-CN", "en", "ko"]) {
      await i18n.changeLanguage(locale);
      await screen.findByText(i18n.t("macControl.open"));
      expect(modal.scrollWidth).toBeLessThanOrEqual(modal.clientWidth);
    }
    fireEvent.dragStart(screen.getByTitle(/끌어다/));
    expect(control).toHaveBeenCalledWith("drag", undefined);
    expect(screen.queryByText("허용")).toBeNull();
    expect(control).not.toHaveBeenCalledWith("allow", "current");
    control.mockResolvedValue({ ...pending, accessibility: true });
    fireEvent.focus(window);
    await waitFor(() => expect(screen.queryByTitle(/끌어다/)).toBeNull());
    let allowed = false;
    control.mockImplementation(async (action: string) => {
      if (action === "allow") allowed = true;
      return allowed
        ? {
            ...pending,
            accessibility: true,
            desktop: true,
            scope: "",
            requestId: "",
          }
        : { ...pending, accessibility: true };
    });
    await screen.findByText("허용");
    await page.getByText("허용", { exact: true }).click();
    await screen.findByText("허용 해제");
    expect(control).toHaveBeenCalledWith("allow", "current");
    expect(screen.getByText("화면 기록")).toBeTruthy();
    await page.elementLocator(screen.getByText("시스템 설정 열기")).click();
    expect(control).toHaveBeenCalledWith("screen", undefined);
    await i18n.changeLanguage("en");
    await screen.findByText("Revoke access");
  } finally {
    UnistylesRuntime.setTheme(originalTheme);
    await i18n.changeLanguage(lang);
  }
});

it("shows a single Mac control entry without provider rows for existing limited grants", async () => {
  const state = {
    accessibility: true,
    desktop: false,
    claude: true,
    dotGranted: true,
    requestId: "",
    scope: "",
  };
  control.mockImplementation(async (action: string) => ({
    ...state,
    claude: action !== "revoke-claude",
  }));
  render(
    <I18nextProvider i18n={i18n}>
      <MacControlSection />
    </I18nextProvider>,
  );
  await screen.findByText(i18n.t("macControl.coordinator"));
  expect(screen.getByText(i18n.t("macControl.limited"))).toBeTruthy();
  expect(screen.queryByText(i18n.t("macControl.full"))).toBeNull();
  expect(document.body.textContent).not.toMatch(/Claude|Duet|ChatGPT Dot/);
  await page.elementLocator(screen.getByText(i18n.t("macControl.revoke"))).click();
  expect(control).toHaveBeenCalledWith("revoke-claude", undefined);
  await waitFor(() => expect(screen.queryByText(i18n.t("macControl.revoke"))).toBeNull());
});
