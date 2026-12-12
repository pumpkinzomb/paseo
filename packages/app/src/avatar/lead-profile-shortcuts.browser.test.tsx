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
  get: vi.fn(async () => ({ config: { leadPersona: "Original persona", leadPersonaUpdatedAt: undefined as string | undefined } })),
  patch: vi.fn(async () => ({ config: { leadPersona: "Edited persona" } })),
  memory: vi.fn(async () => ({ entries: [], revision: 0, enabled: true, lastChangedAt: undefined as string | undefined })),
}));
vi.mock("@/components/indicator-motion", () => ({ useIndicatorMotion: () => state.motion }));
vi.mock("react-i18next", async (original) => ({
  ...(await original<typeof import("react-i18next")>()),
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
    expect(soul.querySelector('svg:not([aria-hidden="true"]),[data-icon]')).toBeNull();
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

it("slightly softens the installed glass fold at its midpoint without fading", async () => {
  state.motion = "held";
  render(<LeadProfileShortcuts serverId="host" />);
  for (const tone of ["identity", "memory"] as const) {
    const card = screen.getByTestId("lead-profile-" + tone);
    const fold = card.querySelector<HTMLElement>(".current-fold")!;
    const fill = getComputedStyle(fold).backgroundImage;
    expect(fill).toContain(tone === "identity" ? "54% 82% at 11% 51%" : "54% 63% at 82% 40%");
    const loop = fold.getAnimations()[0];
    const duration = Number(loop.effect?.getTiming().duration);
    expect(duration).toBe(8900);
    const at = (phase: number) => {
      loop.currentTime = phase * duration;
      const style = getComputedStyle(fold);
      const matrix = new DOMMatrixReadOnly(style.transform);
      return { width: Math.hypot(matrix.a, matrix.b), filter: style.filter, opacity: style.opacity };
    };
    expect(at(0).filter).toBe("blur(5px)");
    const midpoint = at(0.5);
    expect(midpoint.width).toBeCloseTo(1.18);
    expect(midpoint.filter).toBe("blur(5.7px)");
    expect(midpoint.opacity).toBe("1");
    expect(at(1).filter).toBe("blur(5px)");
  }
});

it("shows only verified profile dates, with no empty date for an older Soul", async () => {
  state.memory.mockResolvedValue({ entries: [], revision: 0, enabled: true, lastChangedAt: "2026-12-12T12:30:00.000Z" });
  try {
    render(<LeadProfileShortcuts serverId="host" />);
    expect(await screen.findByTestId("lead-profile-memory-date")).toBeTruthy();
    expect(screen.queryByTestId("lead-profile-identity-date")).toBeNull();
  } finally {
    state.memory.mockResolvedValue({ entries: [], revision: 0, enabled: true, lastChangedAt: undefined });
  }
});
it("lets a Soul draft use Markdown formatting and preserves its source on preview and save", async () => {
  render(<LeadProfileShortcuts serverId="host" />);
  await userEvent.click(screen.getByTestId("lead-profile-identity"));
  const field = (await screen.findByTestId("lead-identity-text")) as HTMLTextAreaElement;
  fireEvent.change(field, { target: { value: "My profile" } });
  await userEvent.click(screen.getByTestId("profile-md-heading2"));
  await waitFor(() => expect(field.value).toBe("## My profile"));
  await userEvent.click(screen.getByTestId("lead-identity-text-preview-toggle"));
  const preview = await screen.findByTestId("lead-identity-text-preview");
  expect(preview).toBeTruthy();
  await waitFor(() => expect(preview.querySelector("h2")?.textContent).toBe("My profile"));
  await userEvent.click(screen.getByTestId("lead-identity-text-preview-toggle"));
  expect((await screen.findByTestId("lead-identity-text") as HTMLTextAreaElement).value).toBe("## My profile");
  await userEvent.click(screen.getByTestId("lead-identity-save"));
  await waitFor(() => expect(state.patch).toHaveBeenCalledWith({ leadPersona: "## My profile" }));
});
