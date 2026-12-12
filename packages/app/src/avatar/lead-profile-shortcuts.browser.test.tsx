import React from "react";
import {
  act,
  cleanup,
  fireEvent,
  render as renderComponent,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { RetainedPanelActivity } from "@/components/retained-panel";
import { useSessionStore } from "@/stores/session-store";
import { LeadProfileName, LeadProfileShortcuts } from "./lead-profile-shortcuts";
import { ProfilePanelCurrent } from "./profile-panel-current.web";
import { avatarTranslations } from "@/i18n/resources/avatar";
import { agent as fixture } from "@/plugins/client-state/fixtures";

import { ActionRegistryProvider, createActionRegistry, createActionScopeStore } from "@/actions";
function render(element: React.ReactElement) {
  const scopes = createActionScopeStore();
  const actions = createActionRegistry({ scopes });
  return renderComponent(element, {
    wrapper: ({ children }) => (
      <ActionRegistryProvider actions={actions} scopes={scopes}>
        {children}
      </ActionRegistryProvider>
    ),
  });
}
const state = vi.hoisted(() => ({
  motion: "moving" as "moving" | "held" | "resting",
  rename: vi.fn(async (_id: string, _patch: { name: string }) => undefined),
  get: vi.fn(async () => ({ config: { leadPersona: "Original persona" } })),
  patch: vi.fn(async () => ({ config: { leadPersona: "Edited persona" } })),
  memory: vi.fn(async () => ({ entries: [], revision: 0, enabled: true })),
}));
vi.mock("@/components/indicator-motion", () => ({ useIndicatorMotion: () => state.motion }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    i18n: { language: "ko" },
    t: (key: string) =>
      avatarTranslations.ko[key.replace("avatar.", "") as keyof typeof avatarTranslations.ko] ??
      (key === "leadIdentity.memory.title" ? "개인 기억" : key),
  }),
}));
vi.mock("@/constants/layout", async (original) => ({
  ...(await original<typeof import("@/constants/layout")>()),
  useIsCompactFormFactor: () => false,
}));
vi.mock("@/runtime/host-features", () => ({ useHostFeature: () => true }));
vi.mock("@/runtime/host-runtime", () => ({
  useHosts: () => [{ serverId: "host", label: "Mac" }],
  useHostRuntimeIsConnected: () => true,
  useHostRuntimeClient: () => ({
    updateAgent: state.rename,
    getDaemonConfig: state.get,
    patchDaemonConfig: state.patch,
    manageOwnerMemory: state.memory,
  }),
}));
vi.mock("@/data/query", () => ({
  useFetchQuery: () => ({
    data: { leadPersona: "Original persona" },
    isFetchedAfterMount: true,
    refetch: vi.fn(),
  }),
}));
vi.mock("@/components/adaptive-modal-sheet", () => ({
  AdaptiveModalSheet: ({
    children,
    footer,
    testID,
    onClose,
  }: {
    children: React.ReactNode;
    footer?: React.ReactNode;
    testID: string;
    onClose(): void;
  }) => (
    <section role="dialog" data-testid={testID}>
      <button type="button" onClick={onClose}>
        Close editor
      </button>
      {children}
      {footer}
    </section>
  ),
}));
vi.mock("@/utils/confirm-dialog", () => ({ confirmDialog: vi.fn(async () => true) }));
const scope = {
  serverId: "host",
  workspaceId: "workspace",
  agentId: "a",
  leadAgentId: "a",
  ownerKey: "host:a",
};
beforeEach(() => {
  vi.stubGlobal("React", React);
  state.motion = "moving";
  state.rename.mockClear();
  state.get.mockClear();
  state.patch.mockClear();
  state.memory.mockClear();
  useSessionStore.getState().initializeSession("host", null);
  useSessionStore.getState().setAgents(
    "host",
    new Map([
      [
        "a",
        {
          ...fixture,
          id: "a",
          serverId: "host",
          title: "바꿀 수 있는 리드",
          model: "actual-model",
        },
      ],
    ]),
  );
});
afterEach(() => {
  cleanup();
  useSessionStore.getState().clearSession("host");
});

it("uses live editable lead title and actual metadata without a separate name setting", async () => {
  render(<LeadProfileName scope={scope} />);
  expect(screen.getByText("바꿀 수 있는 리드")).toBeTruthy();
  expect(screen.getByText("actual-model")).toBeTruthy();
  act(() => {
    const agent = useSessionStore.getState().sessions.host!.agents.get("a")!;
    useSessionStore
      .getState()
      .setAgents("host", new Map([["a", { ...agent, title: "변경된 이름" }]]));
  });
  expect(screen.getByText("변경된 이름")).toBeTruthy();
  expect(screen.queryByText("바꿀 수 있는 리드")).toBeNull();
});

const childScope = { ...scope, agentId: "child" };
it("renames only the top-level lead using the existing update API", async () => {
  render(<LeadProfileName scope={childScope} />);
  await userEvent.click(screen.getByTestId("lead-profile-rename"));
  const input = await screen.findByTestId("lead-profile-rename-dialog-input");
  fireEvent.change(input, { target: { value: " 써니 " } });
  await userEvent.click(screen.getByTestId("lead-profile-rename-dialog-submit"));
  await waitFor(() => expect(state.rename).toHaveBeenCalledWith("a", { name: "써니" }));
  expect(state.patch).not.toHaveBeenCalled();
  expect(state.memory).not.toHaveBeenCalled();
});

it.each([288, 320, 360])(
  "stacks spacious actions at %ipx and enters the existing host editors",
  async (width) => {
    const layout = { width, background: "#050708", position: "relative" as const };
    render(
      <div style={layout}>
        <LeadProfileShortcuts serverId="host" />
      </div>,
    );
    const soul = screen.getByRole("button", { name: "소울" });
    const memory = screen.getByRole("button", { name: "개인 기억" });
    expect(memory.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      soul.getBoundingClientRect().bottom + 3,
    );
    expect(soul.getBoundingClientRect().height).toBeGreaterThanOrEqual(84);
    expect(screen.getByTestId("lead-profile-shortcuts").scrollWidth).toBeLessThanOrEqual(width);
    expect(soul.querySelector("svg,[data-icon]")).toBeNull();
    await userEvent.tab();
    expect(document.activeElement).toBe(soul);
    await userEvent.keyboard("{Enter}");
    expect(await screen.findByTestId("profile-soul-intro")).toBeTruthy();
    const editor = await screen.findByTestId("lead-identity-text");
    expect((editor as HTMLTextAreaElement).value).toBe("Original persona");
    fireEvent.change(editor, { target: { value: "Edited persona" } });
    await userEvent.click(screen.getByTestId("lead-identity-save"));
    await waitFor(() =>
      expect(state.patch).toHaveBeenCalledWith({ leadPersona: "Edited persona" }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Close editor" }));
    await userEvent.click(memory);
    const memoryDialog = await screen.findByTestId("lead-personal-memory");
    expect(memoryDialog.querySelector('[data-testid="profile-memory-intro"]')).toBeTruthy();
    await waitFor(() => expect(state.memory).toHaveBeenCalledWith({ kind: "read" }));
    expect(state.patch).toHaveBeenCalledTimes(1);
  },
);

it("moves only the shared field and rests or holds without moving text", async () => {
  const layout = { width: 320, height: 700, position: "relative" as const };
  const view = () => (
    <RetainedPanelActivity active>
      <div style={layout}>
        <ProfilePanelCurrent top={300} />
        <LeadProfileShortcuts serverId="host" />
      </div>
    </RetainedPanelActivity>
  );
  const rendered = render(view());
  const layer = document.querySelector<HTMLElement>(".neko-panel-current")!;
  await waitFor(() => expect(layer.dataset.panelMotion).toBe("moving"));
  expect(layer.getAttribute("aria-hidden")).toBe("true");
  expect(getComputedStyle(layer).pointerEvents).toBe("none");
  const fold = layer.querySelector(".current-fold")!;
  const animation = fold.getAnimations()[0];
  await waitFor(() => expect(animation.playState).toBe("running"));
  const title = screen.getByText("소울").getBoundingClientRect().top;
  const first = animation.currentTime;
  await waitFor(() => expect(Number(animation.currentTime)).toBeGreaterThan(Number(first) + 30));
  expect(screen.getByText("소울").getBoundingClientRect().top).toBe(title);
  state.motion = "held";
  rendered.rerender(view());
  await waitFor(() => expect(animation.playState).toBe("paused"));
  state.motion = "resting";
  rendered.rerender(view());
  await waitFor(() => expect(animation.currentTime).toBe(0));
  rendered.unmount();
  expect(fold.getAnimations()).toHaveLength(0);
});

it("loosens the liquid edge and reforms it on each card instead of sliding a rigid ring", async () => {
  state.motion = "held";
  render(<LeadProfileShortcuts serverId="host" />);
  for (const tone of ["identity", "memory"] as const) {
    const card = screen.getByTestId("lead-profile-" + tone);
    const folds = [...card.querySelectorAll<HTMLElement>(".current-fold")];
    expect(folds).toHaveLength(2);
    const loops = folds.map((element) => element.getAnimations()[0]);
    const duration = Number(loops[0].effect?.getTiming().duration);
    expect(loops[1].effect?.getTiming().duration).toBe(duration);
    const at = (phase: number) => {
      loops.forEach((a) => { a.currentTime = phase * duration; });
      return folds.map((element) => getComputedStyle(element));
    };
    const width = (style: CSSStyleDeclaration) => {
      const matrix = new DOMMatrixReadOnly(style.transform);
      return Math.hypot(matrix.a, matrix.b);
    };
    const tight = at(0.18);
    const tightWidth = width(tight[0]);
    expect(Number(tight[0].opacity)).toBeGreaterThan(0.85);
    expect(Number(tight[1].opacity)).toBeLessThan(0.35);
    const loose = at(0.44);
    expect(width(loose[0])).toBeGreaterThan(tightWidth * 1.4);
    expect(Number(loose[0].opacity)).toBeLessThan(0.3);
    expect(Number(loose[1].opacity)).toBeGreaterThan(0.85);
    const reformed = at(0.86);
    expect(width(reformed[0])).toBeLessThan(tightWidth);
    expect(Number(reformed[0].opacity)).toBeGreaterThan(0.8);
    expect(Number(reformed[1].opacity)).toBeLessThan(0.5);
  }
});
