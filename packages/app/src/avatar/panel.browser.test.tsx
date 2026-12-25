import { CoordinatorAvatar } from "@/components/sidebar/coordinator-avatar";
import { avatarExpressionDelivery } from "@/runtime/avatar-expression-delivery";
import { profileGlassPalette } from "./profile-glass-palette";
import { contrastRatio } from "@/utils/color";
import { UnistylesRuntime } from "react-native-unistyles";
import { validateWSOutboundMessage } from "@getpaseo/protocol/validation/ws-outbound";
import {
  SessionOutboundMessageSchema,
  type AgentSnapshotPayload,
} from "@getpaseo/protocol/messages";
import type { AvatarExpressionCue } from "@getpaseo/protocol/avatar-expression";
import { cdp, commands, page, userEvent } from "vitest/browser";
import React, { useSyncExternalStore } from "react";
import { act, cleanup, render as renderComponent, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agent as agentFixture } from "@/plugins/client-state/fixtures";
import { useSessionStore, type Agent } from "@/stores/session-store";
import { projectAgentSnapshot } from "@/utils/agent-snapshots";
import { AgentDirectoryReplica } from "@/runtime/directory-sync/agent-replica";
import { PaneProvider, type PaneContextValue } from "@/panels/pane-context";
import { RetainedPanelActivity } from "@/components/retained-panel";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { createVoiceRuntime, type VoiceRuntime } from "@/voice/voice-runtime";
import type { AssistantConversation } from "@getpaseo/protocol/messages";
import { avatarPanelRegistration } from "./panel";
import { AvatarCanvas } from "./canvas.web";
import { mountAvatar } from "../../public/sunny-avatar/renderer.mjs";
import { REGISTERED_TEXTURES } from "../../public/sunny-avatar/textures.mjs";
import { gestureRegion } from "../../public/sunny-avatar/gestures.mjs";
import { useAvatarPreferences } from "./preferences";
import { avatarOwnerKey } from "./model";
import { sunnyAssets } from "./assets.web";
import { AvatarActivityLog } from "./activity-log";
import { avatarTranslations } from "@/i18n/resources/avatar";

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

declare module "vitest/internal/browser" {
  interface BrowserCommands {
    pointerPath(selector: string, points: { x: number; y: number }[]): Promise<void>;
  }
}

function incrementHostClientGeneration() {
  useSessionStore.setState((snapshot) => {
    const session = snapshot.sessions.host;
    if (!session) throw new Error("Expected host session");
    return {
      sessions: {
        ...snapshot.sessions,
        host: { ...session, clientGeneration: session.clientGeneration + 1 },
      },
    };
  });
}

const transport = vi.hoisted(() => ({
  connected: true,
  listeners: new Set<() => void>(),
  voice: null as VoiceRuntime | null,
  conversation: null as AssistantConversation | null,
  client: {
    on: vi.fn(() => () => {}),
    updateAvatarPresence: vi.fn(
      async (
        _input: import("@getpaseo/protocol/avatar-expression").AvatarPresenceInput,
      ): Promise<number | null> => Date.now() + 15000,
    ),
    getDefaultAssistantConversation: vi.fn(),
    fetchAgent: vi.fn(),
    sendAvatarGesture: vi.fn(
      async (_input: import("@getpaseo/protocol/avatar-gesture").AvatarGestureInput) => {},
    ),
    sendAvatarAction: vi.fn(
      async (_input: import("@getpaseo/protocol/avatar-gesture").AvatarActionInput) => {},
    ),
  },
  leases: 0,
  localized: false,
  prepareTimeline: vi.fn(async () => {}),
  retarget: vi.fn(),
}));
// The host editors have their own integration suite; this fixture only exercises the avatar panel.
vi.mock("@/components/sidebar/sidebar-lead-identity", () => ({ HostIdentity: () => null }));
vi.mock("@/runtime/host-runtime", () => ({
  useHostRuntimeClient: () => transport.client,
  useHostRuntimeIsConnected: () =>
    useSyncExternalStore(
      (listener) => {
        transport.listeners.add(listener);
        return () => transport.listeners.delete(listener);
      },
      () => transport.connected,
    ),
  getHostRuntimeStore: () => ({
    prepareAgentTimeline: transport.prepareTimeline,
    acquireDirectoryDemand: () => {
      transport.leases++;
      return () => {
        transport.leases--;
      };
    },
  }),
}));
vi.mock("@/contexts/voice-context", () => ({
  useVoiceOptional: () =>
    useSyncExternalStore(transport.voice!.subscribe, transport.voice!.getSnapshot),
}));
// Vite serves public files directly; Metro's literal require/Asset path is verified by app export.
vi.mock("./assets.web", () => ({
  sunnyAssets: Object.fromEntries(
    Object.entries({
      portrait: "portrait.png",
      blink: "portrait-eyelids-v1.png",
      smile: "portrait-smile-v2.png",
      laugh: "portrait-laugh-v1.png",
      speaking: "portrait-speaking-v1.png",
      surprise: "portrait-surprise-v1.png",
      pout: "portrait-pout-v1.png",
      sad: "portrait-sad-v1.png",
      angry: "portrait-angry-v1.png",
    }).map(([key, file]) => [key, new URL(`/sunny-avatar/${file}`, location.href).href]),
  ),
}));
vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-i18next")>()),
  useTranslation: () => ({
    t: (key: string, options?: { count?: number }) => {
      if (!transport.localized) return key;
      if (key === "leadIdentity.memory.title") return "개인 기억";
      const values = avatarTranslations.ko;
      const value = values[key.replace("avatar.", "") as keyof typeof values] ?? key;
      return value.replace("{{count}}", String(options?.count ?? ""));
    },
  }),
}));
// Layout selection uses the real workspace store, without evaluating installed plugins/the app.
vi.mock("@/plugins/workspace-panels/locations", () => ({
  panelTargetSupportsHostForWorkspaceKey: () => true,
}));
const Panel = avatarPanelRegistration.component;
const noOp = () => {};
const containerStyle = { width: 357, height: 675, display: "flex" };
const fillCanvasStyle = { width: "100%", height: "100%" };
let query: QueryClient;
let revision = 0;
let projection: AgentDirectoryReplica;
function publish(id: string, patch: Partial<Agent> = {}) {
  const current = useSessionStore.getState().sessions.host?.agents.get(id);
  const value: Agent = {
    ...agentFixture,
    serverId: "host",
    id,
    workspaceId: "workspace",
    status: "idle",
    requiresAttention: false,
    attentionReason: null,
    title: id,
    labels: {},
    ...current,
    ...patch,
    updatedAt: new Date(++revision * 1000),
  };
  projection.applyDelta({ kind: "upsert", agent: projectAgentSnapshot(value) });
}
function pane(agentId: string): PaneContextValue {
  return {
    workspace: { serverId: "host", workspaceId: "workspace", key: "host:workspace" },
    host: "explorer",
    tabId: "avatar",
    target: agentId ? { kind: "avatar", agentId } : { kind: "avatar" },
    openTab: noOp,
    openPreferredTarget: noOp,
    closeCurrentTab: noOp,
    retargetCurrentTab: transport.retarget,
    setCurrentTabState: noOp,
    openFileInWorkspace: noOp,
    openImportSheet: noOp,
  };
}
const coordinatorSize = { width: 300 };
function show(agentId = "a", active = true) {
  return (
    <QueryClientProvider client={query}>
      <PaneProvider value={pane(agentId)}>
        <RetainedPanelActivity active={active}>
          <div style={containerStyle} data-testid="avatar-fixture">
            <Panel />
          </div>
        </RetainedPanelActivity>
      </PaneProvider>
    </QueryClientProvider>
  );
}
function canvasScope(workspaceId: string) {
  return {
    serverId: "host",
    workspaceId,
    agentId: "a",
    leadAgentId: "a",
    ownerKey: avatarOwnerKey("host", "a"),
  };
}
function showCanvasScope(workspaceId: string) {
  const scope = canvasScope(workspaceId);
  return (
    <QueryClientProvider client={query}>
      <div style={containerStyle}>
        <AvatarCanvas
          scope={scope}
          phase="idle"
          expressionsSupported={false}
          presenceSupported={false}
          settingsControl={null}
        />
      </div>
    </QueryClientProvider>
  );
}

function installActivitySync() {
  const demands = vi.fn();
  useSessionStore.getState().setViewedTimelineSync("host", {
    replaceVisibleAgentIds: demands,
    subscribe: () => noOp,
    getAgentTimelineStatus: () => "ready",
    getAgentTimelineError: () => null,
    retryVisibleAgentTimeline: noOp,
    replaceOpenTabAgentIds: noOp,
    setActive: noOp,
    setConnected: noOp,
    recoverGap: noOp,
    dispose: noOp,
    applyTimelineResponse: () => "applied",
    applyStreamEvent: noOp,
    flushStreamAgent: noOp,
  });
  return demands;
}
function face() {
  return screen.getByTestId("agent-avatar");
}
function canvas() {
  return face().querySelector("canvas")!;
}
function requestedPresence() {
  return transport.client.updateAvatarPresence.mock.calls.some(
    ([input]) => input.active && !input.interactionOnly,
  );
}
async function ready(minFrames = 3) {
  await waitFor(() => expect(canvas().dataset.textures?.split(",")).toHaveLength(8), {
    timeout: 15000,
  });
  await waitFor(() => expect(Number(canvas().dataset.frames)).toBeGreaterThanOrEqual(minFrames));
}
beforeEach(async () => {
  vi.stubGlobal("React", React);
  transport.connected = true;
  transport.leases = 0;
  revision = 0;
  projection = new AgentDirectoryReplica("host", () => {});
  for (const id of ["a", "b", "next"]) avatarExpressionDelivery.forget("host", id);
  transport.client.getDefaultAssistantConversation.mockImplementation(async () => ({
    conversation: transport.conversation,
  }));
  transport.conversation = null;
  transport.localized = false;
  transport.prepareTimeline.mockClear();
  transport.client.fetchAgent.mockReset().mockResolvedValue(null);
  transport.client.updateAvatarPresence
    .mockReset()
    .mockImplementation(async () => Date.now() + 15000);
  transport.client.sendAvatarAction.mockClear();
  transport.client.sendAvatarGesture.mockClear();
  transport.retarget.mockClear();
  query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  useSessionStore.getState().initializeSession("host", null);
  useSessionStore.getState().setAgents("host", new Map());
  useSessionStore.getState().setHasHydratedAgents("host", true);
  useSessionStore.getState().updateSessionServerInfo("host", {
    serverId: "host",
    hostname: "fixture",
    version: "test",
    capabilities: {},
    features: {
      defaultAssistantConversations: true,
      avatarExpressions: true,
      avatarPresence: true,
      nativeAvatarExpressions: false,
      avatarGestures: true,
      avatarActions: true,
    },
  });
  await useAvatarPreferences.persist.rehydrate();
  useAvatarPreferences.setState({ faces: {} });
  useWorkspaceLayoutStore.setState({ layoutByWorkspace: {} });
  publish("a");
  publish("b");
  transport.voice = createVoiceRuntime({
    engine: {
      initialize: async () => {},
      destroy: async () => {},
      startCapture: async () => {},
      stopCapture: async () => {},
      toggleMute: () => false,
      isMuted: () => false,
      play: async () => 0,
      stop: noOp,
      clearQueue: noOp,
      isPlaying: () => false,
    },
    getServerInfo: () => ({
      serverId: "host",
      hostname: "fixture",
      version: "test",
      capabilities: {
        voice: { voice: { enabled: true, reason: "" }, dictation: { enabled: true, reason: "" } },
      },
    }),
    loadThinkingCue: async () => (await import("@/voice/thinking-cue")).loadThinkingCue(),
    activateKeepAwake: async () => {},
    deactivateKeepAwake: async () => {},
  });
  transport.voice.registerSession({
    serverId: "host",
    setVoiceMode: async () => {},
    sendVoiceAudioChunk: async () => {},
    audioPlayed: async () => {},
    abortRequest: async () => {},
    setAssistantAudioPlaying: noOp,
  });
});
afterEach(async () => {
  cleanup();
  query.clear();
  await transport.voice?.destroy();
  transport.listeners.clear();
  useSessionStore.getState().clearSession("host");
});

describe("app-native avatar binding", () => {
  it("defaults to the existing workspace conversation without assigning other leads a face", async () => {
    useWorkspaceLayoutStore.getState().openTab({
      workspaceKey: "host:workspace",
      target: { kind: "agent", agentId: "a" },
      intent: "reveal",
    });
    useAvatarPreferences.getState().setFace(avatarOwnerKey("host", "a"), { packId: "sunny" });
    render(show(""));
    await ready();
    expect(transport.retarget).toHaveBeenCalledWith({ kind: "avatar", agentId: "a" });
    expect(face().dataset.owner).toBe(avatarOwnerKey("host", "a"));
    expect(transport.voice!.getSnapshot().isVoiceMode).toBe(false);
    expect(useAvatarPreferences.getState().faces[avatarOwnerKey("host", "b")]).toBeUndefined();
  }, 30000);

  it("routes touches to the visible lead despite a persisted old target and cancels pending old input", async () => {
    for (const id of ["a", "b"])
      useAvatarPreferences.getState().setFace(avatarOwnerKey("host", id), { packId: "sunny" });
    const reveal = (agentId: string) =>
      useWorkspaceLayoutStore.getState().openTab({
        workspaceKey: "host:workspace",
        target: { kind: "agent", agentId },
        intent: "reveal",
      });
    let release!: (expires: number) => void;
    const pendingLease = new Promise<number>((resolve) => {
      release = resolve;
    });
    transport.client.updateAvatarPresence.mockImplementation(async (input) =>
      input.active && input.interactionOnly && input.agentId === "a"
        ? pendingLease
        : Date.now() + 15000,
    );
    reveal("a");
    render(show("b"));
    await ready();
    const old = canvas();
    expect(face().dataset.owner).toBe(avatarOwnerKey("host", "a"));
    old.dispatchEvent(new KeyboardEvent("keydown", { key: "h", bubbles: true }));
    expect(transport.client.sendAvatarAction).not.toHaveBeenCalled();
    // A held contact must also disappear with its view rather than finish on the new lead.
    vi.spyOn(old, "setPointerCapture").mockImplementation(() => {});
    const rect = old.getBoundingClientRect();
    const pointer = (type: string) =>
      old.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          pointerId: 1,
          isPrimary: true,
          button: 0,
          clientX: rect.left + rect.width / 2,
          clientY: rect.top + rect.height / 2,
        }),
      );
    pointer("pointerdown");
    act(() => reveal("b"));
    await ready();
    expect(face().dataset.owner).toBe(avatarOwnerKey("host", "b"));
    expect(canvas()).not.toBe(old);
    pointer("pointerup");
    await act(async () => release(Date.now() + 15000));
    expect(transport.client.sendAvatarAction).not.toHaveBeenCalled();
    expect(transport.client.updateAvatarPresence).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: "a", active: false, interactionOnly: true }),
    );
    canvas().dispatchEvent(new KeyboardEvent("keydown", { key: "h", bubbles: true }));
    await waitFor(() => expect(transport.client.sendAvatarAction).toHaveBeenCalledOnce());
    const action = transport.client.sendAvatarAction.mock.calls[0][0];
    expect(action.contextualReply).toBe(true);
    expect(
      transport.client.updateAvatarPresence.mock.calls.find(
        ([input]) => input.leaseId === action.leaseId,
      )?.[0],
    ).toMatchObject({
      agentId: "b",
      leadAgentId: "b",
      workspaceId: "workspace",
      interactionOnly: true,
    });
    expect(transport.retarget).toHaveBeenCalledWith({ kind: "avatar", agentId: "a" });
    expect(transport.voice!.getSnapshot().isVoiceMode).toBe(false);
  }, 30000);

  it("ignores other host and workspace layouts while preserving an explicit standalone target", async () => {
    useAvatarPreferences.getState().setFace(avatarOwnerKey("host", "a"), { packId: "sunny" });
    for (const workspaceKey of ["remote:workspace", "host:other"])
      useWorkspaceLayoutStore.getState().openTab({
        workspaceKey,
        target: { kind: "agent", agentId: "b" },
        intent: "reveal",
      });
    render(show("a"));
    await ready();
    expect(face().dataset.owner).toBe(avatarOwnerKey("host", "a"));
    expect(transport.retarget).not.toHaveBeenCalled();
  }, 30000);

  it("keeps the portrait backing store aligned when DPR changes without a CSS resize", async () => {
    useAvatarPreferences.getState().setFace(avatarOwnerKey("host", "a"), { packId: "sunny" });
    const view = render(show());
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "devicePixelRatio");
    try {
      await ready();
      const bounds = canvas().getBoundingClientRect();
      let actions = 0;
      for (const dpr of [1, 2, 1]) {
        Object.defineProperty(globalThis, "devicePixelRatio", { configurable: true, value: dpr });
        await waitFor(() => expect(canvas().width).toBe(Math.round(canvas().clientWidth * dpr)));
        expect(canvas().height).toBe(Math.round(bounds.height * dpr));
        expect(canvas().getBoundingClientRect().width).toBe(bounds.width);
        expect(canvas().getBoundingClientRect().height).toBe(bounds.height);
        await commands.pointerPath('[data-testid="agent-avatar"] canvas', [{ x: 0.5, y: 0.12 }]);
        actions++;
        await waitFor(() =>
          expect(transport.client.sendAvatarAction).toHaveBeenCalledTimes(actions),
        );
      }
      await page.screenshot({ element: face() });
    } finally {
      view.unmount();
      if (descriptor) Object.defineProperty(globalThis, "devicePixelRatio", descriptor);
      else Reflect.deleteProperty(globalThis, "devicePixelRatio");
    }
  }, 30000);

  it("refreshes static reduced-motion portraits once per resolution change and releases the listener", async () => {
    const original = window.matchMedia.bind(window);
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "devicePixelRatio");
    const motion = original("(prefers-reduced-motion: reduce)");
    Object.defineProperty(motion, "matches", { configurable: true, value: true });
    Object.defineProperty(globalThis, "devicePixelRatio", { configurable: true, value: 1 });
    const resolutions: MediaQueryList[] = [];
    const spy = vi.spyOn(window, "matchMedia").mockImplementation((mediaQuery) => {
      if (mediaQuery === "(prefers-reduced-motion: reduce)") return motion;
      const media = original(mediaQuery);
      if (mediaQuery.startsWith("(resolution:")) resolutions.push(media);
      return media;
    });
    const view = render(showCanvasScope("workspace"));
    try {
      await ready(1);
      const target = canvas();
      const frames = target.dataset.frames;
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(target.dataset.frames).toBe(frames);
      for (const [index, dpr] of [2, 1].entries()) {
        const previous = resolutions[index];
        Object.defineProperty(globalThis, "devicePixelRatio", { configurable: true, value: dpr });
        previous.dispatchEvent(new Event("change"));
        await waitFor(() => expect(target.width).toBe(Math.round(target.clientWidth * dpr)));
        expect(target.height).toBe(Math.round(target.getBoundingClientRect().height * dpr));
        expect(resolutions).toHaveLength(index + 2);
        const still = target.dataset.frames;
        previous.dispatchEvent(new Event("change"));
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(target.dataset.frames).toBe(still);
      }
      view.unmount();
      const count = resolutions.length;
      resolutions[count - 1].dispatchEvent(new Event("change"));
      expect(resolutions).toHaveLength(count);
    } finally {
      view.unmount();
      spy.mockRestore();
      if (descriptor) Object.defineProperty(globalThis, "devicePixelRatio", descriptor);
      else Reflect.deleteProperty(globalThis, "devicePixelRatio");
    }
  }, 30000);

  it("projects a visible deformed cheek back into its exact source mask", async () => {
    const view = render(
      <div data-testid="agent-avatar" style={containerStyle}>
        <canvas style={fillCanvasStyle} />
      </div>,
    );
    const controller = await mountAvatar(canvas(), {
      imageUrl: sunnyAssets.portrait,
      textures: REGISTERED_TEXTURES.map((texture) =>
        Object.assign({}, texture, {
          url: sunnyAssets[texture.kind as keyof typeof sunnyAssets],
        }),
      ),
    });
    try {
      await ready();
      controller.setContact("left_cheek");
      await waitFor(() =>
        expect(JSON.parse(canvas().dataset.touchFeedback ?? "{}").cheek ?? 0).toBeGreaterThan(0.35),
      );
      const display = Array.from({ length: 60 }, (_, i) => ({
        x: 0.4651 + i * 0.0004,
        y: 0.57,
      })).find(
        (point) =>
          gestureRegion(point) === null &&
          gestureRegion(controller.mapPoint(point)) === "left_cheek",
      );
      if (!display) throw Error("No visibly deformed cheek edge found");
      const source = controller.mapPoint(display);
      expect(gestureRegion(display)).toBeNull();
      expect(gestureRegion(source)).toBe("left_cheek");
      expect(Math.abs(source.x - display.x)).toBeLessThan(0.025);
      await page.screenshot({ element: face() });
      expect(transport.client.sendAvatarAction).not.toHaveBeenCalled();
    } finally {
      controller.dispose();
      view.unmount();
    }
  }, 30000);

  it("keeps current input alive after a late obsolete renderer mount", async () => {
    const decode = Image.prototype.decode;
    const resizeSpy = vi.spyOn(ResizeObserver.prototype, "observe");
    let releaseOld: (() => Promise<void>) | undefined;
    const spy = vi
      .spyOn(Image.prototype, "decode")
      .mockImplementationOnce(function (this: HTMLImageElement) {
        return new Promise<void>((resolve, reject) => {
          releaseOld = () => decode.call(this).then(resolve, reject);
        });
      });
    const view = render(showCanvasScope("workspace"));
    try {
      const release = releaseOld;
      if (!release) throw Error("Old renderer did not reach portrait decode");
      view.rerender(showCanvasScope("replacement-workspace"));
      await ready();
      await act(async () => release());
      const observedCanvas = () => resizeSpy.mock.calls.filter(([node]) => node === canvas());
      await waitFor(() => expect(observedCanvas()).toHaveLength(2));
      canvas().focus();
      await userEvent.keyboard("h");
      await waitFor(() => expect(transport.client.sendAvatarAction).toHaveBeenCalledOnce());
      await commands.pointerPath('[data-testid="agent-avatar"] canvas', [{ x: 0.39, y: 0.57 }]);
      await waitFor(() => expect(transport.client.sendAvatarAction).toHaveBeenCalledTimes(2));
      for (const [action] of transport.client.sendAvatarAction.mock.calls)
        expect(
          transport.client.updateAvatarPresence.mock.calls.find(
            ([input]) => input.leaseId === action.leaseId,
          )?.[0],
        ).toMatchObject({
          agentId: "a",
          workspaceId: "replacement-workspace",
          interactionOnly: true,
        });
      expect(transport.voice!.getSnapshot().isVoiceMode).toBe(false);
    } finally {
      view.unmount();
      spy.mockRestore();
      resizeSpy.mockRestore();
    }
  }, 30000);

  it("releases input while a same-owner replacement canvas is still loading", async () => {
    const resizeSpy = vi.spyOn(ResizeObserver.prototype, "observe");
    const view = render(showCanvasScope("workspace"));
    await ready();
    const decode = Image.prototype.decode;
    let releaseNext: (() => Promise<void>) | undefined;
    const spy = vi
      .spyOn(Image.prototype, "decode")
      .mockImplementationOnce(function (this: HTMLImageElement) {
        return new Promise<void>((resolve, reject) => {
          releaseNext = () => decode.call(this).then(resolve, reject);
        });
      });
    try {
      view.rerender(showCanvasScope("replacement-workspace"));
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "avatar.activityTitle" })).toBeDisabled(),
      );
      canvas().focus();
      await userEvent.keyboard("h");
      expect(transport.client.sendAvatarAction).not.toHaveBeenCalled();
      const release = releaseNext;
      if (!release) throw Error("Replacement renderer did not reach decode");
      await act(async () => release());
      const observedCanvas = () => resizeSpy.mock.calls.filter(([node]) => node === canvas());
      await waitFor(() => expect(observedCanvas()).toHaveLength(2));
      await ready();
      canvas().focus();
      await userEvent.keyboard("h");
      await waitFor(() => expect(transport.client.sendAvatarAction).toHaveBeenCalledOnce());
    } finally {
      view.unmount();
      spy.mockRestore();
      resizeSpy.mockRestore();
    }
  }, 30000);

  it.each([
    [240, 600, 1],
    [600, 240, 1.25],
    [180, 300, 0.8],
  ])(
    "hits visible anatomy after resize and scale %s/%s/%s",
    async (width, height, zoom) => {
      await page.viewport(1100, 800);
      useAvatarPreferences.getState().setFace(avatarOwnerKey("host", "a"), { packId: "sunny" });
      render(show());
      await ready();
      const fixture = screen.getByTestId("avatar-fixture");
      Object.assign(fixture.style, {
        width: width + "px",
        height: height + "px",
        zoom: String(zoom),
      });
      await waitFor(() =>
        expect(Math.round(canvas().getBoundingClientRect().width)).toBe(Math.round(width * zoom)),
      );
      const before = Number(canvas().dataset.frames);
      await waitFor(() => expect(Number(canvas().dataset.frames)).toBeGreaterThan(before));
      for (const points of [
        [
          { x: 0.5, y: 0.12 },
          { x: 0.5, y: 0.2 },
          { x: 0.51, y: 0.28 },
        ],
        [
          { x: 0.105, y: 0.835 },
          { x: 0.105, y: 0.88 },
          { x: 0.105, y: 0.94 },
        ],
        [
          { x: 0.895, y: 0.835 },
          { x: 0.895, y: 0.88 },
          { x: 0.895, y: 0.94 },
        ],
        [
          { x: 0.39, y: 0.57 },
          { x: 0.43, y: 0.57 },
          { x: 0.39, y: 0.57 },
        ],
      ]) {
        // The wide, short layout scrolls. Bring the gesture into view before pressing.
        const panel = screen.getByTestId("avatar-panel");
        const portraitHeight = canvas().offsetHeight;
        panel.scrollTop = Math.max(0, portraitHeight * points[0].y - panel.clientHeight / 2);
        await commands.pointerPath('[data-testid="agent-avatar"] canvas', points);
      }
      screen.getByTestId("avatar-panel").scrollTop = 0;
      await waitFor(() => expect(transport.client.sendAvatarAction).toHaveBeenCalledTimes(4));
      expect(
        transport.client.sendAvatarAction.mock.calls.map(([input]) => input.gesture.region),
      ).toEqual(["head", "left_shoulder", "right_shoulder", "left_cheek"]);
      await commands.pointerPath('[data-testid="agent-avatar"] canvas', [{ x: 0.02, y: 0.2 }]);
      expect(transport.client.sendAvatarAction).toHaveBeenCalledTimes(4);
      await page.screenshot({ element: face() });
    },
    30000,
  );

  it("does not import conversations from another workspace when this workspace is empty", async () => {
    projection.applyDelta({ kind: "remove", agentId: "a" });
    projection.applyDelta({ kind: "remove", agentId: "b" });
    publish("foreign", { workspaceId: "other" });
    useWorkspaceLayoutStore.getState().openTab({
      workspaceKey: "host:other",
      target: { kind: "agent", agentId: "foreign" },
      intent: "reveal",
    });
    render(show(""));
    await page.getByRole("button", { name: /avatar.conversation/ }).click();
    await screen.findByText("avatar.noConversations");
    expect(transport.retarget).not.toHaveBeenCalled();
    expect(transport.client.fetchAgent).not.toHaveBeenCalled();
    expect(screen.queryByTestId("agent-avatar")).toBeNull();
  });

  it("lists resumable ordinary conversations without a call and keeps a closed face idle", async () => {
    publish("a", { status: "closed" });
    projection.applyDelta({ kind: "remove", agentId: "b" });
    const view = render(show(""));
    await page.getByRole("button", { name: /avatar.conversation/ }).click();
    await screen.findByText("a · a");
    view.unmount();
    useAvatarPreferences.getState().setFace(avatarOwnerKey("host", "a"), { packId: "sunny" });
    render(show("a"));
    await ready();
    expect(face().dataset.phase).toBe("idle");
    expect(transport.voice!.getSnapshot().isVoiceMode).toBe(false);
    expect(requestedPresence()).toBe(false);
    await act(async () => publish("a", { status: "running" }));
    await waitFor(() => expect(face().dataset.phase).toBe("working"));
    await waitFor(() => expect(requestedPresence()).toBe(true));
  }, 30000);

  function setupCoordinatorHandoff() {
    const anchor = useSessionStore.getState().sessions.host.agents.get("a")!;
    projection.applyDelta({ kind: "remove", agentId: "a" });
    publish("next", {
      workspaceId: "replacement",
      labels: { "paseo.role": "assistant" },
      status: "running",
    });
    const current = useSessionStore.getState().sessions.host.agents.get("next")!;
    transport.client.fetchAgent.mockImplementation(async ({ agentId }: { agentId: string }) => ({
      agent: projectAgentSnapshot(
        agentId === "a"
          ? { ...anchor, archivedAt: new Date(100), labels: { "paseo.role": "assistant" } }
          : current,
      ),
      project: null,
    }));
    transport.conversation = {
      logicalId: "logical-a",
      activeAgentId: "next",
      activeWorkspaceId: "replacement",
      segments: [
        {
          agentId: "a",
          workspaceId: "workspace",
          provider: "codex",
          model: null,
          createdAt: new Date(0).toISOString(),
        },
        {
          agentId: "next",
          workspaceId: "replacement",
          provider: "claude",
          model: null,
          createdAt: new Date(100).toISOString(),
        },
      ],
    };
    useAvatarPreferences.getState().setFace(avatarOwnerKey("host", "a"), { packId: "sunny" });
  }
  it("sends a coordinator head stroke to the live successor and requests a contextual reply", async () => {
    setupCoordinatorHandoff();
    render(
      <QueryClientProvider client={query}>
        <div style={coordinatorSize}>
          <CoordinatorAvatar
            serverId="host"
            workspaceId="workspace"
            anchor="a"
            agentId="next"
            settingsControl={null}
          />
        </div>
      </QueryClientProvider>,
    );
    await ready();
    await commands.pointerPath('[data-testid="coordinator-avatar"] canvas', [
      { x: 0.46, y: 0.29 },
      { x: 0.5, y: 0.29 },
      { x: 0.56, y: 0.29 },
    ]);
    await waitFor(() => expect(transport.client.sendAvatarAction).toHaveBeenCalledOnce());
    const input = transport.client.sendAvatarAction.mock.calls[0][0];
    expect(
      transport.client.updateAvatarPresence.mock.calls.find(
        ([lease]) => lease.leaseId === input.leaseId && lease.active,
      )?.[0],
    ).toMatchObject({
      agentId: "next",
      workspaceId: "replacement",
      leadAgentId: "a",
      interactionOnly: true,
    });
    await waitFor(() => expect(canvas().dataset.touchProfile).toBeTruthy());
    expect(input).toMatchObject({
      contextualReply: true,
      gesture: { kind: "head_stroke" },
    });
    expect(transport.client.sendAvatarGesture).not.toHaveBeenCalled();
  }, 30000);
  it("restores an archived logical anchor without using lookup snapshots as live activity", async () => {
    setupCoordinatorHandoff();
    useWorkspaceLayoutStore.getState().openTab({
      workspaceKey: "host:workspace",
      target: { kind: "agent", agentId: "a" },
      intent: "reveal",
    });
    render(show(""));
    await ready();
    expect(transport.retarget).toHaveBeenCalledWith({ kind: "avatar", agentId: "a" });
    expect(face().dataset.owner).toBe(avatarOwnerKey("host", "a"));
    expect(face().dataset.phase).toBe("working");
    await page.getByRole("button", { name: "avatar.settings" }).click();
    expect(screen.getByRole("button", { name: "avatar.conversation (a · a)" })).toBeDisabled();
    await page.getByRole("button", { name: "avatar.showFace", exact: true }).click();
    await act(async () => projection.applyDelta({ kind: "remove", agentId: "next" }));
    await waitFor(() => expect(screen.queryByTestId("agent-avatar")).toBeNull());
    await screen.findByText("avatar.lineageUnavailable");
    expect(useAvatarPreferences.getState().faces[avatarOwnerKey("host", "a")]).toEqual({
      packId: "sunny",
    });
  }, 30000);

  it("shows image loading failure instead of a silently empty canvas", async () => {
    const portrait = sunnyAssets.portrait;
    sunnyAssets.portrait = new URL("/sunny-avatar/missing-portrait.png", location.href).href;
    useAvatarPreferences.getState().setFace(avatarOwnerKey("host", "a"), { packId: "sunny" });
    try {
      render(show());
      expect((await screen.findByRole("alert")).textContent).toContain(
        "portrait could not be loaded",
      );
      expect(transport.client.updateAvatarPresence.mock.calls.some(([input]) => input.active)).toBe(
        false,
      );
    } finally {
      sunnyAssets.portrait = portrait;
    }
  });

  it("keeps other leads unassigned and follows actual directory and output events", async () => {
    useAvatarPreferences.getState().setFace(avatarOwnerKey("host", "a"), { packId: "sunny" });
    const view = render(show());
    await ready();
    expect(face().dataset.phase).toBe("idle");
    expect(face().textContent).toBe("");
    await act(async () => publish("a", { status: "running" }));
    expect(face().dataset.phase).toBe("working");
    await act(async () =>
      publish("a", { status: "idle", turn: { phase: "idle", cancellationRequestId: null } }),
    );
    await act(async () =>
      projection.applyDelta({
        kind: "upsert",
        agent: {
          ...projectAgentSnapshot(useSessionStore.getState().sessions.host.agents.get("a")!),
          updatedAt: new Date(0).toISOString(),
          status: "running",
          activeTurn: { turnId: "stale", startedAt: new Date(0).toISOString() },
        },
      }),
    );
    expect(face().dataset.phase).toBe("idle");
    await act(() => transport.voice!.startVoice("host", "a"));
    expect(face().dataset.phase).toBe("listening");
    await act(async () => transport.voice!.handleCaptureVolume(1));
    expect(face().dataset.phase).toBe("listening");
    await act(async () => transport.voice!.onAssistantAudioStarted("host"));
    expect(face().dataset.phase).toBe("speaking");
    await act(async () => publish("a", { requiresAttention: true, attentionReason: "permission" }));
    expect(face().dataset.phase).toBe("permission");
    view.rerender(show("b"));
    expect(screen.queryByTestId("agent-avatar")).toBeNull();
    expect(useAvatarPreferences.getState().faces[avatarOwnerKey("host", "b")]).toBeUndefined();
    await act(async () =>
      useAvatarPreferences.getState().setFace(avatarOwnerKey("host", "b"), { packId: "sunny" }),
    );
    await ready();
    expect(face().dataset.phase).toBe("idle");
    await act(async () => transport.voice!.onAssistantAudioStarted("host"));
    expect(face().dataset.phase).toBe("idle");
    await act(async () => {
      transport.connected = false;
      for (const listener of transport.listeners) listener();
    });
    await waitFor(() => expect(face().dataset.phase).toBe("disconnected"));
  }, 30000);

  it("releases retained hidden bindings and keeps bounded narrow canvas refresh", async () => {
    useAvatarPreferences.getState().setFace(avatarOwnerKey("host", "a"), { packId: "sunny" });
    const view = render(show());
    await ready();
    const element = canvas();
    const before = Number(element.dataset.frames),
      start = performance.now();
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const fps = ((Number(element.dataset.frames) - before) * 1000) / (performance.now() - start);
    expect(fps).toBeGreaterThan(12);
    expect(fps).toBeLessThan(25);
    expect(element.dataset.renderMode).toBe("portrait");
    const [columns, rows] = element.dataset.grid!.split("×").map(Number);
    expect(columns * rows).toBeLessThanOrEqual(40000);
    const screenshot = await page.screenshot({ element: screen.getByTestId("avatar-panel") });
    console.info(
      JSON.stringify({ evidence: "avatar-native-preview", fps, columns, rows, screenshot }),
    );
    view.rerender(show("a", false));
    expect(screen.queryByTestId("agent-avatar")).toBeNull();
    expect(transport.leases).toBe(0);
    const stopped = element.dataset.frames;
    await new Promise((resolve) => setTimeout(resolve, 180));
    expect(element.dataset.frames).toBe(stopped);
  }, 30000);

  it("preserves the logical lead face while following a replacement native segment", async () => {
    publish("a", { labels: { "paseo.role": "assistant" } });
    publish("next", {
      workspaceId: "new-workspace",
      status: "running",
      labels: { "paseo.role": "assistant" },
      provider: "claude",
    });
    transport.conversation = {
      logicalId: "logical-a",
      activeAgentId: "next",
      activeWorkspaceId: "new-workspace",
      segments: [
        {
          agentId: "a",
          workspaceId: "workspace",
          provider: "codex",
          model: null,
          createdAt: new Date(0).toISOString(),
        },
        {
          agentId: "next",
          workspaceId: "new-workspace",
          provider: "claude",
          model: null,
          createdAt: new Date(0).toISOString(),
        },
      ],
    };
    useAvatarPreferences.getState().setFace(avatarOwnerKey("host", "a"), { packId: "sunny" });
    render(show());
    await ready();
    expect(face().dataset.owner).toBe(avatarOwnerKey("host", "a"));
    expect(face().dataset.phase).toBe("working");
    await act(() => transport.voice!.startVoice("host", "a"));
    await act(async () => transport.voice!.onAssistantAudioStarted("host"));
    expect(face().dataset.phase).toBe("working");
    await act(() => transport.voice!.startVoice("host", "next"));
    await act(async () => transport.voice!.onAssistantAudioStarted("host"));
    expect(face().dataset.phase).toBe("speaking");
  }, 30000);
});

function liveExpression(
  id: string,
  cue: AvatarExpressionCue | null,
  activeTurn?: AgentSnapshotPayload["activeTurn"],
) {
  const current = useSessionStore.getState().sessions.host.agents.get(id)!;
  const wire = JSON.parse(
    JSON.stringify({
      type: "agent_update",
      payload: {
        kind: "upsert",
        agent: {
          ...projectAgentSnapshot({ ...current, updatedAt: new Date(++revision * 1000) }),
          avatarExpression: cue,
          ...(activeTurn ? { activeTurn } : {}),
        },
      },
    }),
  );
  const decoded = validateWSOutboundMessage({ type: "session", message: wire });
  if (!decoded.success) throw decoded.error;
  const message = SessionOutboundMessageSchema.parse(wire);
  if (message.type !== "agent_update") throw new Error("Unexpected fixture frame");
  projection.applyDelta(message.payload);
}
const expressionCue = (
  sequence: number,
  expression: AvatarExpressionCue["expression"] = "eyes-smile",
): AvatarExpressionCue => {
  const now = Date.now();
  return {
    generation: "a24b654b-1d97-4a25-99bb-2a6edf600123",
    sequence,
    turnId: "reply-turn",
    expression,
    strength: 0.8,
    durationMs: 1200,
    issuedAt: now,
    expiresAt: now + 1200,
  };
};
const coefficient = (key: string) => JSON.parse(canvas().dataset.expression ?? "{}")[key] ?? 0;

describe("live model-authored expression bridge", () => {
  it("decodes real wire deltas into the canvas only for the observed agent, then expires", async () => {
    useAvatarPreferences.getState().setFace(avatarOwnerKey("host", "a"), { packId: "sunny" });
    render(show());
    await ready();
    await act(async () => liveExpression("b", expressionCue(1)));
    expect(coefficient("laugh")).toBe(0);
    await act(async () => liveExpression("a", expressionCue(2)));
    await waitFor(() => expect(coefficient("laugh")).toBeGreaterThan(0.15));
    // No microphone, text scan, demo or manual window controller produced this pose.
    await waitFor(() => expect(coefficient("laugh")).toBeLessThan(0.04), { timeout: 4500 });
    await act(async () =>
      liveExpression("a", { ...expressionCue(3), issuedAt: 1, expiresAt: 1201 }),
    );
    expect(coefficient("laugh")).toBeLessThan(0.04);
  });
  it("does not replay cues across hidden panels and clears them on disconnect", async () => {
    useAvatarPreferences.getState().setFace(avatarOwnerKey("host", "a"), { packId: "sunny" });
    const view = render(show());
    await ready();
    view.rerender(show("a", false));
    await waitFor(() => expect(screen.queryByTestId("agent-avatar")).toBeNull());
    const hiddenCue = expressionCue(10);
    await act(async () => liveExpression("a", hiddenCue));
    view.rerender(show());
    await ready();
    await act(async () => liveExpression("a", hiddenCue));
    expect(coefficient("laugh")).toBe(0);
    await act(async () => liveExpression("a", expressionCue(11)));
    await waitFor(() => expect(coefficient("laugh")).toBeGreaterThan(0.15));
    await act(async () => {
      transport.connected = false;
      for (const listener of transport.listeners) listener();
    });
    await waitFor(() => expect(coefficient("laugh")).toBe(0));
  });
  it("cancels expression and frame work when reduced motion becomes active", async () => {
    const original = window.matchMedia.bind(window);
    const motion = original("(prefers-reduced-motion: reduce)");
    let reduced = false;
    Object.defineProperty(motion, "matches", { configurable: true, get: () => reduced });
    const spy = vi
      .spyOn(window, "matchMedia")
      .mockImplementation((mediaQuery) =>
        mediaQuery === "(prefers-reduced-motion: reduce)" ? motion : original(mediaQuery),
      );
    try {
      useAvatarPreferences.getState().setFace(avatarOwnerKey("host", "a"), { packId: "sunny" });
      render(show());
      await ready();
      await act(async () => liveExpression("a", expressionCue(15)));
      await waitFor(() => expect(coefficient("laugh")).toBeGreaterThan(0.15));
      await act(async () => {
        reduced = true;
        motion.dispatchEvent(new Event("change"));
      });
      await waitFor(() => expect(coefficient("laugh")).toBe(0));
      const frames = canvas().dataset.frames;
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(canvas().dataset.frames).toBe(frames);
    } finally {
      spy.mockRestore();
    }
  });
  it("keeps the established phase avatar on old hosts and explains unavailable cues in settings", async () => {
    useSessionStore.getState().updateSessionServerInfo("host", {
      serverId: "host",
      hostname: "fixture",
      version: "old",
      capabilities: {},
      features: {},
    });
    useAvatarPreferences.getState().setFace(avatarOwnerKey("host", "a"), { packId: "sunny" });
    render(show());
    await ready();
    await act(async () => liveExpression("a", expressionCue(20)));
    expect(coefficient("laugh")).toBe(0);
    await act(async () => screen.getByLabelText("avatar.settings").click());
    expect(await screen.findByText("avatar.expressionUnavailable")).toBeTruthy();
  });
});

it("advertises presence from the real ready portrait canvas and releases hidden/retained/disconnected targets", async () => {
  useAvatarPreferences.getState().setFace(avatarOwnerKey("host", "a"), { packId: "sunny" });
  const view = render(show());
  await ready();
  await waitFor(() => expect(transport.client.updateAvatarPresence).toHaveBeenCalled());
  const first = transport.client.updateAvatarPresence.mock.calls.find(
    ([input]) => input.active,
  )?.[0];
  expect(first).toMatchObject({
    agentId: "a",
    leadAgentId: "a",
    workspaceId: "workspace",
    active: true,
  });
  expect(first).not.toHaveProperty("serverId");
  view.rerender(show("a", false));
  await waitFor(() =>
    expect(transport.client.updateAvatarPresence.mock.calls.at(-1)?.[0].active).toBe(false),
  );
  const oldId = first?.leaseId;
  view.rerender(show());
  await ready();
  await waitFor(() =>
    expect(transport.client.updateAvatarPresence.mock.calls.at(-1)?.[0].active).toBe(true),
  );
  expect(transport.client.updateAvatarPresence.mock.calls.at(-1)?.[0].leaseId).not.toBe(oldId);
  await act(async () => {
    transport.connected = false;
    for (const listener of transport.listeners) listener();
  });
  await waitFor(() =>
    expect(transport.client.updateAvatarPresence.mock.calls.at(-1)?.[0].active).toBe(false),
  );
  view.unmount();
}, 30000);

describe("intentional avatar touch", () => {
  it("recovers a failed acquisition only for a new deliberate touch in the same connected view", async () => {
    const original = transport.client.updateAvatarPresence.getMockImplementation()!;
    let reject!: (error: Error) => void;
    const acquisition = new Promise<number>((_resolve, failed) => {
      reject = failed;
    });
    let acquisitions = 0;
    transport.client.updateAvatarPresence.mockImplementation((input) => {
      if (input.active && input.interactionOnly && ++acquisitions === 1) return acquisition;
      return original(input);
    });
    try {
      useAvatarPreferences.getState().setFace(avatarOwnerKey("host", "a"), { packId: "sunny" });
      render(show());
      await ready();
      canvas().focus();
      await userEvent.keyboard("h");
      await act(async () => {
        reject(new Error("Transient acquisition failure"));
      });
      await screen.findByText("avatar.touchUnavailable");
      expect(transport.client.sendAvatarAction).not.toHaveBeenCalled();
      expect(acquisitions).toBe(1);
      expect(transport.connected).toBe(true);
      await commands.pointerPath('[data-testid="agent-avatar"] canvas', [
        { x: 0.39, y: 0.57 },
        { x: 0.43, y: 0.57 },
        { x: 0.39, y: 0.57 },
      ]);
      await waitFor(() => expect(transport.client.sendAvatarAction).toHaveBeenCalledOnce());
      expect(acquisitions).toBe(2);
      expect(transport.client.sendAvatarAction.mock.calls[0][0]).toMatchObject({
        sequence: 2,
        gesture: { kind: "cheek_stroke", region: "left_cheek" },
      });
      await waitFor(() => expect(screen.queryByText("avatar.touchUnavailable")).toBeNull());
      expect(transport.voice!.getSnapshot().isVoiceMode).toBe(false);
    } finally {
      transport.client.updateAvatarPresence.mockImplementation(original);
    }
  });

  it("shares one reacquisition for concurrent new gestures without replaying the failed gesture", async () => {
    const original = transport.client.updateAvatarPresence.getMockImplementation()!;
    let reject!: (error: Error) => void, resolve!: (expires: number) => void;
    const initial = new Promise<number>((_done, failed) => {
      reject = failed;
    });
    const fresh = new Promise<number>((done) => {
      resolve = done;
    });
    let count = 0;
    transport.client.updateAvatarPresence.mockImplementation((input) => {
      if (!input.active || !input.interactionOnly) return original(input);
      count++;
      return count === 1 ? initial : fresh;
    });
    try {
      useAvatarPreferences.getState().setFace(avatarOwnerKey("host", "a"), { packId: "sunny" });
      render(show());
      await ready();
      canvas().focus();
      await userEvent.keyboard("{Enter}");
      await act(async () => {
        reject(new Error("Transient lease"));
      });
      await screen.findByText("avatar.touchUnavailable");
      await userEvent.keyboard("hp");
      expect(count).toBe(2);
      expect(transport.client.sendAvatarAction).not.toHaveBeenCalled();
      await act(async () => {
        resolve(Date.now() + 15000);
      });
      await waitFor(() => expect(transport.client.sendAvatarAction).toHaveBeenCalledTimes(2));
      expect(
        transport.client.sendAvatarAction.mock.calls.map(([input]) => [
          input.sequence,
          input.gesture.kind,
        ]),
      ).toEqual([
        [2, "head_stroke"],
        [3, "head_pat"],
      ]);
      expect(count).toBe(2);
    } finally {
      resolve(Date.now() + 15000);
      transport.client.updateAvatarPresence.mockImplementation(original);
    }
  });

  it.each(["hide", "scope", "generation", "disconnect"] as const)(
    "cancels old input during fresh acquisition on %s",
    async (change) => {
      const original = transport.client.updateAvatarPresence.getMockImplementation()!;
      let reject!: (error: Error) => void, finish!: (expires: number) => void;
      const initial = new Promise<number>((_done, failed) => {
        reject = failed;
      });
      const fresh = new Promise<number>((done) => {
        finish = done;
      });
      let count = 0;
      transport.client.updateAvatarPresence.mockImplementation((input) => {
        if (!input.active || !input.interactionOnly) return original(input);
        count++;
        if (count === 1) return initial;
        return count === 2 ? fresh : original(input);
      });
      const reveal = (agentId: string) =>
        useWorkspaceLayoutStore.getState().openTab({
          workspaceKey: "host:workspace",
          target: { kind: "agent", agentId },
          intent: "reveal",
        });
      try {
        for (const id of ["a", "b"])
          useAvatarPreferences.getState().setFace(avatarOwnerKey("host", id), { packId: "sunny" });
        reveal("a");
        const view = render(show());
        await ready();
        canvas().focus();
        await userEvent.keyboard("{Enter}");
        await act(async () => {
          reject(new Error("Transient lease"));
        });
        await screen.findByText("avatar.touchUnavailable");
        await userEvent.keyboard("h");
        expect(count).toBe(2);
        const oldLease = transport.client.updateAvatarPresence.mock.calls.findLast(
          ([input]) => input.interactionOnly && input.active,
        )?.[0].leaseId;
        await act(async () => {
          if (change === "hide") view.rerender(show("a", false));
          else if (change === "scope") reveal("b");
          else if (change === "generation") incrementHostClientGeneration();
          else {
            transport.connected = false;
            for (const listener of transport.listeners) listener();
          }
        });
        await act(async () => {
          finish(Date.now() + 15000);
        });
        expect(transport.client.sendAvatarAction).not.toHaveBeenCalled();
        if (change === "hide" || change === "disconnect") return;
        await ready();
        canvas().focus();
        await userEvent.keyboard("{Enter}");
        await waitFor(() => expect(transport.client.sendAvatarAction).toHaveBeenCalledOnce());
        expect(transport.client.sendAvatarAction.mock.calls[0][0].leaseId).not.toBe(oldLease);
        expect(
          transport.client.updateAvatarPresence.mock.calls.findLast(
            ([input]) => input.interactionOnly && input.active,
          )?.[0].agentId,
        ).toBe(change === "scope" ? "b" : "a");
      } finally {
        finish(Date.now() + 15000);
        transport.client.updateAvatarPresence.mockImplementation(original);
      }
    },
  );

  it("recognizes fresh pointer contacts while an earlier semantic reply is still pending", async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    useAvatarPreferences.getState().setFace(avatarOwnerKey("host", "a"), { packId: "sunny" });
    render(show());
    await ready();
    transport.client.sendAvatarAction.mockImplementationOnce(() => pending);
    try {
      await commands.pointerPath('[data-testid="agent-avatar"] canvas', [{ x: 0.39, y: 0.57 }]);
      await waitFor(() => expect(transport.client.sendAvatarAction).toHaveBeenCalledOnce());
      await commands.pointerPath('[data-testid="agent-avatar"] canvas', [{ x: 0.63, y: 0.57 }]);
      await waitFor(() => expect(transport.client.sendAvatarAction).toHaveBeenCalledTimes(2));
      expect(transport.client.sendAvatarAction.mock.calls.map(([input]) => input.sequence)).toEqual(
        [1, 2],
      );
    } finally {
      await act(async () => {
        finish();
      });
    }
  });

  it("classifies natural boundary crossing and outside-start paths independently from delivery", async () => {
    useAvatarPreferences.getState().setFace(avatarOwnerKey("host", "a"), { packId: "sunny" });
    render(show());
    await ready();
    await commands.pointerPath('[data-testid="agent-avatar"] canvas', [
      { x: 0.39, y: 0.57 },
      { x: 0.44, y: 0.57 },
      { x: 0.5, y: 0.57 },
      { x: 0.63, y: 0.57 },
    ]);
    expect(transport.client.sendAvatarAction).not.toHaveBeenCalled();
    await commands.pointerPath('[data-testid="agent-avatar"] canvas', [
      { x: 0.5, y: 0.57 },
      { x: 0.44, y: 0.57 },
      { x: 0.39, y: 0.57 },
    ]);
    expect(transport.client.sendAvatarAction).not.toHaveBeenCalled();
    await commands.pointerPath('[data-testid="agent-avatar"] canvas', [{ x: 0.105, y: 0.9 }]);
    expect(transport.client.sendAvatarAction).not.toHaveBeenCalled();
    await screen.findByText("avatar.touchIncomplete");
    await commands.pointerPath('[data-testid="agent-avatar"] canvas', [
      { x: 0.39, y: 0.57 },
      { x: 0.44, y: 0.57 },
    ]);
    await waitFor(() => expect(transport.client.sendAvatarAction).toHaveBeenCalledOnce());
    expect(transport.client.sendAvatarAction.mock.calls[0][0].gesture.kind).toBe("cheek_stroke");
  });

  it.each(["null", "expired", "rejected"] as const)(
    "shows a visible %s lease failure instead of silently dropping deliberate input",
    async (outcome) => {
      const update = transport.client.updateAvatarPresence.getMockImplementation()!;
      transport.client.updateAvatarPresence.mockImplementation(async (input) => {
        if (!input.active || !input.interactionOnly) return update(input);
        if (outcome === "rejected") throw new Error("Lease refused");
        return outcome === "null" ? null : Date.now() - 1;
      });
      try {
        useAvatarPreferences.getState().setFace(avatarOwnerKey("host", "a"), { packId: "sunny" });
        render(show());
        await ready();
        canvas().focus();
        await userEvent.keyboard("{Enter}");
        await screen.findByText("avatar.touchUnavailable");
        expect(transport.client.sendAvatarAction).not.toHaveBeenCalled();
        const requests = transport.client.updateAvatarPresence.mock.calls.length;
        await new Promise((done) => setTimeout(done, 50));
        expect(transport.client.updateAvatarPresence).toHaveBeenCalledTimes(requests);
        expect(screen.getByText("avatar.touchUnavailable")).toBeTruthy();
      } finally {
        transport.client.updateAvatarPresence.mockImplementation(update);
      }
    },
  );

  it("keeps local contact distinct from a failed interaction lease renewal", async () => {
    let renewalFailed = false;
    const original = transport.client.updateAvatarPresence.getMockImplementation()!;
    transport.client.updateAvatarPresence.mockImplementation(async (input) => {
      if (renewalFailed && input.active && input.interactionOnly) throw Error("Renewal refused");
      return original(input);
    });
    try {
      useAvatarPreferences.getState().setFace(avatarOwnerKey("host", "a"), { packId: "sunny" });
      render(show());
      await ready();
      renewalFailed = true;
      const interactions = () =>
        transport.client.updateAvatarPresence.mock.calls.filter(
          ([input]) => input.active && input.interactionOnly,
        );
      await waitFor(() => expect(interactions()).toHaveLength(2), { timeout: 6500 });
      await commands.pointerPath('[data-testid="agent-avatar"] canvas', [
        { x: 0.39, y: 0.57 },
        { x: 0.43, y: 0.57 },
        { x: 0.39, y: 0.57 },
      ]);
      await screen.findByText("avatar.touchUnavailable");
      await waitFor(() => expect(canvas().dataset.touchProfile).toMatch(/\S+/));
      expect(transport.client.sendAvatarAction).not.toHaveBeenCalled();
      expect(interactions()).toHaveLength(3); // This new deliberate stroke gets one fresh attempt.
      expect(transport.voice!.getSnapshot().isVoiceMode).toBe(false);
    } finally {
      transport.client.updateAvatarPresence.mockImplementation(original);
    }
  }, 30000);

  it("keeps delivery failure visible on the canvas and clears it only after a successful new touch", async () => {
    useAvatarPreferences.getState().setFace(avatarOwnerKey("host", "a"), { packId: "sunny" });
    render(show());
    await ready();
    transport.client.sendAvatarAction.mockRejectedValueOnce(new Error("Provider unavailable"));
    canvas().focus();
    await userEvent.keyboard("{Enter}");
    await screen.findByText("avatar.touchUnavailable");
    await userEvent.keyboard("h");
    await waitFor(() => expect(screen.queryByText("avatar.touchUnavailable")).toBeNull());
    expect(transport.client.sendAvatarAction).toHaveBeenCalledTimes(2);
  });
  it("acknowledges contact before semantic delivery and cancels it on pointer cancellation/hidden view", async () => {
    useAvatarPreferences.getState().setFace(avatarOwnerKey("host", "a"), { packId: "sunny" });
    const view = render(show());
    await ready();
    const node = canvas();
    // In a smooth cheek patch, glyph gaps must not become full-width dark stripes.
    const ctx = node.getContext("2d")!;
    const dpr = node.width / node.getBoundingClientRect().width;
    const side = Math.min(node.width, node.height),
      top = (node.height - side) / 2;
    const data = ctx.getImageData(
      Math.floor(side * 0.39),
      Math.floor(top + side * 0.54),
      Math.ceil(side * 0.05),
      Math.ceil(side * 0.04),
    );
    const luminance: number[] = [];
    for (let row = 0; row < data.height; row++) {
      let sum = 0;
      for (let col = 0; col < data.width; col++) {
        const i = (row * data.width + col) * 4;
        sum += 0.2126 * data.data[i] + 0.7152 * data.data[i + 1] + 0.0722 * data.data[i + 2];
      }
      luminance.push(sum / data.width);
    }
    const mean = luminance.reduce((sum, value) => sum + value, 0) / luminance.length;
    const ripple =
      luminance.slice(1).reduce((sum, value, i) => sum + Math.abs(value - luminance[i]), 0) /
      (luminance.length - 1) /
      mean;
    expect(dpr).toBeLessThanOrEqual(2);
    expect(ripple).toBeLessThan(0.22);
    // Synthetic pointer stream exercises the actual React hook/renderer. Browser capture is
    // controlled by the platform for physical pointers; it is irrelevant to delivery semantics.
    vi.spyOn(node, "setPointerCapture").mockImplementation(() => {});
    const rect = node.getBoundingClientRect(),
      size = Math.min(rect.width, rect.height);
    const x = rect.left + (rect.width - size) / 2 + size * 0.39;
    const y = rect.top + (rect.height - size) / 2 + size * 0.57;
    const pointer = (type: string) =>
      node.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          pointerId: 1,
          isPrimary: true,
          button: 0,
          clientX: x,
          clientY: y,
        }),
      );
    pointer("pointerdown");
    await waitFor(() => expect(node.dataset.contact).toBe("left_cheek"));
    expect(transport.client.sendAvatarAction).not.toHaveBeenCalled();
    pointer("pointercancel");
    await waitFor(() => expect(node.dataset.contact).toBe(""));
    pointer("pointerup");
    expect(transport.client.sendAvatarAction).not.toHaveBeenCalled();
    pointer("pointerdown");
    pointer("pointerup");
    await waitFor(() => expect(transport.client.sendAvatarAction).toHaveBeenCalledOnce());
    pointer("pointerdown");
    view.rerender(show("a", false));
    await waitFor(() => expect(screen.queryByTestId("agent-avatar")).toBeNull());
    expect(transport.client.sendAvatarAction).toHaveBeenCalledOnce();
  });

  it("maps a real cheek pointer and keyboard to completed bounded gestures on this view only", async () => {
    useAvatarPreferences.getState().setFace(avatarOwnerKey("host", "a"), { packId: "sunny" });
    const view = render(show());
    await ready();
    await waitFor(() =>
      expect(transport.client.updateAvatarPresence).toHaveBeenCalledWith(
        expect.objectContaining({ active: true, interactionOnly: true, agentId: "a" }),
      ),
    );
    const rect = canvas().getBoundingClientRect(),
      size = Math.min(rect.width, rect.height);
    const target = page.getByRole("button", { name: "avatar.touchLabel" });
    await target.click({
      position: {
        x: (rect.width - size) / 2 + size * 0.39,
        y: (rect.height - size) / 2 + size * 0.57,
      },
    });
    await waitFor(() => expect(transport.client.sendAvatarAction).toHaveBeenCalledOnce());
    const first = transport.client.sendAvatarAction.mock.calls[0][0];
    expect(first).toMatchObject({
      sequence: 1,
      gesture: { kind: "cheek_poke", region: "left_cheek", count: 1 },
    });
    expect(Object.keys(first).sort()).toEqual([
      "contextualReply",
      "eventId",
      "gesture",
      "leaseId",
      "sequence",
    ]);
    expect(first.contextualReply).toBe(true);
    expect(
      transport.client.updateAvatarPresence.mock.calls.find(
        ([input]) => input.leaseId === first.leaseId,
      )?.[0],
    ).toMatchObject({ interactionOnly: true, agentId: "a" });
    canvas().focus();
    await userEvent.keyboard("h{Enter}");
    await waitFor(() => expect(transport.client.sendAvatarAction).toHaveBeenCalledTimes(3));
    expect(transport.client.sendAvatarAction.mock.calls[1][0].gesture).toMatchObject({
      kind: "head_stroke",
      region: "head",
    });
    canvas().dispatchEvent(new KeyboardEvent("keydown", { key: "h", repeat: true, bubbles: true }));
    await userEvent.keyboard("{Control>}h{/Control}");
    expect(transport.client.sendAvatarAction).toHaveBeenCalledTimes(3);
    // The black letterbox is not a cheek or a head interaction.
    await target.click({ position: { x: 5, y: 5 } });
    expect(transport.client.sendAvatarAction).toHaveBeenCalledTimes(3);
    view.rerender(show("a", false));
    await waitFor(() => expect(screen.queryByTestId("agent-avatar")).toBeNull());
    expect(
      transport.client.updateAvatarPresence.mock.calls.findLast(
        ([input]) => input.interactionOnly,
      )?.[0].active,
    ).toBe(false);
  });

  it("delivers reduced-motion and resumable closed input without enabling animation or automatic analysis", async () => {
    const original = window.matchMedia.bind(window),
      motion = original("(prefers-reduced-motion: reduce)");
    Object.defineProperty(motion, "matches", { configurable: true, get: () => true });
    const spy = vi
      .spyOn(window, "matchMedia")
      .mockImplementation((mediaQuery) =>
        mediaQuery === "(prefers-reduced-motion: reduce)" ? motion : original(mediaQuery),
      );
    try {
      publish("a", { status: "closed" });
      useAvatarPreferences.getState().setFace(avatarOwnerKey("host", "a"), { packId: "sunny" });
      render(show());
      await waitFor(() => expect(canvas().dataset.textures?.split(",")).toHaveLength(8), {
        timeout: 15000,
      });
      await waitFor(() =>
        expect(transport.client.updateAvatarPresence).toHaveBeenCalledWith(
          expect.objectContaining({ interactionOnly: true, active: true }),
        ),
      );
      const frames = canvas().dataset.frames;
      canvas().focus();
      await userEvent.keyboard("{Enter}");
      await waitFor(() => expect(transport.client.sendAvatarAction).toHaveBeenCalledOnce());
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(canvas().dataset.frames).toBe(frames);
      expect(requestedPresence()).toBe(false);
      expect(coefficient("laugh")).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  it("drops an input waiting for acquisition after hide or a lead switch, then permits only fresh input", async () => {
    let resolve!: (expiresAt: number | null) => void;
    const update = transport.client.updateAvatarPresence.getMockImplementation()!;
    transport.client.updateAvatarPresence.mockImplementation((input) =>
      input.active && input.interactionOnly && input.agentId === "a"
        ? new Promise((done) => {
            resolve = done;
          })
        : update(input),
    );
    try {
      for (const id of ["a", "b"])
        useAvatarPreferences.getState().setFace(avatarOwnerKey("host", id), { packId: "sunny" });
      const view = render(show());
      await ready();
      canvas().focus();
      await userEvent.keyboard("{Enter}");
      expect(transport.client.sendAvatarAction).not.toHaveBeenCalled();
      view.rerender(show("b"));
      await ready();
      resolve(null);
      await new Promise((done) => setTimeout(done, 50));
      expect(transport.client.sendAvatarAction).not.toHaveBeenCalled();
      expect(screen.queryByText("avatar.touchUnavailable")).toBeNull();
      canvas().focus();
      await userEvent.keyboard("h");
      await waitFor(() => expect(transport.client.sendAvatarAction).toHaveBeenCalledOnce());
      const input = transport.client.sendAvatarAction.mock.calls[0][0];
      expect(
        transport.client.updateAvatarPresence.mock.calls.find(
          ([lease]) => lease.leaseId === input.leaseId,
        )?.[0].agentId,
      ).toBe("b");
    } finally {
      transport.client.updateAvatarPresence.mockImplementation(update);
    }
  });

  it("silently cancels an expired late acquisition across hide/show without poisoning the new same-lead view", async () => {
    let resolve!: (expiresAt: number | null) => void;
    let first = true;
    const update = transport.client.updateAvatarPresence.getMockImplementation()!;
    transport.client.updateAvatarPresence.mockImplementation((input) => {
      if (input.active && input.interactionOnly && first) {
        first = false;
        return new Promise((done) => {
          resolve = done;
        });
      }
      return update(input);
    });
    try {
      useAvatarPreferences.getState().setFace(avatarOwnerKey("host", "a"), { packId: "sunny" });
      const view = render(show());
      await ready();
      canvas().focus();
      await userEvent.keyboard("{Enter}");
      view.rerender(show("a", false));
      await waitFor(() => expect(screen.queryByTestId("agent-avatar")).toBeNull());
      view.rerender(show());
      await ready();
      resolve(Date.now() - 1);
      await new Promise((done) => setTimeout(done, 50));
      expect(transport.client.sendAvatarAction).not.toHaveBeenCalled();
      expect(screen.queryByText("avatar.touchUnavailable")).toBeNull();
      canvas().focus();
      await userEvent.keyboard("h");
      await waitFor(() => expect(transport.client.sendAvatarAction).toHaveBeenCalledOnce());
      expect(screen.queryByText("avatar.touchUnavailable")).toBeNull();
    } finally {
      transport.client.updateAvatarPresence.mockImplementation(update);
    }
  });
});

it("native avatar defaults on for assigned faces and legacy false preferences across leads and reloads", async () => {
  const info = useSessionStore.getState().sessions.host.serverInfo!;
  useSessionStore.getState().updateSessionServerInfo("host", {
    ...info,
    features: { ...info.features, nativeAvatarExpressions: true },
  });
  useAvatarPreferences
    .getState()
    .setFace(avatarOwnerKey("host", "a"), { packId: "sunny", nativeExpressions: false });
  useAvatarPreferences.getState().setFace(avatarOwnerKey("host", "b"), { packId: "sunny" });
  const view = render(show());
  await ready();
  await waitFor(() =>
    expect(transport.client.updateAvatarPresence).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: "a", nativeExpressions: true, active: true }),
    ),
  );
  await act(async () => {
    const callId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    liveExpression(
      "a",
      { ...expressionCue(40), turnId: `native:${callId}`, nativeCallId: callId },
      { turnId: "independent-text-turn", startedAt: new Date().toISOString() },
    );
  });
  await waitFor(() => expect(coefficient("laugh")).toBeGreaterThan(0.15));
  await act(async () => view.rerender(show("b")));
  await ready();
  await waitFor(() =>
    expect(transport.client.updateAvatarPresence).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: "b", nativeExpressions: true, active: true }),
    ),
  );
  expect(coefficient("laugh")).toBeLessThan(0.04);
  expect(
    useAvatarPreferences.getState().faces[avatarOwnerKey("host", "a")]?.nativeExpressions,
  ).toBe(false); // Legacy stored values are preserved, not used as gates.
  expect(useAvatarPreferences.getState().faces[avatarOwnerKey("host", "b")]).toEqual({
    packId: "sunny",
  });
  view.unmount();
  await useAvatarPreferences.persist.rehydrate();
  const reloaded = render(show());
  await ready();
  await waitFor(() =>
    expect(transport.client.updateAvatarPresence.mock.calls.at(-1)?.[0]).toMatchObject({
      agentId: "a",
      active: true,
      nativeExpressions: true,
    }),
  );
  await act(async () => screen.getByLabelText("avatar.settings").click());
  expect(screen.queryByText("avatar.nativeExpressionSetting")).toBeNull();
  expect(screen.getByText("avatar.nativeVoiceHint")).toBeTruthy();
  await waitFor(() =>
    expect(transport.client.updateAvatarPresence.mock.calls.at(-1)?.[0].active).toBe(false),
  );
  reloaded.unmount();
  const shown = render(show());
  await ready();
  await act(async () => useAvatarPreferences.getState().setFace(avatarOwnerKey("host", "a"), null));
  await waitFor(() =>
    expect(transport.client.updateAvatarPresence.mock.calls.at(-1)?.[0]).toMatchObject({
      agentId: "a",
      active: false,
    }),
  );
  expect(screen.queryByTestId("agent-avatar")).toBeNull();
  expect(useAvatarPreferences.getState().faces[avatarOwnerKey("host", "b")]).toEqual({
    packId: "sunny",
  });
  shown.unmount();
});

it("opens a scoped audit log only from its icon, keeping canvas geometry and collapsing on hide/switch/reload", async () => {
  transport.localized = true;
  useAvatarPreferences.getState().setFace(avatarOwnerKey("host", "a"), { packId: "sunny" });
  useAvatarPreferences.getState().setFace(avatarOwnerKey("host", "b"), { packId: "sunny" });
  const demands = installActivitySync();
  const audit = {
    eventId: "00000000-0000-4000-8000-000000000001",
    receivedAt: 1000,
    gesture: {
      kind: "cheek_poke" as const,
      region: "left_cheek" as const,
      count: 2,
      durationMs: 300,
    },
  };
  useSessionStore.getState().setAgentStreamState("host", "a", {
    tail: [
      {
        kind: "user_message",
        id: "audit",
        text: "[Avatar touch: raw enum]",
        timestamp: new Date(1000),
        source: "avatar_gesture",
        avatarGesture: audit,
      },
    ],
  });
  const view = render(show());
  await ready();
  const box = canvas().getBoundingClientRect();
  const trigger = screen.getByRole("button", { name: "행동 로그" });
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByTestId("avatar-activity-content")).toBeNull();
  expect(demands).not.toHaveBeenCalled();
  expect(transport.prepareTimeline).not.toHaveBeenCalled();
  await page.screenshot({ element: face() });
  await userEvent.click(trigger);
  await waitFor(() => expect(screen.getByText("왼쪽 볼 콕 ×2")).toBeTruthy());
  expect(demands).toHaveBeenCalledWith(expect.stringContaining("avatar-activity:"), ["a"]);
  expect(screen.queryByText(/cheek_poke/)).toBeNull();
  await page.screenshot();
  expect(canvas().getBoundingClientRect().height).toBe(box.height);
  expect(canvas().getBoundingClientRect().width).toBe(box.width);
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("false"));
  expect(demands).toHaveBeenLastCalledWith(expect.any(String), []);
  await userEvent.click(trigger);
  // The real menu backdrop covers the trigger: a second physical click at its position closes it.
  const triggerRect = trigger.getBoundingClientRect();
  const backdrop = screen.getByTestId("avatar-activity-content-backdrop");
  const backdropRect = backdrop.getBoundingClientRect();
  await userEvent.click(backdrop, {
    position: {
      x: triggerRect.left - backdropRect.left + triggerRect.width / 2,
      y: triggerRect.top - backdropRect.top + triggerRect.height / 2,
    },
  });
  await waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("false"));
  await userEvent.click(trigger);
  await userEvent.click(screen.getByTestId("avatar-activity-content-backdrop"));
  await waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("false"));
  await userEvent.click(trigger);
  view.rerender(show("b"));
  await ready();
  expect(screen.getByRole("button", { name: "행동 로그" }).getAttribute("aria-expanded")).toBe(
    "false",
  );
  expect(screen.queryByText("왼쪽 볼 콕 ×2")).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "행동 로그" }));
  expect(screen.queryByText("왼쪽 볼 콕 ×2")).toBeNull();
  view.rerender(show("b", false));
  await waitFor(() => expect(screen.queryByTestId("agent-avatar")).toBeNull());
  expect(demands).toHaveBeenLastCalledWith(expect.any(String), []);
  view.rerender(show("a"));
  await ready();
  expect(screen.getByRole("button", { name: "행동 로그" }).getAttribute("aria-expanded")).toBe(
    "false",
  );
  expect(transport.client.sendAvatarAction).not.toHaveBeenCalled();
});

it("keeps audit delivery status closed until clicked and resets on connection generation or host changes", async () => {
  transport.localized = true;
  installActivitySync();
  const scope = {
    serverId: "host",
    workspaceId: "workspace",
    agentId: "a",
    leadAgentId: "a",
    ownerKey: avatarOwnerKey("host", "a"),
  };
  const showLog = (pending: number, unconfirmed: boolean, current = scope) => (
    <AvatarActivityLog scope={current} visible pending={pending} unconfirmed={unconfirmed} />
  );
  const view = render(showLog(1, false));
  expect(screen.queryByText("전달 확인 중 (1)")).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "행동 로그" }));
  expect(screen.getByText("전달 확인 중 (1)")).toBeTruthy();
  expect(screen.queryByText("대화에 전달됨")).toBeNull();
  view.rerender(showLog(0, true));
  expect(screen.getByText("전달 여부 미확인")).toBeTruthy();
  expect(screen.queryByText("대화에 전달됨")).toBeNull();
  await userEvent.keyboard("{Escape}");
  view.rerender(showLog(2, false));
  expect(screen.queryByTestId("avatar-activity-content")).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "행동 로그" }));
  const session = useSessionStore.getState().sessions.host!;
  const preparesBeforeReconnect = transport.prepareTimeline.mock.calls.length;
  await act(async () =>
    useSessionStore.setState((state) => ({
      sessions: {
        ...state.sessions,
        host: { ...session, clientGeneration: session.clientGeneration + 1 },
      },
    })),
  );
  await waitFor(() => expect(screen.queryByTestId("avatar-activity-content")).toBeNull());
  expect(transport.prepareTimeline).toHaveBeenCalledTimes(preparesBeforeReconnect);
  await userEvent.click(screen.getByRole("button", { name: "행동 로그" }));
  const preparesBeforeSwitch = transport.prepareTimeline.mock.calls.length;
  view.rerender(
    showLog(0, false, { ...scope, serverId: "other", ownerKey: avatarOwnerKey("other", "a") }),
  );
  await waitFor(() => expect(screen.queryByTestId("avatar-activity-content")).toBeNull());
  expect(transport.prepareTimeline).toHaveBeenCalledTimes(preparesBeforeSwitch);
  expect(transport.client.sendAvatarAction).not.toHaveBeenCalled();
});

it("shows an actionable rejected shoulder tap without hover spam, transmission or cross-view status", async () => {
  await page.viewport(410, 760);
  useAvatarPreferences.getState().setFace(avatarOwnerKey("host", "a"), { packId: "sunny" });
  const view = render(show());
  await ready();
  await commands.pointerPath('[data-testid="agent-avatar"] canvas', [{ x: 0.105, y: 0.915 }]);
  await waitFor(() => expect(screen.getByText("avatar.touchIncomplete")).toBeTruthy());
  expect(transport.client.sendAvatarAction).not.toHaveBeenCalled();
  await userEvent.hover(canvas());
  expect(transport.client.sendAvatarAction).not.toHaveBeenCalled();
  view.rerender(show("a", false));
  await waitFor(() => expect(screen.queryByText("avatar.touchIncomplete")).toBeNull());
  view.rerender(show());
  await ready();
  expect(screen.queryByText("avatar.touchIncomplete")).toBeNull();
  const node = canvas();
  const pointer = (type: string) =>
    node.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        pointerId: 2,
        isPrimary: true,
        button: 0,
        clientX: node.getBoundingClientRect().left + node.clientWidth / 2,
        clientY: node.getBoundingClientRect().top + node.clientHeight / 2,
      }),
    );
  pointer("pointercancel");
  expect(screen.queryByText("avatar.touchIncomplete")).toBeNull();
});

it("ignores secondary pointer events without losing the primary avatar gesture", async () => {
  useAvatarPreferences.getState().setFace(avatarOwnerKey("host", "a"), { packId: "sunny" });
  render(show());
  await ready();
  const node = canvas();
  const capture = vi.spyOn(node, "setPointerCapture").mockImplementation(() => {});
  const rect = node.getBoundingClientRect();
  const size = Math.min(rect.width, rect.height);
  const pointer = (type: string, pointerId: number, x = 0.5) =>
    node.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        pointerId,
        isPrimary: pointerId === 1,
        button: 0,
        clientX: rect.left + rect.width / 2 + (x - 0.5) * size,
        clientY: rect.top + rect.height / 2 - 0.2 * size,
      }),
    );
  try {
    pointer("pointerdown", 1);
    for (const type of [
      "pointerdown",
      "pointermove",
      "pointerup",
      "pointercancel",
      "lostpointercapture",
    ])
      pointer(type, 2);
    pointer("pointerup", 1, 0.57);
    await waitFor(() => expect(transport.client.sendAvatarAction).toHaveBeenCalledOnce());
    expect(transport.client.sendAvatarAction.mock.calls[0][0].gesture.kind).toBe("head_stroke");

    for (const type of ["pointercancel", "lostpointercapture"]) {
      pointer("pointerdown", 1);
      pointer(type, 1);
      pointer("pointerup", 1, 0.57);
    }
    expect(transport.client.sendAvatarAction).toHaveBeenCalledOnce();
  } finally {
    capture.mockRestore();
  }
});

it("preserves established old-host gestures and gates extended actions without relabeling", async () => {
  const info = useSessionStore.getState().sessions.host!.serverInfo!;
  useSessionStore.getState().updateSessionServerInfo("host", {
    ...info,
    features: { ...info.features, avatarActions: undefined },
  });
  useAvatarPreferences.getState().setFace(avatarOwnerKey("host", "a"), { packId: "sunny" });
  render(show());
  await ready();
  canvas().focus();
  await userEvent.keyboard("h");
  await waitFor(() => expect(transport.client.sendAvatarGesture).toHaveBeenCalledOnce());
  expect(transport.client.sendAvatarGesture.mock.calls[0][0].gesture.kind).toBe("head_stroke");
  await commands.pointerPath('[data-testid="agent-avatar"] canvas', [{ x: 0.5, y: 0.3 }]);
  await waitFor(() => expect(screen.getByText("avatar.touchUpdateRequired")).toBeTruthy());
  expect(transport.client.sendAvatarGesture).toHaveBeenCalledOnce();
  expect(transport.client.sendAvatarAction).not.toHaveBeenCalled();
});

it("completes natural physical head pats, two-dimensional strokes and cheek rubs", async () => {
  await page.viewport(410, 760);
  useAvatarPreferences.getState().setFace(avatarOwnerKey("host", "a"), { packId: "sunny" });
  render(show());
  await ready();
  const node = canvas();
  const snapshots: { label: string; data: ImageData }[] = [];
  let phase = "neutral";
  const capture = (label: string) =>
    snapshots.push({
      label,
      data: node.getContext("2d")!.getImageData(0, 0, node.width, node.height),
    });
  capture("neutral");
  node.addEventListener("pointerdown", () => {
    const label = phase;
    if (["head pat", "cheek stroke", "left shoulder"].includes(label))
      setTimeout(() => capture(label), 70);
  });
  const events: { type: string; contact?: string; at: number }[] = [];
  for (const type of ["pointerdown", "pointerup", "pointercancel", "lostpointercapture"])
    node.addEventListener(type, () =>
      events.push({ type, contact: node.dataset.contact, at: performance.now() }),
    );
  const paths = [
    [{ x: 0.5, y: 0.3 }],
    [
      { x: 0.5, y: 0.25 },
      { x: 0.5, y: 0.28 },
      { x: 0.5, y: 0.31 },
      { x: 0.5, y: 0.34 },
    ],
    [
      { x: 0.46, y: 0.27 },
      { x: 0.48, y: 0.29 },
      { x: 0.5, y: 0.31 },
      { x: 0.52, y: 0.33 },
    ],
    [
      { x: 0.37, y: 0.55 },
      { x: 0.39, y: 0.57 },
      { x: 0.41, y: 0.59 },
      { x: 0.39, y: 0.57 },
    ],
    [
      { x: 0.105, y: 0.88 },
      { x: 0.105, y: 0.9 },
      { x: 0.105, y: 0.93 },
      { x: 0.105, y: 0.95 },
    ],
    [
      { x: 0.895, y: 0.88 },
      { x: 0.895, y: 0.9 },
      { x: 0.895, y: 0.93 },
      { x: 0.895, y: 0.95 },
    ],
  ];
  for (let index = 0; index < paths.length; index++) {
    phase = [
      "head pat",
      "vertical head",
      "diagonal head",
      "cheek stroke",
      "left shoulder",
      "right shoulder",
    ][index];
    await commands.pointerPath('[data-testid="agent-avatar"] canvas', paths[index]);
  }
  const completed = transport.client.sendAvatarAction.mock.calls.map(([input]) => input.gesture);
  await page.viewport(1480, 740);
  const gallery = document.createElement("div");
  gallery.style.cssText =
    "display:flex;position:fixed;left:0;top:0;z-index:50000;background:#111;color:white";
  for (const frame of snapshots) {
    const item = document.createElement("div"),
      label = document.createElement("div"),
      image = document.createElement("canvas");
    label.textContent = frame.label;
    image.width = frame.data.width;
    image.height = frame.data.height;
    image.style.cssText = "width:304px;height:auto";
    image.getContext("2d")!.putImageData(frame.data, 0, 0);
    item.append(label, image);
    gallery.append(item);
  }
  document.body.append(gallery);
  await page.screenshot({ element: gallery });
  gallery.remove();
  console.log(
    "NATURAL_POINTER_COMPLETION",
    JSON.stringify({
      events,
      completed,
      errorVisible: Boolean(screen.queryByText("avatar.touchUnavailable")),
    }),
  );
  expect(completed.map((gesture) => gesture.kind)).toEqual([
    "head_pat",
    "head_stroke",
    "head_stroke",
    "cheek_stroke",
    "shoulder_stroke",
    "shoulder_stroke",
  ]);
});

it("keeps genuine rapid contact and passive pointer motion smooth without mocked capture", async () => {
  await page.viewport(410, 760);
  useAvatarPreferences.getState().setFace(avatarOwnerKey("host", "a"), { packId: "sunny" });
  render(show());
  await ready();
  const node = canvas(),
    rect = node.getBoundingClientRect(),
    side = Math.min(rect.width, rect.height);
  const point = (x: number, y: number) => ({
    x: (rect.width - side) / 2 + side * x,
    y: (rect.height - side) / 2 + side * y,
  });
  const snapshots: { label: string; data: ImageData }[] = [];
  const capture = (label: string) =>
    snapshots.push({
      label,
      data: node.getContext("2d")!.getImageData(0, 0, node.width, node.height),
    });
  capture("neutral");
  node.addEventListener("pointerdown", () => setTimeout(() => capture("pressed"), 70), {
    once: true,
  });
  const events: unknown[] = [];
  for (const type of [
    "pointerdown",
    "pointermove",
    "pointerup",
    "pointercancel",
    "gotpointercapture",
    "lostpointercapture",
    "blur",
  ])
    node.addEventListener(type, (event) => {
      const e = event as PointerEvent;
      events.push({
        type,
        at: performance.now(),
        pointerId: e.pointerId,
        button: e.button,
        x: e.clientX,
        y: e.clientY,
        contact: node.dataset.contact,
      });
    });
  const cancelFrame = window.cancelAnimationFrame.bind(window);
  let rendererRestarts = 0;
  const cancellations = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
    if (new Error().stack?.includes("/sunny-avatar/renderer.mjs")) rendererRestarts++;
    cancelFrame(id);
  });
  const before = rendererRestarts;
  for (let step = 0; step < 8; step++)
    await userEvent.hover(node, { position: point(0.35 + step * 0.025, 0.45) });
  const passiveRestarts = rendererRestarts - before;
  const target = page.getByRole("button", { name: "avatar.touchLabel" });
  await target.click({ position: point(0.39, 0.57), delay: 108 });
  await waitFor(() => expect(transport.client.sendAvatarAction).toHaveBeenCalledOnce());
  await new Promise((resolve) => setTimeout(resolve, 220));
  capture("released");
  await userEvent.click(screen.getByRole("button", { name: "avatar.activityTitle" }));
  await userEvent.keyboard("{Escape}");
  await target.click({ position: point(0.63, 0.57), delay: 116 });
  await waitFor(() => expect(transport.client.sendAvatarAction).toHaveBeenCalledTimes(2));
  await target.click({ position: point(0.5, 0.3), delay: 108 });
  console.log(
    "PHYSICAL_CONTACT_DIAGNOSTIC",
    JSON.stringify({
      dpr: devicePixelRatio,
      rect: { width: rect.width, height: rect.height },
      passiveRestarts,
      events,
      completed: transport.client.sendAvatarAction.mock.calls.map(([input]) => input.gesture),
      errorVisible: Boolean(screen.queryByText("avatar.touchUnavailable")),
      contact: node.dataset.contact,
    }),
  );
  const totalRestarts = rendererRestarts - before;
  cancellations.mockRestore();
  await page.viewport(1140, 740);
  const gallery = document.createElement("div");
  gallery.style.cssText =
    "display:flex;position:fixed;left:0;top:0;z-index:50000;background:#111;color:white";
  for (const snapshot of snapshots) {
    const frame = document.createElement("div"),
      title = document.createElement("div"),
      image = document.createElement("canvas");
    title.textContent = snapshot.label;
    image.width = snapshot.data.width;
    image.height = snapshot.data.height;
    image.style.cssText = "width:304px;height:auto";
    image.getContext("2d")!.putImageData(snapshot.data, 0, 0);
    frame.append(title, image);
    gallery.append(frame);
  }
  document.body.append(gallery);
  await page.screenshot({ element: gallery });
  gallery.remove();
  expect(totalRestarts).toBeLessThanOrEqual(1);
  // Passive hovering must not repeatedly cancel the running animation/reset its time origin.
  expect(passiveRestarts).toBeLessThanOrEqual(1);
});

it("varies live contact without losing the completed action or restarting its animation clock", async () => {
  await page.viewport(410, 760);
  useAvatarPreferences.getState().setFace(avatarOwnerKey("host", "a"), { packId: "sunny" });
  render(show());
  await ready();
  const node = canvas();
  expect(node.style.touchAction).toBe("none");
  const profiles: string[] = [];
  let held = false;
  const collect = () => {
    const touching = node.dataset.contact === "head";
    if (touching && !held && node.dataset.touchProfile) profiles.push(node.dataset.touchProfile);
    held = touching;
  };
  const observer = new MutationObserver(collect);
  observer.observe(node, { attributes: true, attributeFilter: ["data-contact"] });
  try {
    for (let index = 0; index < 3; index++)
      await commands.pointerPath('[data-testid="agent-avatar"] canvas', [
        { x: 0.5, y: 0.26 },
        { x: 0.5, y: 0.3 },
        { x: 0.5, y: 0.34 },
      ]);
    await waitFor(() => expect(transport.client.sendAvatarAction).toHaveBeenCalledTimes(3));
    expect(profiles).toHaveLength(3);
    expect(profiles[0]).not.toBe(profiles[1]);
    expect(profiles[1]).not.toBe(profiles[2]);
    for (const [input] of transport.client.sendAvatarAction.mock.calls) {
      expect(input.gesture.kind).toBe("head_stroke");
      expect(input.gesture.region).toBe("head");
      expect(input.gesture.durationMs).toBeGreaterThan(0);
      expect(input.gesture).not.toHaveProperty("x");
      expect(input.gesture).not.toHaveProperty("profile");
    }
    await waitFor(() => expect(node.dataset.contact).toBe(""));
  } finally {
    observer.disconnect();
  }
});

// These captures use the real registered panel and real portrait canvas, not a portrait image mock.
it.each([288, 320, 360])(
  "captures the approved full avatar panel at %ipx and follows title edits",
  async (width) => {
    await page.viewport(1000, 1000);
    await cdp().send("Emulation.setDeviceMetricsOverride", {
      width: 1200,
      height: 1200,
      deviceScaleFactor: 1,
      mobile: false,
    });
    transport.localized = true;
    useAvatarPreferences.getState().setFace(avatarOwnerKey("host", "a"), { packId: "sunny" });
    publish("a", { title: "편집 가능한 리드", model: "actual-test-model" });
    const layout = panelLayout(width, 780);
    const mounted = render(
      <div style={layout} data-testid="approved-full-panel">
        <QueryClientProvider client={query}>
          <PaneProvider value={pane("a")}>
            <RetainedPanelActivity active>
              <Panel />
            </RetainedPanelActivity>
          </PaneProvider>
        </QueryClientProvider>
      </div>,
    );
    await ready();
    expect(screen.getByText("편집 가능한 리드")).toBeTruthy();
    expect(screen.getByText("actual-test-model")).toBeTruthy();
    const root = screen.getByTestId("avatar-panel");
    expect(root.scrollWidth).toBeLessThanOrEqual(root.clientWidth + 1);
    const soul = screen.getByTestId("lead-profile-identity");
    const memory = screen.getByTestId("lead-profile-memory");
    expect(memory.getBoundingClientRect().top).toBeGreaterThan(soul.getBoundingClientRect().bottom);
    expect(memory.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      root.getBoundingClientRect().bottom,
    );
    act(() => publish("a", { title: "새 이름이 즉시 표시" }));
    await waitFor(() => expect(screen.getByText("새 이름이 즉시 표시")).toBeTruthy());
    await page.screenshot({
      element: screen.getByTestId("approved-full-panel"),
    });
    mounted.unmount();
  },
  30000,
);

it("keeps the unassigned avatar settings and Profile text on the chosen app theme", async () => {
  await page.viewport(1000, 1000);
  await cdp().send("Emulation.setDeviceMetricsOverride", {
    width: 1200,
    height: 1200,
    deviceScaleFactor: 1,
    mobile: false,
  });
  transport.localized = true;
  useAvatarPreferences.getState().setFace(avatarOwnerKey("host", "a"), null);
  publish("a", { title: "테마 검증 리드" });
  const layout = panelLayout(320, 780);
  const mounted = render(
    <div style={layout}>
      <QueryClientProvider client={query}>
        <PaneProvider value={pane("a")}>
          <RetainedPanelActivity active>
            <Panel />
          </RetainedPanelActivity>
        </PaneProvider>
      </QueryClientProvider>
    </div>,
  );
  const soul = await screen.findByText("소울");
  expect(screen.getByText("개인 기억")).toBeTruthy();
  expect(screen.queryByTestId("agent-avatar")).toBeNull();
  function rgb(value: string) {
    const node = document.createElement("div");
    node.style.color = value;
    document.body.append(node);
    try {
      return getComputedStyle(node).color;
    } finally {
      node.remove();
    }
  }
  const theme = UnistylesRuntime.getTheme();
  expect(getComputedStyle(screen.getByTestId("avatar-panel")).backgroundColor).toBe(
    rgb(theme.colors.surfaceWorkspace),
  );
  expect(getComputedStyle(soul).color).toBe(rgb(theme.colors.foreground));
  await page.screenshot({
    element: screen.getByTestId("avatar-panel"),
  });
  mounted.unmount();
});

it.each([288, 320, 360])(
  "shows two pastel water actions in unassigned settings at %ipx",
  async (width) => {
    await page.viewport(1000, 1000);
    await cdp().send("Emulation.setDeviceMetricsOverride", {
      width: 1200,
      height: 1200,
      deviceScaleFactor: 1,
      mobile: false,
    });
    transport.localized = true;
    useAvatarPreferences.getState().setFace(avatarOwnerKey("host", "a"), null);
    const theme = UnistylesRuntime.getTheme();
    const view = (active = true) => (
      <div style={panelLayout(width, 780)}>
        <QueryClientProvider client={query}>
          <PaneProvider value={pane("a")}>
            <RetainedPanelActivity active={active}>
              <Panel />
            </RetainedPanelActivity>
          </PaneProvider>
        </QueryClientProvider>
      </div>
    );
    const mounted = render(view());
    const soul = await screen.findByTestId("lead-profile-identity");
    const memory = screen.getByTestId("lead-profile-memory");
    const layers = [soul, memory].map(
      (row) => row.querySelector<HTMLElement>("[data-current-tone]")!,
    );
    await waitFor(() =>
      layers.forEach((layer) => expect(layer.dataset.panelMotion).toBe("moving")),
    );
    expect(layers[0].dataset.currentTone).toBe("identity");
    expect(layers[1].dataset.currentTone).toBe("memory");
    for (const [i, tone] of (["identity", "memory"] as const).entries()) {
      const palette = profileGlassPalette(theme.colors, tone);
      const actualFill = getComputedStyle([soul, memory][i]).backgroundColor;
      const probe = document.createElement("div");
      probe.style.color = palette.fill;
      document.body.append(probe);
      expect(actualFill).toBe(getComputedStyle(probe).color);
      probe.remove();
      expect(contrastRatio(theme.colors.foreground, palette.peak)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(palette.secondary, palette.peak)).toBeGreaterThanOrEqual(4.5);
    }
    for (const layer of layers) {
      const grain = layer.querySelector<HTMLElement>(".current-grain")!;
      expect(getComputedStyle(grain).backgroundImage).toContain("feTurbulence");
      expect(grain.getAnimations()).toHaveLength(0);
    }
    expect(getComputedStyle(layers[0]).getPropertyValue("--avatar-flow-reflection")).not.toBe(
      getComputedStyle(layers[1]).getPropertyValue("--avatar-flow-reflection"),
    );
    for (const row of [soul, memory]) {
      expect(row.getBoundingClientRect().height).toBeGreaterThanOrEqual(88);
      expect(getComputedStyle(row).borderTopWidth).toBe("0px");
      expect(row.querySelector('svg:not([aria-hidden="true"]),[data-icon]')).toBeNull();
    }
    await userEvent.keyboard("{Tab}");
    soul.focus();
    expect(document.activeElement).toBe(soul);
    expect(getComputedStyle(layers[0]).outlineStyle).toBe("solid");
    expect(getComputedStyle(layers[0]).outlineWidth).toBe("2px");
    expect(layers[0].style.getPropertyValue("--avatar-flow-focus")).toBe(theme.colors.foreground);
    soul.blur();
    const panel = screen.getByTestId("avatar-panel");
    expect(panel.scrollWidth).toBeLessThanOrEqual(panel.clientWidth + 1);
    const folds = layers.map((layer) => layer.querySelector<HTMLElement>(".current-fold")!);
    const transforms = folds.map((fold) => getComputedStyle(fold).transform);
    const textTop = screen.getByText("소울").getBoundingClientRect().top;
    await waitFor(() =>
      folds.forEach((fold, i) => expect(getComputedStyle(fold).transform).not.toBe(transforms[i])),
    );
    expect(screen.getByText("소울").getBoundingClientRect().top).toBe(textTop);
    await page.screenshot({
      element: panel,
    });
    if (width === 320) {
      const start = performance.now();
      for (let i = 0; i < 18; i++) {
        await page.screenshot({
          element: panel,
        });
        await new Promise((resolve) =>
          setTimeout(resolve, Math.max(0, (i + 1) * 333 - (performance.now() - start))),
        );
      }
    }
    try {
      await cdp().send("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-reduced-motion", value: "reduce" }],
      });
      await waitFor(() =>
        layers.forEach((layer) => expect(layer.dataset.panelMotion).toBe("resting")),
      );
      for (const fold of folds) {
        expect(fold.getAnimations()[0].playState).toBe("paused");
        expect(getComputedStyle(fold).transform).toBe("none");
      }
      expect(screen.getByText("소울").getBoundingClientRect().top).toBe(textTop);
    } finally {
      await cdp().send("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
      });
    }
    await waitFor(() =>
      layers.forEach((layer) => expect(layer.dataset.panelMotion).toBe("moving")),
    );
    const oldFlex = panel.style.flex,
      oldHeight = panel.style.height;
    panel.style.flex = "none";
    panel.style.height = "200px";
    panel.scrollTop = 0;
    await waitFor(() => layers.forEach((layer) => expect(layer.dataset.panelMotion).toBe("held")));
    panel.style.flex = oldFlex;
    panel.style.height = oldHeight;
    await waitFor(() =>
      layers.forEach((layer) => expect(layer.dataset.panelMotion).toBe("moving")),
    );
    const hidden = Object.getOwnPropertyDescriptor(document, "visibilityState");
    try {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
      document.dispatchEvent(new Event("visibilitychange"));
      await waitFor(() =>
        layers.forEach((layer) => expect(layer.dataset.panelMotion).toBe("held")),
      );
      for (const fold of folds) expect(fold.getAnimations()[0].playState).toBe("paused");
    } finally {
      if (hidden) Object.defineProperty(document, "visibilityState", hidden);
      else delete (document as { visibilityState?: string }).visibilityState;
      document.dispatchEvent(new Event("visibilitychange"));
    }
    const animations = folds.flatMap((fold) => fold.getAnimations());
    mounted.rerender(view(false));
    await waitFor(() => expect(screen.queryByTestId("lead-profile-shortcuts")).toBeNull());
    animations.forEach((animation) => expect(animation.playState).toBe("idle"));
    mounted.unmount();
  },
  30000,
);

it("updates the open panel through runtime themes and bounds the brightest neutral reflections", async () => {
  await page.viewport(1000, 1000);
  transport.localized = true;
  useAvatarPreferences.getState().setFace(avatarOwnerKey("host", "a"), { packId: "sunny" });
  const view = () => (
    <div style={panelLayout(320, 840)}>
      <QueryClientProvider client={query}>
        <PaneProvider value={pane("a")}>
          <RetainedPanelActivity active>
            <Panel />
          </RetainedPanelActivity>
        </PaneProvider>
      </QueryClientProvider>
    </div>
  );
  const originalTheme = UnistylesRuntime.themeName ?? "darkZinc";
  const mounted = render(view());
  try {
    await ready();
    const originalCanvas = canvas();
    const root = screen.getByTestId("avatar-panel");
    const soul = screen.getByTestId("lead-profile-identity");
    const memory = screen.getByTestId("lead-profile-memory");
    const layer = soul.querySelector<HTMLElement>("[data-current-tone]")!;
    const animation = layer.querySelector(".current-fold")!.getAnimations()[0];
    for (const name of [
      "darkZinc",
      "darkPureBlack",
      "darkClaude",
      "light",
      "darkMidnight",
    ] as const) {
      act(() => UnistylesRuntime.setTheme(name));
      mounted.rerender(view());
      const theme = UnistylesRuntime.getTheme();
      expect(canvas()).toBe(originalCanvas);
      expect(soul.querySelector("[data-current-tone]")).toBe(layer);
      expect(layer.querySelector(".current-fold")!.getAnimations()[0]).toBe(animation);
      const textTop = screen.getByText("소울").getBoundingClientRect().top;
      for (const [index, tone] of (["identity", "memory"] as const).entries()) {
        const row = [soul, memory][index],
          palette = profileGlassPalette(theme.colors, tone);
        const node = row.querySelector<HTMLElement>("[data-current-tone]")!;
        expect(node.style.getPropertyValue("--avatar-flow-surface")).toBe(palette.fill);
        expect(node.style.getPropertyValue("--avatar-flow-reflection")).toBe(palette.reflection);
        const probe = document.createElement("div");
        probe.style.color = palette.fill;
        document.body.append(probe);
        expect(getComputedStyle(row).backgroundColor).toBe(getComputedStyle(probe).color);
        probe.style.color = theme.colors.foreground;
        expect(getComputedStyle(screen.getByText("소울")).color).toBe(
          getComputedStyle(probe).color,
        );
        probe.remove();
        expect(contrastRatio(palette.secondary, palette.peak)).toBeGreaterThanOrEqual(4.5);
        for (const phase of [0, 0.5, 1]) {
          row.querySelectorAll(".current-fold").forEach((fold) => {
            const loop = fold.getAnimations()[0];
            loop.pause();
            loop.currentTime = Number(loop.effect!.getTiming().duration) * phase;
          });
          expect(screen.getByText("소울").getBoundingClientRect().top).toBe(textTop);
        }
      }
      if (name === "darkZinc" || name === "darkPureBlack")
        await page.screenshot({
          element: root,
        });
      for (const loop of root.getAnimations({ subtree: true })) loop.play();
    }
  } finally {
    mounted.unmount();
    act(() => UnistylesRuntime.setTheme(originalTheme));
  }
}, 30000);

function panelLayout(width: number, height: number) {
  return { width, height, display: "flex" };
}
