import type { AvatarActionAudit } from "@getpaseo/protocol/avatar-gesture";

const FRESH_MS = 1500;
const CUE_MS = 8000;

export interface NativeTouchSample {
  known: boolean;
  inputActive: boolean;
  outputActive: boolean;
}

interface PendingCue {
  revision: number;
  input: AvatarActionAudit;
  signal: AbortSignal;
  validate(): Promise<boolean>;
  abort(): void;
  timer: ReturnType<typeof setTimeout>;
}

/** Context admission is already complete. This optional latest cue never changes its ACK. */
export class NativeTouchCues {
  private revision = 0;
  private pending: PendingCue | null = null;
  private inFlight = false;
  private closed = false;
  private readonly unsubscribe: () => void;

  private readonly activity: NativeTouchActivity;
  private readonly valid: () => boolean;
  private readonly send: (input: AvatarActionAudit, signal: AbortSignal) => Promise<void>;
  private readonly failed: (error: unknown, input: AvatarActionAudit) => void;

  constructor(
    activity: NativeTouchActivity,
    valid: () => boolean,
    send: (input: AvatarActionAudit, signal: AbortSignal) => Promise<void>,
    failed: (error: unknown, input: AvatarActionAudit) => void,
  ) {
    this.activity = activity;
    this.valid = valid;
    this.send = send;
    this.failed = failed;
    this.unsubscribe = activity.subscribe(() => {
      if (activity.state() === "unknown") this.clearPending();
      else void this.drain();
    });
  }

  begin(): number {
    this.clearPending();
    return ++this.revision;
  }

  async tryDispatch(
    revision: number,
    input: AvatarActionAudit,
    signal: AbortSignal,
    validate: () => Promise<boolean>,
  ): Promise<boolean> {
    const current = () =>
      !this.closed &&
      revision === this.revision &&
      !signal.aborted &&
      this.valid() &&
      Date.now() - input.receivedAt <= CUE_MS;
    if (!current() || this.inFlight || this.activity.state() !== "quiet") return false;
    if (!(await validate()) || !current() || this.inFlight || this.activity.state() !== "quiet")
      return false;
    try {
      this.activity.reserve();
    } catch {
      return false;
    }
    this.inFlight = true;
    try {
      await this.send(input, signal);
      return true;
    } finally {
      this.inFlight = false;
      void this.drain();
    }
  }

  defer(
    revision: number,
    input: AvatarActionAudit,
    signal: AbortSignal,
    validate: () => Promise<boolean>,
  ): void {
    if (
      this.closed ||
      revision !== this.revision ||
      signal.aborted ||
      !this.valid() ||
      Date.now() - input.receivedAt >= CUE_MS ||
      this.activity.state() === "unknown"
    )
      return;
    const abort = () => {
      if (this.pending === pending) this.clearPending();
    };
    const pending: PendingCue = {
      revision,
      input,
      signal,
      validate,
      abort,
      timer: setTimeout(abort, Math.max(0, input.receivedAt + CUE_MS - Date.now())),
    };
    pending.timer.unref();
    this.pending = pending;
    signal.addEventListener("abort", abort, { once: true });
    void this.drain();
  }

  close(): void {
    this.closed = true;
    ++this.revision;
    this.unsubscribe();
    this.clearPending();
  }

  private clearPending(): void {
    const pending = this.pending;
    this.pending = null;
    if (!pending) return;
    clearTimeout(pending.timer);
    pending.signal.removeEventListener("abort", pending.abort);
  }

  private async drain(): Promise<void> {
    const pending = this.pending;
    if (!pending || this.inFlight || this.activity.state() !== "quiet") return;
    // Remove before asynchronous validation: a superseding touch or renewed speech
    // cannot replay this cue. Its nonverbal context/audit remain admitted.
    this.clearPending();
    try {
      await this.tryDispatch(pending.revision, pending.input, pending.signal, pending.validate);
    } catch (error) {
      this.failed(error, pending.input);
    }
  }
}

/** Socket/call-owned observations, never an assertion that the user heard audio. */
export class NativeTouchActivity {
  private sequence = 0;
  private sample: NativeTouchSample | null = null;
  private observedAt = -Infinity;
  private reservedUntil = 0;
  private outputObserved = false;
  private closed = false;
  private timer?: ReturnType<typeof setTimeout>;
  private listeners = new Set<() => void>();

  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  update(sequence: number, sample: NativeTouchSample): void {
    if (this.closed || sequence <= this.sequence) throw new Error("Stale native voice activity");
    this.sequence = sequence;
    this.sample = { ...sample };
    this.observedAt = this.now();
    if (sample.known && this.reservedUntil > this.now()) {
      if (sample.outputActive) this.outputObserved = true;
      else if (this.outputObserved) this.reservedUntil = 0;
    }
    this.changed();
  }

  state(): "unknown" | "busy" | "quiet" {
    if (this.closed || !this.sample?.known || this.now() - this.observedAt >= FRESH_MS)
      return "unknown";
    return this.sample.inputActive || this.sample.outputActive || this.reservedUntil > this.now()
      ? "busy"
      : "quiet";
  }

  /** Reserve BEFORE RPC acceptance; quiet heartbeats cannot dispatch another cue. */
  reserve(): void {
    if (this.state() !== "quiet") throw new Error("Native voice is no longer quiet");
    this.reservedUntil = this.now() + CUE_MS;
    this.outputObserved = false;
    this.changed();
  }

  subscribe(callback: () => void): () => void {
    this.listeners.add(callback);
    if (this.state() !== "busy") queueMicrotask(callback);
    return () => this.listeners.delete(callback);
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    for (const listener of this.listeners) listener();
    this.listeners.clear();
  }

  private changed(): void {
    clearTimeout(this.timer);
    if (this.state() !== "busy") for (const listener of this.listeners) listener();
    const expiry = Math.min(
      this.observedAt + FRESH_MS,
      this.reservedUntil > this.now() ? this.reservedUntil : Infinity,
    );
    if (!this.closed && expiry > this.now()) {
      this.timer = setTimeout(() => this.changed(), expiry - this.now());
      this.timer.unref();
    }
  }
}
