import { page } from "vitest/browser";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  AppVersionStatus,
  ConnectedAppVersionStatus,
  DevelopmentBuildBadge,
  type LocalAppUpdate,
} from "./app-version-status";
import { i18n } from "@/i18n/i18next";

import type { DesktopLocalUpdateBridge, DesktopLocalUpdateStatus } from "@/desktop/host";
const readyStatus: DesktopLocalUpdateStatus = {
  currentVersion: "1",
  phase: "idle",
  canApply: true,
  candidate: { version: "2", token: "a".repeat(64) },
};
function setBridge(localUpdate: DesktopLocalUpdateBridge) {
  Object.defineProperty(window, "paseoDesktop", { configurable: true, value: { localUpdate } });
}
let root: Root | undefined;
let container: HTMLDivElement;
beforeEach(async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await i18n.changeLanguage("en");
});
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  delete window.paseoDesktop;
});
function mount(element: React.ReactNode) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root?.render(element));
  return container;
}
function verifiedUpdate(onUpdateAndRestart: () => void, pending = false): LocalAppUpdate {
  return { status: "verified", releaseId: "0.15.5", onUpdateAndRestart, pending, retryable: true };
}
function mountUpdate(update: LocalAppUpdate) {
  return mount(<AppVersionStatus version="1" update={update} productionReady />);
}
function mountFailure(update: LocalAppUpdate) {
  return mount(
    <AppVersionStatus version="0.15.4" update={update} productionReady failure="blocked" />,
  );
}
it("shows the current version without an update action by default", () => {
  const view = mount(<AppVersionStatus version="0.15.4" />);
  expect(view.textContent).toBe("v0.15.4");
  expect(view.querySelector('[data-testid="local-app-update-restart"]')).toBeNull();
});
it("shows a prepared candidate as status, never as an Apply action", async () => {
  const request = vi.fn();
  setBridge({
    status: async () => ({
      currentVersion: "1",
      phase: "idle",
      canApply: false,
      prepared: { status: "prepared", candidateRevision: "a".repeat(40) },
    }),
    request,
  });
  const view = mount(<ConnectedAppVersionStatus />);
  await expect.element(page.getByTestId("local-app-update-prepared")).toBeVisible();
  expect(view.querySelector('[data-testid="local-app-update-restart"]')).toBeNull();
  expect(request).not.toHaveBeenCalled();
});

it("does not offer an update for an empty or unavailable candidate", () => {
  const update: LocalAppUpdate = {
    status: "verified",
    releaseId: " ",
    onUpdateAndRestart: vi.fn(),
  };
  const view = mountUpdate(update);
  expect(view.querySelector('[data-testid="local-app-update-restart"]')).toBeNull();
});
it("invokes only the supplied verified update action", () => {
  const onUpdateAndRestart = vi.fn();
  const update: LocalAppUpdate = { status: "verified", releaseId: "local-2", onUpdateAndRestart };
  const view = mountUpdate(update);
  const button = view.querySelector<HTMLElement>('[data-testid="local-app-update-restart"]')!;
  expect(button.textContent).toBe("Update");
  act(() => button.click());
  expect(onUpdateAndRestart).toHaveBeenCalledTimes(1);
});
it("disables repeat requests while pending", () => {
  const onUpdateAndRestart = vi.fn();
  const update: LocalAppUpdate = {
    status: "verified",
    releaseId: "local-2",
    pending: true,
    onUpdateAndRestart,
  };
  const view = mountUpdate(update);
  act(() => view.querySelector<HTMLElement>('[data-testid="local-app-update-restart"]')!.click());
  expect(onUpdateAndRestart).not.toHaveBeenCalled();
});
it("keeps the build label separate from the version", () => {
  const view = mount(<DevelopmentBuildBadge label="supervised-runtime" />);
  expect(view.textContent).toBe("supervised-runtime");
  expect(view.querySelector('[aria-label="Development build: supervised-runtime"]')).not.toBeNull();
});
it("does not invent a build label for installed releases", () => {
  const view = mount(<DevelopmentBuildBadge label={null} />);
  expect(view.textContent).toBe("");
});

it("hides even a verified update until production readiness is explicitly enabled", () => {
  const update: LocalAppUpdate = {
    status: "verified",
    releaseId: "local-2",
    onUpdateAndRestart: vi.fn(),
  };
  function renderDisabled(candidate: LocalAppUpdate) {
    return mount(<AppVersionStatus version="1" update={candidate} />);
  }
  const view = renderDisabled(update);
  expect(view.textContent).toBe("v1");
  expect(view.querySelector('[data-testid="local-app-update-restart"]')).toBeNull();
});

it("connected version hides action without desktop bridge", async () => {
  const view = mount(<ConnectedAppVersionStatus />);
  await act(async () => {});
  expect(view.querySelector('[data-testid="local-app-update-restart"]')).toBeNull();
});
it("connected version requests only eligible opaque token and blocks duplicate clicks", async () => {
  let finish: (() => void) | undefined;
  const request = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  setBridge({ status: vi.fn(async () => readyStatus), request });
  const view = mount(<ConnectedAppVersionStatus />);
  await act(async () => {});
  const button = view.querySelector<HTMLElement>('[data-testid="local-app-update-restart"]')!;
  expect(button).not.toBeNull();
  act(() => {
    button.click();
    button.click();
  });
  expect(request).toHaveBeenCalledExactlyOnceWith(readyStatus.candidate!.token);
  await act(async () => {
    finish?.();
  });
  expect(view.querySelector('[data-testid="local-app-update-restart"]')).toBeNull();
});
it("connected version hides failed/unavailable and malformed offers", async () => {
  for (const status of [
    { ...readyStatus, canApply: false },
    { ...readyStatus, phase: "failed" as const },
    { ...readyStatus, candidate: { version: "2", token: "not-a-token" } },
  ]) {
    setBridge({ status: vi.fn(async () => status), request: vi.fn() });
    const view = mount(<ConnectedAppVersionStatus />);
    await act(async () => {});
    expect(view.querySelector('[data-testid="local-app-update-restart"]')).toBeNull();
    act(() => root?.unmount());
    root = undefined;
    container.remove();
  }
});
it("restores a healthy verified offer after an earlier status-poll failure", async () => {
  let status: DesktopLocalUpdateStatus = {
    currentVersion: "1",
    phase: "failed",
    canApply: false,
    failure: { code: "recovery_required", retryable: false },
  };
  setBridge({ status: async () => status, request: vi.fn() });
  mount(<ConnectedAppVersionStatus />);
  await expect.element(page.getByTestId("local-app-update-error")).toBeVisible();

  status = readyStatus;
  window.dispatchEvent(new Event("focus"));
  await expect.element(page.getByTestId("local-app-update-restart")).toBeVisible();
  await expect.element(page.getByTestId("local-app-update-error")).not.toBeInTheDocument();
});

it("does not carry a request error over to a different healthy verified offer", async () => {
  let status = readyStatus;
  const request = vi.fn(async () => {
    throw new Error("synthetic request failure");
  });
  setBridge({ status: async () => status, request });
  mount(<ConnectedAppVersionStatus />);
  await page.getByTestId("local-app-update-restart").click();
  await expect.element(page.getByTestId("local-app-update-error")).toBeVisible();

  status = { ...readyStatus, candidate: { version: "3", token: "b".repeat(64) } };
  window.dispatchEvent(new Event("focus"));
  await expect.element(page.getByTestId("local-app-update-restart")).toBeVisible();
  await expect.element(page.getByTestId("local-app-update-error")).not.toBeInTheDocument();
  expect(request).toHaveBeenCalledTimes(1);
});

it("connected version hides action after request failure without exposing native error", async () => {
  setBridge({
    status: vi.fn(async () => readyStatus),
    request: vi.fn(async () => {
      throw Error("private-path");
    }),
  });
  const view = mount(<ConnectedAppVersionStatus />);
  await act(async () => {});
  await act(async () => {
    view.querySelector<HTMLElement>('[data-testid="local-app-update-restart"]')!.click();
  });
  expect(view.querySelector('[data-testid="local-app-update-restart"]')).toBeNull();
  expect(view.textContent).not.toContain("private-path");
});
it("connected version ignores late status after unmount and unregisters listeners", async () => {
  let finish: ((status: DesktopLocalUpdateStatus) => void) | undefined;
  const status = vi.fn(
    () =>
      new Promise<DesktopLocalUpdateStatus>((resolve) => {
        finish = resolve;
      }),
  );
  setBridge({ status, request: vi.fn() });
  mount(<ConnectedAppVersionStatus />);
  act(() => root?.unmount());
  root = undefined;
  await act(async () => {
    finish?.(readyStatus);
  });
  window.dispatchEvent(new Event("focus"));
  expect(status).toHaveBeenCalledTimes(1);
});
it("connected version quietly handles missing IPC registration", async () => {
  setBridge({
    status: vi.fn(async () => {
      throw Error("No handler registered");
    }),
    request: vi.fn(),
  });
  const view = mount(<ConnectedAppVersionStatus />);
  await act(async () => {});
  expect(view.querySelector('[data-testid="local-app-update-restart"]')).toBeNull();
});

it("offers a verified update even when version strings are equal", async () => {
  const request = vi.fn(async () => {});
  setBridge({
    status: vi.fn(async () => ({
      ...readyStatus,
      candidate: { ...readyStatus.candidate!, version: readyStatus.currentVersion },
    })),
    request,
  });
  const view = mount(<ConnectedAppVersionStatus />);
  await act(async () => {});
  expect(view.querySelector('[data-testid="local-app-update-restart"]')).not.toBeNull();
});

it("shows a blocked response and restores a button only for a verified retryable offer", async () => {
  let rejected = false;
  const request = vi.fn(async () => {
    rejected = true;
    throw Error("/secret/private-path");
  });
  setBridge({
    status: vi.fn(async () => ({
      ...readyStatus,
      ...(rejected ? { failure: { code: "blocked" as const, retryable: true } } : {}),
    })),
    request,
  });
  const view = mount(<ConnectedAppVersionStatus />);
  await act(async () => {});
  await act(async () => {
    view.querySelector<HTMLElement>('[data-testid="local-app-update-restart"]')!.click();
  });
  expect(view.querySelector('[data-testid="local-app-update-error"]')?.textContent).toContain(
    "blocked",
  );
  expect(view.querySelector('[data-testid="local-app-update-restart"]')).not.toBeNull();
  expect(view.textContent).not.toContain("private-path");
  await act(async () => {
    view.querySelector<HTMLElement>('[data-testid="local-app-update-restart"]')!.click();
  });
  expect(request).toHaveBeenCalledTimes(2);
});
it("announces unknown failure without restoring the consumed button", async () => {
  setBridge({
    status: vi.fn(async () => readyStatus),
    request: vi.fn(async () => {
      throw Error("private-path");
    }),
  });
  const view = mount(<ConnectedAppVersionStatus />);
  await act(async () => {});
  await act(async () => {
    view.querySelector<HTMLElement>('[data-testid="local-app-update-restart"]')!.click();
  });
  expect(view.querySelector('[data-testid="local-app-update-error"]')?.textContent).toContain(
    "failed",
  );
  expect(view.querySelector('[data-testid="local-app-update-restart"]')).toBeNull();
});

function bounds(view: HTMLElement, testID: string) {
  const element = view.querySelector<HTMLElement>(`[data-testid="${testID}"]`)!;
  return { element, rect: element.getBoundingClientRect() };
}
function innerVerticalBounds(element: HTMLElement) {
  const rect = element.getBoundingClientRect();
  const style = getComputedStyle(element);
  return {
    top: rect.top + parseFloat(style.borderTopWidth),
    bottom: rect.bottom - parseFloat(style.borderBottomWidth),
  };
}
it("centers the version-only label in the actual bordered status row", () => {
  const view = mount(<AppVersionStatus version="0.15.4" />);
  view.style.width = "280px";
  const row = bounds(view, "sidebar-build-status");
  const label = bounds(view, "app-version-label");
  const inner = innerVerticalBounds(row.element);

  expect(row.rect.height).toBe(32);
  expect(
    Math.abs((label.rect.top + label.rect.bottom - inner.top - inner.bottom) / 2),
  ).toBeLessThanOrEqual(0.5);
});
it("centers the label and update action without changing the update behavior", () => {
  const onUpdateAndRestart = vi.fn();
  const view = mountUpdate({ status: "verified", releaseId: "ready", onUpdateAndRestart });
  view.style.width = "280px";
  const row = bounds(view, "sidebar-build-status");
  const inner = innerVerticalBounds(row.element);
  for (const testID of ["app-version-label", "local-app-update-restart"]) {
    const { rect } = bounds(view, testID);
    expect(Math.abs((rect.top + rect.bottom - inner.top - inner.bottom) / 2)).toBeLessThanOrEqual(
      0.5,
    );
  }
  act(() => bounds(view, "local-app-update-restart").element.click());
  expect(onUpdateAndRestart).toHaveBeenCalledTimes(1);
});
it("grows for wrapped update and failure rows without clipping their contents", () => {
  const update: LocalAppUpdate = {
    status: "verified",
    releaseId: "ready",
    onUpdateAndRestart: vi.fn(),
    retryable: true,
  };
  const view = mountFailure(update);
  for (const width of [280, 140]) {
    view.style.width = `${width}px`;
    const row = bounds(view, "sidebar-build-status");
    const inner = innerVerticalBounds(row.element);
    expect(row.rect.height).toBeGreaterThan(32);
    for (const testID of [
      "app-version-label",
      "local-app-update-error",
      "local-app-update-restart",
    ]) {
      const { element, rect } = bounds(view, testID);
      expect(rect.top).toBeGreaterThanOrEqual(inner.top);
      expect(rect.bottom).toBeLessThanOrEqual(inner.bottom);
      expect(element.scrollHeight).toBeLessThanOrEqual(element.clientHeight + 1);
    }
    expect(bounds(view, "local-app-update-error").element.textContent).toContain("blocked");
  }
});

it.each([220, 300, 320])(
  "keeps the Korean version and compact action together at %ipx",
  async (width) => {
    await i18n.changeLanguage("ko");
    const request = vi.fn();
    const update = verifiedUpdate(request);
    const view = mount(
      <AppVersionStatus
        version="0.15.4"
        productionReady
        failure="blocked"
        failureReason="transport_mismatch"
        update={update}
      />,
    );
    view.style.width = `${width}px`;
    const row = bounds(view, "sidebar-build-status");
    const label = bounds(view, "app-version-label");
    const action = bounds(view, "local-app-update-restart");
    const failure = bounds(view, "local-app-update-error");
    expect(action.element.textContent).toBe("다시 시도");
    expect(action.element.getAttribute("aria-label")).toBe(
      "업데이트를 다시 시도하고 앱을 재시작합니다",
    );
    expect(failure.element.textContent).toContain("다른 호스트나 인스턴스");
    expect(failure.element.textContent).not.toContain("진행 중인 작업");
    expect(
      Math.abs((label.rect.top + label.rect.bottom - action.rect.top - action.rect.bottom) / 2),
    ).toBeLessThanOrEqual(0.5);
    expect(failure.rect.top).toBeGreaterThanOrEqual(action.rect.bottom);
    for (const item of [label, action, failure]) {
      expect(item.rect.left).toBeGreaterThanOrEqual(row.rect.left);
      expect(item.rect.right).toBeLessThanOrEqual(row.rect.right);
      expect(item.element.scrollWidth).toBeLessThanOrEqual(item.element.clientWidth + 1);
    }
    await page.screenshot({ element: view });
    act(() => action.element.click());
    expect(request).toHaveBeenCalledTimes(1);
  },
);
it("uses a labelled upgrade action with restart accessibility and a disabled pending state", async () => {
  await i18n.changeLanguage("ko");
  const request = vi.fn();
  const view = mountUpdate({
    status: "verified",
    releaseId: "0.15.5",
    onUpdateAndRestart: request,
  });
  view.style.width = "220px";
  const button = bounds(view, "local-app-update-restart").element;
  expect(button.textContent).toBe("업데이트");
  expect(button.getAttribute("aria-label")).toBe(i18n.t("localAppUpdate.restartHint"));
  await page.screenshot({ element: view });
  await page.getByTestId("local-app-update-restart").hover();
  await expect
    .poll(() => document.querySelector('[role="tooltip"]')?.textContent)
    .toBe(i18n.t("localAppUpdate.restartHint"));
  await Promise.allSettled(document.getAnimations().map((animation) => animation.finished));
  await page.getByTestId("app-version-label").hover();
  await expect.poll(() => document.querySelector('[role="tooltip"]')).toBeNull();
  await Promise.allSettled(document.getAnimations().map((animation) => animation.finished));
  const pendingUpdate = verifiedUpdate(request, true);
  act(() =>
    root?.render(<AppVersionStatus version="0.15.4" productionReady update={pendingUpdate} />),
  );
  const pending = bounds(view, "local-app-update-restart").element;
  expect(pending.textContent).toBe("업데이트 중…");
  await page.screenshot({ element: view });
  act(() => pending.click());
  expect(request).not.toHaveBeenCalled();
});
it.each(["failed", "recovery_required"] as const)(
  "does not repeat an unknown or recovery outcome: %s",
  (failure) => {
    const request = vi.fn();
    const update = verifiedUpdate(request);
    const view = mount(
      <AppVersionStatus version="0.15.4" productionReady failure={failure} update={update} />,
    );
    expect(view.querySelector('[data-testid="local-app-update-restart"]')).toBeNull();
    expect(view.querySelector('[role="alert"]')).not.toBeNull();
  },
);
it("preserves the native transport mismatch reason through the connected hook", async () => {
  setBridge({
    status: vi.fn(async () => ({
      ...readyStatus,
      failure: { code: "blocked" as const, retryable: true, reason: "transport_mismatch" as const },
    })),
    request: vi.fn(),
  });
  const view = mount(<ConnectedAppVersionStatus />);
  await act(async () => {});
  expect(view.querySelector('[data-testid="local-app-update-error"]')?.textContent).toContain(
    "another host or instance",
  );
  expect(bounds(view, "local-app-update-restart").element.textContent).toBe("Retry");
});

it("does not offer retry for a nonretryable blocked native status even with a stale eligible flag", async () => {
  const request = vi.fn();
  setBridge({
    status: vi.fn(async () => ({
      ...readyStatus,
      failure: {
        code: "blocked" as const,
        retryable: false,
        reason: "transport_mismatch" as const,
      },
    })),
    request,
  });
  const view = mount(<ConnectedAppVersionStatus />);
  await act(async () => {});
  expect(view.querySelector('[data-testid="local-app-update-restart"]')).toBeNull();
  expect(view.querySelector('[data-testid="local-app-update-error"]')?.textContent).toContain(
    "another host",
  );
  expect(request).not.toHaveBeenCalled();
});

it("shows pending queue state and cancels without requiring a second Apply", async () => {
  let status = readyStatus;
  const result = Promise.withResolvers<{ status: "canceled" }>();
  const request = vi.fn(() => {
    status = {
      currentVersion: "1",
      phase: "waiting",
      waitingFor: "codex_background_command",
      canApply: false,
      canCancel: true,
    };
    return result.promise;
  });
  const cancel = vi.fn(async () => {
    status = readyStatus;
    result.resolve({ status: "canceled" });
    return true;
  });
  setBridge({ status: async () => status, request, cancel });
  mount(<ConnectedAppVersionStatus />);
  await page.getByTestId("local-app-update-restart").click();
  await expect
    .element(page.getByTestId("local-app-update-waiting"))
    .toHaveTextContent("A Codex background command can’t be carried over");
  await expect.element(page.getByTestId("local-app-update-restart")).not.toBeInTheDocument();
  await page.getByTestId("local-app-update-cancel").click();
  await expect.element(page.getByTestId("local-app-update-waiting")).not.toBeInTheDocument();
  await expect.element(page.getByTestId("local-app-update-restart")).toBeVisible();
  expect(cancel).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledOnce();
});

const foregroundWait = { canCancel: false, reason: "foreground_turn" } as const;
it("distinguishes foreground and Codex background update feedback", async () => {
  const view = mount(<AppVersionStatus version="1" waiting={foregroundWait} />);
  expect(view.querySelector('[data-testid="local-app-update-waiting"]')?.textContent).toContain(
    "current agent turn",
  );
  const blocked = mount(
    <AppVersionStatus version="1" failure="blocked" failureReason="codex_background_command" />,
  );
  expect(blocked.querySelector('[data-testid="local-app-update-error"]')?.textContent).toContain(
    "stop the specific command in Background work",
  );
});

const approvalWait = { canCancel: true, reason: "approval_pending" } as const;
it("explains that approval can be resolved or the current run stopped without deleting history", () => {
  const waiting = mount(<AppVersionStatus version="1" waiting={approvalWait} />);
  expect(waiting.querySelector('[data-testid="local-app-update-waiting"]')?.textContent).toContain(
    "waiting for approval",
  );
  const blocked = mount(
    <AppVersionStatus version="1" failure="blocked" failureReason="approval_pending" />,
  );
  expect(blocked.querySelector('[data-testid="local-app-update-error"]')?.textContent).toContain(
    "Stop its current run",
  );
});
