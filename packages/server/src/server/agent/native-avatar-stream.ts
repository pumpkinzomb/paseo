import type { AvatarExpressionInput } from "@getpaseo/protocol/avatar-expression";

export interface NativeAvatarStreamPorts {
  accepting(): boolean;
  allowed(): Promise<boolean>;
  classify(text: string, signal: AbortSignal): Promise<AvatarExpressionInput>;
  capture(): () => boolean;
  apply(cue: AvatarExpressionInput): void;
  clear(): void;
  unavailable?(): void;
}

/** A transcript sideband only: the audio callback never waits for classification. */
export class NativeAvatarStream {
  private text = "";
  private ended = true;
  private disposed = false;
  private unavailable = false;
  private epoch = 0;
  private attempts = 0;
  private starts: number[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private request?: AbortController;
  private lastLength = 0;
  private pending = false;
  constructor(private readonly ports: NativeAvatarStreamPorts) {}

  delta(role: string, delta: string): void {
    if (this.disposed || this.unavailable) return;
    if (role === "user") {
      this.reset();
      return;
    }
    if (role !== "assistant" || !delta) return;
    // Synchronous lease gate: never retain text received while hidden or opted out.
    if (!this.ports.accepting()) {
      this.reset();
      return;
    }
    if (this.ended) {
      this.reset();
      this.ended = false;
    }
    this.text = (this.text + delta).slice(0, 512);
    if (this.text.length < 12 || this.text.length - this.lastLength < 12) return;
    this.pending = true;
    if (this.timer) return;
    const epoch = this.epoch;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.run(epoch);
    }, 450);
    this.timer.unref();
  }

  done(role: string): void {
    if (role === "user") this.reset();
    // Allow the current result a brief valid reply window; the next output owns a new epoch.
    else if (role === "assistant") this.ended = true;
  }

  cancel(): void {
    this.reset();
  }
  dispose(): void {
    this.disposed = true;
    this.reset();
  }
  private reset(): void {
    ++this.epoch;
    this.text = "";
    this.ended = true;
    this.attempts = 0;
    this.lastLength = 0;
    this.pending = false;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.request?.abort();
    this.ports.clear();
  }
  private current(epoch: number, controller: AbortController, unchanged: () => boolean): boolean {
    return !this.disposed && !controller.signal.aborted && epoch === this.epoch && unchanged();
  }
  private schedulePending(): void {
    if (this.disposed || this.unavailable || !this.pending || this.timer) return;
    const next = this.epoch;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.run(next);
    }, 450);
    this.timer.unref();
  }
  private async run(epoch: number): Promise<void> {
    if (this.disposed || this.unavailable || epoch !== this.epoch || this.request) return;
    this.pending = false;
    this.starts = this.starts.filter((time) => time > Date.now() - 60000);
    if (this.attempts >= 2 || this.starts.length >= 6) return;
    const input = this.text;
    const controller = new AbortController();
    this.request = controller;
    const stillCurrent = this.ports.capture();
    // Observed synthetic Luna latency: 1.3s warm, 3.0s cold. Audio never awaits this deadline.
    const timeout = setTimeout(() => controller.abort(), 3500);
    timeout.unref();
    try {
      if (!(await this.ports.allowed())) {
        if (epoch === this.epoch) this.reset();
        return;
      }
      if (!this.current(epoch, controller, stillCurrent)) return;
      ++this.attempts;
      this.starts.push(Date.now());
      this.lastLength = input.length;
      const cue = await this.ports.classify(input, controller.signal);
      if (
        this.current(epoch, controller, stillCurrent) &&
        (await this.ports.allowed()) &&
        this.current(epoch, controller, stillCurrent)
      )
        this.ports.apply(cue);
    } catch {
      // One unavailable/invalid model response disables this call. No paid retries or fallback model.
      if (!controller.signal.aborted) {
        this.unavailable = true;
        this.ports.unavailable?.();
      }
    } finally {
      clearTimeout(timeout);
      if (this.request === controller) this.request = undefined;
      this.schedulePending();
    }
  }
}
