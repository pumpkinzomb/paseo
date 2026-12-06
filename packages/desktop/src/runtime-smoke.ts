import path from "node:path";

export const SMOKE_FLAG = "--paseo-runtime-smoke";

export function smokeOutputParent(argv: string[], env: NodeJS.ProcessEnv): string | null {
  const flags = argv.filter((arg) => arg.startsWith(SMOKE_FLAG));
  if (!flags.length) return null;
  if (flags.length !== 1 || !flags[0]?.startsWith(`${SMOKE_FLAG}=`)) {
    throw new Error("Expected --paseo-runtime-smoke=/absolute/owned/output-directory");
  }
  const launchArgs = argv[0]?.startsWith(SMOKE_FLAG) ? argv : argv.slice(1);
  if (launchArgs.some((arg) => arg !== flags[0])) {
    throw new Error("Smoke mode refuses additional CLI or Chromium switches");
  }
  const parent = flags[0].slice(SMOKE_FLAG.length + 1);
  if (!path.isAbsolute(parent) || path.resolve(parent) !== parent) {
    throw new Error("Smoke output directory must be an absolute canonical path");
  }
  for (const key of Object.keys(env)) {
    if (
      env[key] &&
      (key.startsWith("PASEO_") ||
        key.startsWith("EXPO_") ||
        key.startsWith("ELECTRON_") ||
        key === "NODE_OPTIONS")
    ) {
      throw new Error(`Smoke mode refuses inherited runtime configuration: ${key}`);
    }
  }
  return parent;
}

export interface SmokeInstance {
  pid: number;
  startedAt: string;
  listen: string | null;
}

export interface RuntimeSmokePorts {
  start(
    signal: AbortSignal,
    acquired: (instance: SmokeInstance) => void,
  ): Promise<{ spawned: boolean; instance: SmokeInstance }>;
  read(): Promise<SmokeInstance | null>;
  pause(signal: AbortSignal): Promise<void>;
  probe(listen: string, signal: AbortSignal): Promise<void>;
  closeClient(): void;
  stop(instance: SmokeInstance): Promise<void>;
}

// Ownership is captured before readiness. A published lock with listen:null is
// normal during startup; neither health nor the SDK may run against it yet.
export async function runRuntimeSmoke(
  ports: RuntimeSmokePorts,
  signal: AbortSignal,
): Promise<void> {
  let owned: SmokeInstance | undefined;
  try {
    const launch = await ports.start(signal, (instance) => {
      owned = instance;
    });
    if (!launch.spawned || !owned || !sameInstance(owned, launch.instance)) {
      throw new Error("Smoke mode refuses daemon adoption");
    }
    while (true) {
      signal.throwIfAborted();
      const current = await ports.read();
      if (!current || !sameInstance(owned, current))
        throw new Error("Smoke daemon ownership changed");
      if (current.listen) {
        assertSmokeListen(current.listen);
        await ports.probe(current.listen, signal);
        break;
      }
      await ports.pause(signal);
    }
  } finally {
    try {
      ports.closeClient();
    } finally {
      if (owned) await ports.stop(owned);
    }
  }
}

function sameInstance(a: SmokeInstance, b: SmokeInstance): boolean {
  return a.pid === b.pid && a.startedAt === b.startedAt;
}

export function assertSmokeListen(listen: string): void {
  const match = /^(?:127\.0\.0\.1|localhost):(\d+)$/.exec(listen);
  const port = Number(match?.[1]);
  if (!match || port < 1024 || port > 65535 || [6767, 6768, 8081, 8082, 8084].includes(port)) {
    throw new Error("Smoke daemon did not assign a safe loopback port");
  }
}

export async function smokeAbortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let aborted: (() => void) | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        aborted = () => reject(signal.reason);
        signal.addEventListener("abort", aborted, { once: true });
      }),
    ]);
  } finally {
    if (aborted) signal.removeEventListener("abort", aborted);
  }
}

export function dispatchDesktopRuntime<T>(
  argv: string[],
  launches: { normal(): T; quiet(): T },
): T {
  return argv.some((arg) => arg.startsWith(SMOKE_FLAG)) ? launches.quiet() : launches.normal();
}
