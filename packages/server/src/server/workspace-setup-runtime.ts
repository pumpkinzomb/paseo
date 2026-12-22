export type WorkspaceSetupOperation = (signal: AbortSignal) => Promise<void>;

interface WorkspaceSetupRun {
  autonomous: boolean;
  controller: AbortController;
  completion: Promise<void>;
}

export class WorkspaceSetupRuntime {
  beforeStart?: (workspaceId: string) => void;
  private readonly runs = new Map<string, WorkspaceSetupRun>();
  isRunning(workspaceId: string) {
    return this.runs.has(workspaceId);
  }

  isAutonomousSetup(workspaceId: string) {
    return this.runs.get(workspaceId)?.autonomous === true;
  }

  start(
    workspaceId: string,
    operation: WorkspaceSetupOperation,
    admitAutonomous?: () => () => void,
  ): void {
    if (this.runs.has(workspaceId))
      throw new Error("Task setup is already running or awaiting writer closure");
    const release = admitAutonomous?.();
    if (!admitAutonomous) this.beforeStart?.(workspaceId);
    const controller = new AbortController();
    const run: WorkspaceSetupRun = {
      autonomous: Boolean(admitAutonomous),
      controller,
      completion: Promise.resolve(),
    };
    this.runs.set(workspaceId, run);
    run.completion = Promise.resolve()
      .then(() => operation(controller.signal))
      .catch(() => undefined)
      .finally(() => {
        release?.();
        if (this.runs.get(workspaceId) === run) {
          this.runs.delete(workspaceId);
        }
      });
  }

  async wait(workspaceId: string, maxMs: number, signal?: AbortSignal): Promise<boolean> {
    const run = this.runs.get(workspaceId);
    if (!run) return true;
    if (maxMs <= 0 || signal?.aborted) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort: (() => void) | undefined;
    try {
      return await Promise.race([
        run.completion.then(() => true),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), maxMs);
          abort = () => resolve(false);
          signal?.addEventListener("abort", abort, { once: true });
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      if (abort) signal?.removeEventListener("abort", abort);
    }
  }

  async stop(workspaceId: string): Promise<void> {
    const run = this.runs.get(workspaceId);
    if (!run) {
      return;
    }
    run.controller.abort();
    await run.completion;
  }
}
