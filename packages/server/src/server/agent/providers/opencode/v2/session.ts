import type { AgentImageStore } from "../../../agent-sdk-types.js";
import type { ProviderOptions } from "@getpaseo/protocol/agent-types";
import { applyProviderOptionsPatch } from "../../../option-controls.js";
import { assertChangesAreLive, validateProviderOptions } from "../../../provider-options.js";
import { OpenCodeProviderOptionsSchema } from "../options.js";
import { OpenCodeBackgroundInventory } from "./background-inventory.js";
import { SessionChildren } from "./children.js";
import { SessionTurns } from "./turns.js";
import { V2Timeline } from "./timeline.js";
import { waitForLocationReady, awaitPaseoPlugin } from "./readiness.js";

import type { SessionInfo, SessionMessageInfo } from "@opencode/client";

import { createOpenCodeMessageId } from "../message-id.js";
import { setTimeout as delay } from "node:timers/promises";
import type { Logger } from "pino";
import type {
  AgentMode,
  AgentPermissionResponse,
  AgentPersistenceHandle,
  AgentPromptInput,
  AgentRunOptions,
  AgentSession,
  AgentSessionConfig,
  AgentStreamEvent,
  SteerActiveTurnOptions,
  SteerResult,
} from "../../../agent-sdk-types.js";

import { toDiagnosticErrorMessage } from "../../diagnostic-utils.js";

import { runProviderTurn } from "../../provider-runner.js";

import { composeSystemPromptParts } from "../../../system-prompt.js";
import { raceProviderRefreshAbort } from "../../../provider-refresh-deadline.js";

import { type V2Connection } from "./runtime.js";
import { modelRef, modesFromV2 } from "./mapping.js";

import { V2_CAPABILITIES } from "./capabilities.js";
import { controls } from "./configuration.js";
import { commands } from "./commands.js";
import { messages } from "./history.js";
import { SessionPermissions } from "./permissions.js";
import { SessionUsage } from "./usage.js";

export class OpenCodeV2Session implements AgentSession {
  readonly provider = "opencode";
  readonly capabilities = V2_CAPABILITIES;
  private readonly listeners = new Set<(event: AgentStreamEvent) => void>();
  private readonly timeline: V2Timeline;
  private readonly abort = new AbortController();
  private readonly permissions: SessionPermissions;
  private readonly turns: SessionTurns;
  private readonly children: SessionChildren;
  private readonly usage: SessionUsage;
  private stream: Promise<void> | null = null;
  private streamAbort = new AbortController();
  private exited = false;
  private reconnecting: Promise<void> | null = null;
  private launchEnv: Record<string, string> | undefined;
  private sync: Promise<void> = Promise.resolve();
  private dirty = false;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private managedCompactionRunning = false;
  private unconfirmedCompaction = false;
  private readonly managedCompactionIds = new Set<string>();
  private history: SessionMessageInfo[] = [];
  private readonly background: OpenCodeBackgroundInventory;
  private modes: AgentMode[] = [];
  constructor(
    private connection: V2Connection,
    private info: SessionInfo,
    private readonly config: AgentSessionConfig,
    private readonly logger: Logger,
    private readonly persist: boolean,
    private readonly requiresPaseoPlugin: boolean,
    private readonly unbind?: () => void,
    bindChild?: (id: string) => void,
    private readonly acquire?: () => Promise<V2Connection>,
    private readonly moved?: (connection: V2Connection) => void,
    private readonly images?: AgentImageStore,
  ) {
    this.timeline = new V2Timeline(true, images);
    this.background = new OpenCodeBackgroundInventory({
      id: info.id,
      cwd: config.cwd,
      emit: (event) => this.emit(event),
      report: (error) =>
        this.logger.warn(
          { error: toDiagnosticErrorMessage(error) },
          "OpenCode background inventory failed",
        ),
    });
    this.permissions = new SessionPermissions(
      () => this.client,
      info.id,
      config,
      (event) => this.emit(event),
    );
    this.children = new SessionChildren({
      client: () => this.client,
      id: info.id,
      emit: (event) => this.emit(event),
      reconcilePermissions: (id) => this.permissions.reconcile(id),
      bindChild,
      images,
    });
    this.turns = new SessionTurns({
      client: () => this.client,
      id: info.id,
      cwd: config.cwd,
      signal: this.abort.signal,
      emit: (event) => this.emit(event),
      reconcile: async () => {
        await this.reconcile();
        return { info: this.info, history: this.history };
      },
      reportReconciliationError: (error) =>
        this.logger.warn(
          { error: toDiagnosticErrorMessage(error) },
          "OpenCode turn reconciliation failed; retrying",
        ),
      clearPermissions: async () => {
        for (const request of this.permissions.list())
          await this.permissions.respondToPermission(request.id, {
            behavior: "deny",
            message:
              "The user answered with a message instead of approving. Their message follows.",
          });
      },
    });
    this.usage = new SessionUsage({
      client: () => this.client,
      cwd: config.cwd,
      info: () => this.info,
      emit: (event) => this.emit(event),
      reportError: (error) =>
        this.logger.warn(
          { error: toDiagnosticErrorMessage(error) },
          "OpenCode context usage update failed",
        ),
    });
  }
  get id() {
    return this.info.id;
  }
  get controls() {
    return controls;
  }
  private get client() {
    return this.connection.client;
  }
  async initialize(environment?: Record<string, string>) {
    // OpenCode replaces the whole local shell environment, rather than overlaying it.
    this.launchEnv = environment;
    this.watchExit(this.connection);
    await this.configureConnection();
    const location = { directory: this.config.cwd };
    this.modes = modesFromV2((await this.client.agent.list({ location })).data);
    await this.timeline.messages(await messages(this.client, this.id), () => {});
    await this.startStream();
    await this.children.reconcile(this.id);
  }
  private watchExit(connection: V2Connection) {
    void connection.exited.then((error) => {
      if (this.closed || this.connection !== connection) return undefined;
      this.exited = true;
      this.background.disconnect(true);
      this.streamAbort.abort(error);
      this.turns.fail(error);
      return undefined;
    });
  }
  private async configureConnection() {
    const location = { directory: this.config.cwd };
    await this.connection.bindSession(this.id, this.config.cwd);
    await waitForLocationReady({ client: this.client, location, signal: this.abort.signal });
    if (this.requiresPaseoPlugin)
      await awaitPaseoPlugin({ client: this.client, location, signal: this.abort.signal });
    for (const [server, config] of Object.entries(this.config.mcpServers ?? {})) {
      await this.client.mcp.add({
        server,
        location,
        config:
          config.type === "stdio"
            ? {
                type: "local",
                command: [config.command, ...(config.args ?? [])],
                environment: config.env,
                codemode: false,
              }
            : {
                type: "remote",
                url: config.url,
                headers: config.headers,
                oauth: false,
                codemode: false,
              },
      });
      await this.awaitMcp(server);
    }
    const system = composeSystemPromptParts(
      this.config.systemPrompt,
      this.config.daemonAppendSystemPrompt,
    );
    if (system)
      await this.client.session.instructions.entry.put({
        sessionID: this.id,
        key: "paseo",
        value: system,
      });
  }
  private async startStream() {
    let ready!: () => void;
    let fail!: (error: unknown) => void;
    const first = new Promise<void>((resolve, reject) => {
      ready = resolve;
      fail = reject;
    });
    this.stream = this.consume(ready, fail);
    await raceProviderRefreshAbort(
      AbortSignal.any([this.abort.signal, AbortSignal.timeout(30_000)]),
      first,
    );
  }
  private async reconnectIfExited() {
    if (this.closed) throw new Error("OpenCode session is closed");
    if (!this.exited) return;
    this.reconnecting ??= this.reconnect().finally(() => {
      this.reconnecting = null;
    });
    await this.reconnecting;
  }
  private async reconnect() {
    if (!this.acquire) throw new Error("OpenCode helper server exited");
    await this.stream;
    await this.sync.catch(() => undefined);
    await this.connection
      .unbindSession(this.id, this.config.cwd)
      .catch((error: unknown) =>
        this.logger.warn({ error }, "Could not unbind the OpenCode Paseo bridge"),
      );
    const next = await this.acquire();
    if (this.closed) {
      await next.release();
      throw new Error("OpenCode session is closed");
    }
    const old = this.connection;
    this.connection = next;
    this.streamAbort = new AbortController();
    this.exited = false;
    this.watchExit(next);
    try {
      await this.configureConnection();
      await this.startStream();
    } catch (error) {
      this.connection = old;
      this.exited = true;
      this.streamAbort.abort();
      await next.release();
      throw error;
    }
    this.moved?.(next);
    await old.release();
  }
  subscribe(callback: (event: AgentStreamEvent) => void) {
    this.listeners.add(callback);
    const background = this.background.snapshot();
    if (background) callback(background);
    // Reopening can adopt an execution during initialization, before its caller
    // can subscribe. Deliver that live turn so it remains visible and interruptible.
    if (this.turns.id)
      callback({ type: "turn_started", provider: "opencode", turnId: this.turns.id });
    return () => {
      this.listeners.delete(callback);
    };
  }
  private async awaitMcp(server: string) {
    const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(30_000)]);
    while (true) {
      const catalog = await this.client.mcp.list(
        { location: { directory: this.config.cwd } },
        { signal },
      );
      const entry = catalog.data.find((item) => item.name === server);
      if (entry?.status.status === "connected") return;
      if (entry && entry.status.status !== "pending") {
        const reason = entry.status.status === "failed" ? entry.status.error : entry.status.status;
        throw new Error(`OpenCode MCP server ${server} failed to connect: ${reason}`);
      }
      await delay(50, undefined, { signal });
    }
  }
  private emit(event: AgentStreamEvent) {
    for (const listener of this.listeners) listener(event);
  }
  private emitTimeline(event: AgentStreamEvent) {
    this.emit({ ...event, ...(this.turns.id ? { turnId: this.turns.id } : {}) });
  }
  async *streamHistory() {
    await this.reconnectIfExited();
    const history = new V2Timeline(false, this.images);
    const events: AgentStreamEvent[] = [];
    await history.messages(await messages(this.client, this.id), (event) => {
      events.push(event);
    });
    yield* events;
  }
  async getRuntimeInfo() {
    await this.reconnectIfExited();
    this.info = await this.client.session.get({ sessionID: this.id });
    return {
      provider: "opencode",
      sessionId: this.id,
      model: this.info.model ? `${this.info.model.providerID}/${this.info.model.id}` : null,
      modeId: this.info.agent ?? null,
      thinkingOptionId: this.info.model?.variant ?? null,
    };
  }
  async getAvailableModes() {
    return this.modes;
  }
  async getCurrentMode() {
    return this.info.agent ?? null;
  }
  async setMode(modeId: string) {
    await this.reconnectIfExited();
    await this.client.session.switchAgent({ sessionID: this.id, agent: modeId });
    this.info.agent = modeId;
    this.config.modeId = modeId;
    this.emit({
      type: "mode_changed",
      provider: "opencode",
      currentModeId: modeId,
      availableModes: this.modes,
    });
  }
  async setModel(model: string | null) {
    await this.reconnectIfExited();
    const location = { directory: this.config.cwd };
    const selected = model ? modelRef(model) : (await this.client.model.default({ location })).data;
    if (!selected) throw new Error("OpenCode has no default model");
    const catalog = await this.client.model.list({ location });
    const target = catalog.data.find(
      (entry) =>
        entry.enabled && entry.providerID === selected.providerID && entry.id === selected.id,
    );
    if (!target)
      throw new Error(`OpenCode model unavailable: ${selected.providerID}/${selected.id}`);
    const retainedVariant = this.config.thinkingOptionId;
    const variant =
      retainedVariant !== "default" && target.variants.some((entry) => entry.id === retainedVariant)
        ? retainedVariant
        : undefined;
    const nextModel = {
      id: selected.id,
      providerID: selected.providerID,
      ...(variant ? { variant } : {}),
    };
    await this.client.session.switchModel({ sessionID: this.id, model: nextModel });
    this.info.model = nextModel;
    this.config.model = model ?? undefined;
    this.config.thinkingOptionId = variant;
    this.emit({
      type: "thinking_option_changed",
      provider: "opencode",
      thinkingOptionId: variant ?? null,
    });
    this.emit({
      type: "model_changed",
      provider: "opencode",
      runtimeInfo: {
        provider: "opencode",
        sessionId: this.id,
        model: `${selected.providerID}/${selected.id}`,
        modeId: this.info.agent ?? null,
        thinkingOptionId: variant ?? null,
      },
    });
    return { model: `${selected.providerID}/${selected.id}` };
  }

  async setThinkingOption(variant: string | null) {
    await this.reconnectIfExited();
    const model = this.info.model;
    if (!model) throw new Error("Select an OpenCode model before changing its variant");
    await this.client.session.switchModel({
      sessionID: this.id,
      model: { id: model.id, providerID: model.providerID, ...(variant ? { variant } : {}) },
    });
    this.config.thinkingOptionId = variant ?? undefined;
    this.info = await this.client.session.get({ sessionID: this.id });
    this.emit({ type: "thinking_option_changed", provider: "opencode", thinkingOptionId: variant });
  }
  /** The agent manager sends one apply at a time, so a failed one restores exactly what it changed. */
  async applyOptions(options: ProviderOptions): Promise<void> {
    assertChangesAreLive({
      provider: "opencode",
      patch: options,
      current: this.config.providerOptions,
      live: ["auto_accept"],
    });
    const next = validateProviderOptions(
      "opencode",
      OpenCodeProviderOptionsSchema,
      applyProviderOptionsPatch({ options: this.config.providerOptions, patch: options }),
    );
    if (!("auto_accept" in options)) return;
    const value = next?.auto_accept === true;
    const previous = this.config.providerOptions;
    this.config.providerOptions = { ...previous, auto_accept: value };
    try {
      if (value && !this.config.toolPolicy)
        for (const request of this.permissions.list())
          if (request.kind !== "question")
            await this.respondToPermission(request.id, { behavior: "allow" });
    } catch (error) {
      // A rejected apply stores nothing, so the running session keeps asking as it did.
      this.config.providerOptions = previous;
      throw error;
    }
  }
  async listCommands() {
    await this.reconnectIfExited();
    return commands(this.client, this.config.cwd);
  }
  describePersistence(): AgentPersistenceHandle {
    return {
      provider: "opencode",
      sessionId: this.id,
      nativeHandle: this.id,
      metadata: { ...this.config },
    };
  }
  run(prompt: AgentPromptInput, options?: AgentRunOptions) {
    return runProviderTurn({
      prompt,
      runOptions: options,
      startTurn: this.startTurn.bind(this),
      subscribe: this.subscribe.bind(this),
      getSessionId: () => this.id,
      reduceFinalText: ({ current, item }) =>
        item.type === "assistant_message" ? current + item.text : current,
    });
  }
  async canRunAutomaticCompaction(): Promise<boolean> {
    if (this.closed || this.managedCompactionRunning || this.turns.id) return false;
    const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(5_000)]);
    try {
      await this.reconnectIfExited();
      const client = this.client;
      const entries = await client.config?.get(
        { location: { directory: this.config.cwd } },
        { signal },
      );
      const settings = entries?.flatMap((entry) =>
        entry.type === "document" ? [entry.info.compaction?.auto] : [],
      );
      // The v2 API returns layered config documents, not one merged policy.
      // Explicit conflict/absence falls back to the provider's own compaction.
      if (!settings?.includes(true) || settings.includes(false)) return false;
      await this.assertNoUnconfirmedCompaction(client, signal);
      const { data } = await client.message.list(
        { sessionID: this.id, order: "desc", limit: 20 },
        { signal },
      );
      // Avoid an extra request when OpenCode already compacted after its most
      // recent model call and the manager's recorded usage still reflects it.
      return (
        data.find((item) => item.type === "assistant" || item.type === "compaction")?.type ===
        "assistant"
      );
    } catch {
      return false;
    }
  }
  async runManagedCompaction(): Promise<void> {
    if (this.closed || this.managedCompactionRunning || this.turns.id) {
      throw new Error("OpenCode session is not idle");
    }
    this.managedCompactionRunning = true;
    const inputId = createOpenCodeMessageId();
    const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(90_000)]);
    try {
      await this.reconnectIfExited();
      const client = this.client;
      await this.connection.bindSession(this.id, this.config.cwd);
      const native = await client.session.get({ sessionID: this.id }, { signal });
      if (native.id !== this.id || !native.model) {
        throw new Error("OpenCode could not verify the native session and selected model");
      }
      const selection = { ...native.model };
      if (
        this.turns.id ||
        (await raceProviderRefreshAbort(signal, client.session.active({ signal })))[this.id]
      ) {
        throw new Error("OpenCode session is not idle");
      }
      if (this.unconfirmedCompaction) {
        await this.assertNoUnconfirmedCompaction(client, signal);
      }
      this.managedCompactionIds.add(inputId);
      this.unconfirmedCompaction = true;
      const receipt = await client.session.compact({ sessionID: this.id, id: inputId }, { signal });
      if (
        receipt.id !== inputId ||
        receipt.sessionID !== this.id ||
        receipt.type !== "compaction"
      ) {
        throw new Error("OpenCode returned a mismatched compaction receipt");
      }

      await this.waitForManagedCompaction({ client, inputId, signal });
      // The provider can use a separately configured compactor model or
      // opaque provider state. The session's selected model must not change.
      const settled = await client.session.get({ sessionID: this.id }, { signal });
      if (
        settled.id !== native.id ||
        settled.model?.providerID !== selection.providerID ||
        settled.model.id !== selection.id ||
        settled.model.variant !== selection.variant
      ) {
        throw new Error("OpenCode session or selected model changed during compaction");
      }
      await this.turns.discardManagedExecution(signal);
      this.unconfirmedCompaction = false;
      await raceProviderRefreshAbort(signal, this.reconcile());
    } finally {
      this.managedCompactionRunning = false;
    }
  }
  private async waitForManagedCompaction(input: {
    client: V2Connection["client"];
    inputId: string;
    signal: AbortSignal;
  }): Promise<void> {
    const { client, inputId, signal } = input;
    // The compaction input ID is also the native compaction history ID.
    // Only that exact record can settle this operation.
    for (;;) {
      signal.throwIfAborted();
      if (this.client !== client) {
        throw new Error("OpenCode connection changed before compaction could be verified");
      }
      const { data } = await client.message.list(
        { sessionID: this.id, order: "desc", limit: 20 },
        { signal },
      );
      const result = data.find((item) => item.type === "compaction" && item.id === inputId);
      if (result?.type !== "compaction" || result.status === "running") {
        await delay(500, undefined, { signal });
        continue;
      }
      if (result.status === "failed") throw new Error(result.error.message);
      if (
        result.reason !== "manual" ||
        (!result.summary.trim() &&
          !Object.keys(result.providerState ?? {}).length &&
          !result.providerContext)
      ) {
        throw new Error("OpenCode did not confirm the expected native compaction");
      }
      if ((await raceProviderRefreshAbort(signal, client.session.active({ signal })))[this.id]) {
        await delay(500, undefined, { signal });
        continue;
      }

      return;
    }
  }
  async startTurn(prompt: AgentPromptInput, options?: AgentRunOptions) {
    await this.reconnectIfExited();
    await this.connection.bindSession(this.id, this.config.cwd);
    if (this.managedCompactionRunning) throw new Error("OpenCode compaction is active");
    if (this.unconfirmedCompaction) {
      const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(5_000)]);
      await this.assertNoUnconfirmedCompaction(this.client, signal);
      if (this.managedCompactionRunning) throw new Error("OpenCode compaction is active");
      this.unconfirmedCompaction = false;
    }
    return this.turns.startTurn(prompt, options);
  }
  private async assertNoUnconfirmedCompaction(
    client: V2Connection["client"],
    signal: AbortSignal,
  ): Promise<void> {
    const pending = await client.session.inbox.list({ sessionID: this.id }, { signal });
    const active = await raceProviderRefreshAbort(signal, client.session.active({ signal }));
    if (
      this.client !== client ||
      active[this.id] ||
      pending.some((item) => item.type === "compaction")
    ) {
      throw new Error("OpenCode compaction has not finished");
    }
  }
  steerActiveTurn(prompt: AgentPromptInput, options: SteerActiveTurnOptions): Promise<SteerResult> {
    return this.turns.steerActiveTurn(prompt, options);
  }
  stopBackgroundWork(id: string) {
    return this.background.stopItem(id);
  }
  interrupt() {
    return this.turns.interrupt();
  }
  async revertBoth(input: { messageId: string }) {
    await this.interrupt();
    await this.reconnectIfExited();
    await this.client.session.revert.stage({
      sessionID: this.id,
      messageID: input.messageId,
      files: true,
    });
    await this.client.session.revert.commit({ sessionID: this.id });
  }
  getPendingPermissions() {
    return [...this.permissions.list()];
  }
  async respondToPermission(requestId: string, response: AgentPermissionResponse) {
    await this.reconnectIfExited();
    const deniesOwnRequest =
      response.behavior === "deny" && this.permissions.isOwnedBy(requestId, this.id);
    await this.permissions.respondToPermission(requestId, response);
    if (deniesOwnRequest) this.turns.requestDenied();
  }
  private async reconcileSnapshot() {
    const [info, history] = await Promise.all([
      this.client.session.get({ sessionID: this.id }),
      messages(this.client, this.id),
    ]);
    this.info = info;
    this.history = history;
    await this.timeline.messages(
      history.filter(
        (item) => item.type !== "compaction" || !this.managedCompactionIds.has(item.id),
      ),
      (event) => this.emitTimeline(event),
    );
    await this.permissions.reconcile(this.id);
  }
  private async reconcile() {
    this.dirty = true;
    this.sync = this.sync.catch(() => undefined).then(() => this.drainReconciliation());
    return this.sync;
  }
  private async drainReconciliation() {
    while (this.dirty && !this.closed) {
      this.dirty = false;
      await this.reconcileSnapshot();
    }
  }
  private async reconcileConnection() {
    await this.connection.bindSession(this.id, this.config.cwd);
    // Session environments are process-local. Reapply this agent's snapshot before
    // reconciling a new connection, including event-stream reconnections.
    if (this.launchEnv)
      await this.client.session.environment({ sessionID: this.id, variables: this.launchEnv });
    await this.reconcile();
    await this.children.reconcile(this.id);
    if (!this.managedCompactionRunning) await this.turns.reconcile();
  }
  private scheduleReconcile() {
    if (this.refreshTimer || this.closed) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      void this.reconcile().catch((error: unknown) =>
        this.logger.warn(
          { error: toDiagnosticErrorMessage(error) },
          "OpenCode reconciliation failed",
        ),
      );
    }, 25);
  }
  private observeOwnEvent(event: import("@opencode/client").OpenCodeEvent) {
    if (event.type === "form.created" && event.data.form.sessionID === this.id) {
      this.scheduleReconcile();
      return;
    }
    if (!("sessionID" in event.data) || event.data.sessionID !== this.id) return;
    if (event.type === "session.text.started" || event.type === "session.reasoning.started") {
      if (event.type === "session.text.started" && this.turns.hasStructuredOutput) return;
      this.timeline.startPart({
        ...event.data,
        type: event.type === "session.text.started" ? "text" : "reasoning",
      });
      return;
    }
    if (event.type === "session.text.delta" || event.type === "session.reasoning.delta") {
      const isText = event.type === "session.text.delta";
      // A structured-output turn supplies its answer through a tool, so streamed
      // prose is not part of the result and must not reach the timeline.
      if (isText && this.turns.hasStructuredOutput) return;
      const streamed = this.timeline.delta({
        assistantMessageID: event.data.assistantMessageID,
        ordinal: event.data.ordinal,
        delta: event.data.delta,
        type: isText ? "text" : "reasoning",
      });
      if (streamed) this.emitTimeline(streamed);
      return;
    }
    this.permissions.observe(event);
    this.usage.observe(event);
    if (!this.managedCompactionRunning) this.turns.observe(event);
    this.scheduleReconcile();
  }
  private async consume(ready: () => void, fail: (error: unknown) => void) {
    const signal = AbortSignal.any([this.abort.signal, this.streamAbort.signal]);
    let connected = false;
    while (!this.closed && !signal.aborted) {
      try {
        for await (const event of this.client.event.subscribe({ signal })) {
          if (this.closed || signal.aborted) return;
          if (event.type === "server.connected") {
            this.timeline.resetStreams();
            await this.reconcileConnection();
            signal.throwIfAborted();
            this.background.start(this.client);
            connected = true;
            ready();
          }
          this.background.observe(event);
          await this.children.observe(event);
          this.observeOwnEvent(event);
        }
        if (!connected) throw new Error("OpenCode event stream ended before connecting");
      } catch (error) {
        if (this.closed || signal.aborted) return;
        if (!connected) {
          fail(error);
          return;
        }
        this.logger.warn(
          { error: toDiagnosticErrorMessage(error) },
          "OpenCode event stream interrupted; reconciling on reconnect",
        );
      }
      this.background.disconnect();
      await delay(100, undefined, { signal }).catch(() => undefined);
    }
  }
  async canStopRuntime(): Promise<boolean> {
    if (this.closed || this.exited || this.reconnecting || this.turns.id || this.dirty)
      return false;
    const request = { signal: AbortSignal.timeout(10_000) };
    // Active executions are server-wide. Releasing the last lease must not stop an
    // autonomous execution merely because it belongs to another session or location.
    if (Object.keys(await this.client.session.active(request)).length > 0) return false;
    const family = new Map([[this.info.id, this.info]]);
    const directories = new Set<string>();
    for (const info of family.values()) {
      if ((await this.client.session.inbox.list({ sessionID: info.id }, request)).length)
        return false;
      directories.add(info.location.directory);
      let cursor: string | undefined;
      do {
        const page = await this.client.session.list(
          { ...(cursor ? { cursor } : { parentID: info.id }), limit: 100 },
          request,
        );
        for (const child of page.data) family.set(child.id, child);
        cursor = page.cursor.next ?? undefined;
      } while (cursor);
    }
    for (const directory of directories) {
      const shells = await this.client.shell.list({ location: { directory } }, request);
      if (shells.data.some((shell) => shell.status === "running")) return false;
    }
    return !this.turns.id && !this.dirty;
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.abort.abort();
    this.turns.close();
    this.streamAbort.abort();
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.background.disconnect();
    await this.stream;
    await this.reconnecting?.catch(() => undefined);
    await this.sync.catch(() => undefined);
    await this.connection
      .unbindSession(this.id, this.config.cwd)
      .catch((error: unknown) =>
        this.logger.warn({ error }, "Could not unbind the OpenCode Paseo bridge"),
      );
    this.unbind?.();
    try {
      if (!this.persist) await this.client.session.remove({ sessionID: this.id });
    } finally {
      await this.connection.release();
    }
    this.listeners.clear();
  }
}
