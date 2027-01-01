import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createSmokeProfile } from "./runtime-smoke-profile.js";
import { PersistedConfigSchema } from "../../server/src/server/persisted-config.js";
import { describe, expect, it } from "vitest";
import {
  smokeAbortable,
  assertSmokeListen,
  dispatchDesktopRuntime,
  runRuntimeSmoke,
  smokeOutputParent,
  type RuntimeSmokePorts,
  type SmokeInstance,
} from "./runtime-smoke.js";

class SmokeRuntime implements RuntimeSmokePorts {
  owned = { pid: 123, startedAt: "today", listen: null };
  reads: Array<SmokeInstance | null> = [this.owned, { ...this.owned, listen: "127.0.0.1:42001" }];
  events: string[] = [];
  adopted = false;
  failure: Error | undefined;
  async start(_signal: AbortSignal, acquired: (instance: SmokeInstance) => void) {
    if (!this.adopted) acquired(this.owned);
    return { spawned: !this.adopted, instance: this.owned };
  }
  async read() {
    return this.reads.shift() ?? null;
  }
  async pause(signal: AbortSignal) {
    this.events.push("wait");
    signal.throwIfAborted();
  }
  async probe(listen: string) {
    this.events.push(`probe:${listen}`);
    if (this.failure) throw this.failure;
  }
  closeClient() {
    this.events.push("close");
  }
  async stop(instance: SmokeInstance) {
    this.events.push(`stop:${instance.pid}`);
  }
}

describe("packaged quiet runtime", () => {
  it("leaves ordinary launches on the normal GUI path", () => {
    expect(smokeOutputParent(["Paseo", "/project"], { PASEO_HOME: "/live" })).toBeNull();
  });
  it("rejects Chromium switches that could escape the isolated profile", () => {
    expect(() =>
      smokeOutputParent(
        ["Paseo", "--paseo-runtime-smoke=/tmp/output", "--disk-cache-dir=/live"],
        {},
      ),
    ).toThrow(/switches/);
  });
  it("requires an explicit opt-in and canonical output directory", () => {
    expect(smokeOutputParent(["--paseo-runtime-smoke=/tmp/output"], {})).toBe("/tmp/output");
    for (const arg of [
      "--paseo-runtime-smoke",
      "--paseo-runtime-smoke=relative",
      "--paseo-runtime-smoke=/tmp/../live",
    ]) {
      expect(() => smokeOutputParent([arg], {})).toThrow();
    }
  });
  it("rejects inherited live state, endpoints, control and Node injection", () => {
    for (const key of [
      "PASEO_HOME",
      "PASEO_LISTEN",
      "PASEO_ELECTRON_USER_DATA_DIR",
      "PASEO_INSTALLED_UPDATE_CONTROL_DIR",
      "EXPO_DEV_URL",
      "NODE_OPTIONS",
      "ELECTRON_RUN_AS_NODE",
    ]) {
      expect(() =>
        smokeOutputParent(["--paseo-runtime-smoke=/tmp/output"], { [key]: "/live" }),
      ).toThrow(/refuses/);
    }
  });
  it("waits through null listen before health and SDK, then closes and stops its child", async () => {
    const runtime = new SmokeRuntime();
    await runRuntimeSmoke(runtime, new AbortController().signal);
    expect(runtime.events).toEqual(["wait", "probe:127.0.0.1:42001", "close", "stop:123"]);
  });
  it("cleans up without opening an error window when health or SDK fails", async () => {
    const runtime = new SmokeRuntime();
    runtime.failure = new Error("SDK rejected authentication");
    await expect(runRuntimeSmoke(runtime, new AbortController().signal)).rejects.toThrow(
      /authentication/,
    );
    expect(runtime.events.slice(-2)).toEqual(["close", "stop:123"]);
  });
  it("cleans up an acquired child on a startup timeout", async () => {
    const runtime = new SmokeRuntime();
    const controller = new AbortController();
    runtime.start = async (_signal, acquired) => {
      acquired(runtime.owned);
      controller.abort(new Error("timeout"));
      controller.signal.throwIfAborted();
      return { spawned: true, instance: runtime.owned };
    };
    await expect(runRuntimeSmoke(runtime, controller.signal)).rejects.toThrow("timeout");
    expect(runtime.events).toEqual(["close", "stop:123"]);
  });
  it("cleans up on timeout while listen remains null without probing", async () => {
    const runtime = new SmokeRuntime();
    const controller = new AbortController();
    runtime.pause = async () => {
      controller.abort(new Error("readiness timeout"));
      controller.signal.throwIfAborted();
    };
    await expect(runRuntimeSmoke(runtime, controller.signal)).rejects.toThrow("readiness timeout");
    expect(runtime.events).toEqual(["close", "stop:123"]);
  });
  it("never probes or stops an adopted daemon", async () => {
    const runtime = new SmokeRuntime();
    runtime.adopted = true;
    await expect(runRuntimeSmoke(runtime, new AbortController().signal)).rejects.toThrow(
      /adoption/,
    );
    expect(runtime.events).toEqual(["close"]);
  });
  it("does not follow a replaced daemon", async () => {
    const runtime = new SmokeRuntime();
    runtime.reads = [{ ...runtime.owned, pid: 999, listen: "127.0.0.1:42001" }];
    await expect(runRuntimeSmoke(runtime, new AbortController().signal)).rejects.toThrow(
      /ownership/,
    );
    expect(runtime.events).toEqual(["close", "stop:123"]);
  });
  it("rejects production, unassigned and remote listen addresses", () => {
    for (const listen of ["127.0.0.1:0", "127.0.0.1:6767", "0.0.0.0:42001", "remote:42001"]) {
      expect(() => assertSmokeListen(listen)).toThrow();
    }
  });
});

describe("desktop entry presentation boundary", () => {
  for (const fail of [false, true]) {
    it(`never starts visible startup on quiet ${fail ? "failure" : "success"}`, async () => {
      let shows = 0;
      let focuses = 0;
      const result = dispatchDesktopRuntime(["--paseo-runtime-smoke=/tmp/output"], {
        async normal() {
          shows++;
          focuses++;
        },
        async quiet() {
          if (fail) throw new Error("startup failed");
        },
      });
      if (fail) await expect(result).rejects.toThrow("startup failed");
      else await result;
      expect({ shows, focuses }).toEqual({ shows: 0, focuses: 0 });
    });
  }
  it("finishes normal initialization synchronously before returning to Electron", () => {
    const events: string[] = [];
    dispatchDesktopRuntime(["Paseo"], {
      normal() {
        events.push("register-schemes", "open-url-listener", "activate-listener");
      },
      quiet() {
        throw new Error("unexpected smoke mode");
      },
    });
    events.push("return-to-event-loop");
    expect(events).toEqual([
      "register-schemes",
      "open-url-listener",
      "activate-listener",
      "return-to-event-loop",
    ]);
  });

  it("preserves visible startup by default", () => {
    const presentation: string[] = [];
    dispatchDesktopRuntime(["Paseo"], {
      normal() {
        presentation.push("show", "focus");
      },
      quiet() {
        throw new Error("unexpected smoke mode");
      },
    });
    expect(presentation).toEqual(["show", "focus"]);
  });
});

describe("fresh smoke profile", () => {
  it("rejects usage at the persisted top level and accepts daemon.usage", () => {
    expect(PersistedConfigSchema.safeParse({ usage: { enabled: false } }).success).toBe(false);
    expect(PersistedConfigSchema.safeParse({ daemon: { usage: { enabled: false } } }).success).toBe(
      true,
    );
  });
  it("creates independent empty homes and uses the real daemon configuration schema", () => {
    const parent = realpathSync(mkdtempSync(path.join(tmpdir(), "paseo-smoke-profile-test-")));
    try {
      expect(() => createSmokeProfile(parent, {}, [parent])).toThrow(/protected/);
      const profile = createSmokeProfile(parent, {
        PATH: "/system/bin",
        HOME: "/live",
        OPENAI_API_KEY: "never-copy",
        PASEO_HOME: "/live/paseo",
        PASEO_DEV_UPDATE_CONTROL_DIR: "/live/control",
      });
      expect(profile.env.HOME).toBe(profile.home);
      expect(profile.env.PASEO_HOME).toBe(profile.daemonHome);
      expect(profile.env.PASEO_LISTEN).toBe("127.0.0.1:0");
      expect(profile.env.OPENAI_API_KEY).toBeUndefined();
      expect(profile.env.PASEO_DEV_UPDATE_CONTROL_DIR).toBeUndefined();
      expect(readdirSync(profile.userData)).toEqual([]);
      const config = PersistedConfigSchema.parse(
        JSON.parse(readFileSync(path.join(profile.daemonHome, "config.json"), "utf8")),
      );
      expect(config.daemon?.usage?.enabled).toBe(false);
      expect(config.daemon?.relay?.enabled).toBe(false);
      expect(config.daemon?.listen).toBe("127.0.0.1:0");
      const second = createSmokeProfile(parent, {});
      expect(second.root).not.toBe(profile.root);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
  it.skipIf(process.platform === "win32")("rejects output directory symlinks", () => {
    const parent = realpathSync(mkdtempSync(path.join(tmpdir(), "paseo-smoke-link-test-")));
    try {
      const alias = path.join(parent, "alias");
      symlinkSync(parent, alias);
      expect(() => createSmokeProfile(alias, {})).toThrow(/symlinks/);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
  it("bounds readiness and SDK promises that never settle", async () => {
    const controller = new AbortController();
    const work = smokeAbortable(new Promise<never>(() => {}), controller.signal);
    controller.abort(new Error("deadline expired"));
    await expect(work).rejects.toThrow("deadline expired");
  });
});

import { installedMaintenanceMode } from "./local-update/maintenance-mode.js";

it("routes only exact maintenance operations and rejects inherited authority or debug switches", () => {
  expect(installedMaintenanceMode(["/Paseo", "--paseo-installed-maintenance=inspect"], {})).toEqual(
    { operation: "inspect" },
  );
  expect(
    installedMaintenanceMode(
      ["/Paseo", `--paseo-installed-maintenance=apply:${"a".repeat(64)}`],
      {},
    ),
  ).toEqual({ operation: "apply", digest: "a".repeat(64) });
  expect(installedMaintenanceMode(["/Paseo"], {})).toBeNull();
  for (const argv of [
    ["/Paseo", "--paseo-installed-maintenance"],
    ["/Paseo", "--paseo-installed-maintenance=apply:stale"],
    ["/Paseo", "--paseo-installed-maintenance=inspect", "--no-sandbox"],
  ])
    expect(() => installedMaintenanceMode(argv, {})).toThrow();
  for (const env of [
    { PASEO_HOME: "/live" },
    { PASEO_DISABLE_SINGLE_INSTANCE_LOCK: "1" },
    { ELECTRON_RUN_AS_NODE: "1" },
    { NODE_OPTIONS: "--require injected" },
  ])
    expect(() =>
      installedMaintenanceMode(["/Paseo", "--paseo-installed-maintenance=inspect"], env),
    ).toThrow("refuses inherited");
});

import {
  maintenanceTextConsumers,
  stableTextInventory,
} from "./local-update/maintenance-process-inventory.js";
it("uses kernel text images to catch titled daemon consumers and rejects an incomplete inventory", () => {
  const inventory =
    "p10\nftxt\nn/private/candidate.app/Contents/MacOS/Paseo\np20\nftxt\nn/private/installed.app/Contents/MacOS/Paseo Helper\np30\nftxt\nn/usr/bin/observer\n";
  expect(
    maintenanceTextConsumers(
      inventory,
      { pid: 10, executable: "/private/candidate.app/Contents/MacOS/Paseo" },
      ["/private/installed.app", "/private/candidate.app"],
    ),
  ).toEqual([20]);
  expect(() =>
    maintenanceTextConsumers(
      "p20\nftxt\nn/private/installed.app/Contents/MacOS/Paseo Helper\n",
      { pid: 10, executable: "/private/candidate.app/Contents/MacOS/Paseo" },
      ["/private/installed.app"],
    ),
  ).toThrow("live witness");
  expect(() =>
    maintenanceTextConsumers(
      "unknown",
      { pid: 10, executable: "/private/candidate.app/Contents/MacOS/Paseo" },
      [],
    ),
  ).toThrow("Unknown");
});

import { maintenanceChromiumChildren } from "./local-update/maintenance-process-inventory.js";
it("allows only the exact owner Chromium GPU/network intersection and rejects foreign or stale identities", () => {
  const startedAt = "Sun Nov 15 16:03:04 2026",
    creationTime = Date.parse(startedAt) + 15;
  const owner = { pid: 10, startedAt },
    helper = "/candidate.app/Contents/Frameworks/Paseo Helper.app/Contents/MacOS/Paseo Helper",
    profile = "/home/Library/Application Support/Paseo";
  const metrics = [
    { pid: 10, type: "Browser", creationTime },
    { pid: 11, type: "GPU", serviceName: "GPU", sandboxed: true, creationTime },
    {
      pid: 12,
      type: "Utility",
      serviceName: "network.mojom.NetworkService",
      sandboxed: true,
      creationTime,
    },
  ];
  const processes = [
    {
      pid: 11,
      parentPid: 10,
      startedAt,
      executable: helper,
      command: `${helper} --type=gpu-process --user-data-dir=${profile} --gpu-preferences=ABC= --shared-files`,
    },
    {
      pid: 12,
      parentPid: 10,
      startedAt,
      executable: helper,
      command: `${helper} --type=utility --utility-sub-type=network.mojom.NetworkService --service-sandbox-type=network --user-data-dir=${profile} --lang=en-US`,
    },
  ];
  const check = (m = metrics, p = processes) =>
    maintenanceChromiumChildren(m, p, owner, helper, profile);
  expect(check()).toEqual([11, 12]);
  const gpuWith = (extra: string) => ({
    ...processes[0],
    command: processes[0].command.replace("--type=gpu-process", "--type=gpu-process " + extra),
  });
  for (const count of ["0", "1", "10"]) {
    expect(check(metrics, [gpuWith("--gpu-recent-crash-count=" + count), processes[1]])).toEqual([
      11, 12,
    ]);
  }
  for (const extra of [
    "--gpu-recent-crash-count=-1",
    "--gpu-recent-crash-count=1.5",
    "--gpu-recent-crash-count=0 --no-sandbox",
    "--gpu-recent-crash-count=0 --gpu-recent-crash-count=1",
  ]) {
    expect(check(metrics, [gpuWith(extra), processes[1]])).toEqual([12]);
  }
  expect(
    check(metrics, [
      processes[0],
      { ...processes[1], command: processes[1].command + " --gpu-recent-crash-count=0" },
    ]),
  ).toEqual([11]);
  for (const patch of [
    { parentPid: 99 },
    { executable: "/installed.app/Helper" },
    { startedAt: "Sun Nov 15 16:03:05 2026" },
    { command: `${processes[0].command} --no-sandbox` },
    { command: `${processes[0].command} --type=renderer` },
    { command: processes[0].command.replace(profile, "/foreign") },
  ])
    expect(check(metrics, [{ ...processes[0], ...patch }, processes[1]])).toEqual([12]);
  for (const patch of [
    { type: "Tab" },
    { serviceName: "foreign" },
    { sandboxed: false },
    { creationTime: creationTime + 1000 },
  ])
    expect(check([metrics[0], { ...metrics[1], ...patch }, metrics[2]])).toEqual([12]);
  expect(check([...metrics, metrics[1]])).toEqual([12]);
  expect(check(metrics, [...processes, processes[0]])).toEqual([12]);
  expect(check([metrics[0], metrics[1], { ...metrics[2], serviceName: undefined }])).toEqual([11]);
  expect(() => check([{ ...metrics[0], creationTime: 0 }, ...metrics.slice(1)])).toThrow(
    "owner identity",
  );
});

it("requires the explicit signed precommit mode and reviewed digest at the windowless entry", () => {
  const digest = "a".repeat(64);
  expect(
    installedMaintenanceMode(["/Paseo", "--paseo-installed-maintenance=inspect-precommit"], {}),
  ).toEqual({ operation: "inspect", precommit: true });
  for (const operation of ["apply", "recover"] as const) {
    expect(
      installedMaintenanceMode(
        ["/Paseo", `--paseo-installed-maintenance=${operation}-precommit:${digest}`],
        {},
      ),
    ).toEqual({ operation, digest, precommit: true });
  }
  expect(() =>
    installedMaintenanceMode(["/Paseo", "--paseo-installed-maintenance=apply-precommit"], {}),
  ).toThrow("reviewed plan digest");
  expect(() =>
    installedMaintenanceMode(["/Paseo", "--paseo-installed-maintenance=inspect-precommit"], {
      PASEO_HOME: "/foreign",
    }),
  ).toThrow("inherited runtime configuration");
});

it("routes explicit stranded review and separate exact operator tuples, not ordinary Apply", () => {
  const oldToken = "d".repeat(32);
  const oldDigest = "e".repeat(64);
  const reviewed = "f".repeat(64);
  expect(
    installedMaintenanceMode(
      ["/Paseo", `--paseo-installed-maintenance=inspect-stranded:${oldToken}:${oldDigest}`],
      {},
    ),
  ).toEqual({
    operation: "review-stranded",
    interruptedToken: oldToken,
    interruptedDigest: oldDigest,
  });
  for (const [flag, operation] of [
    ["roll-forward-stranded", "apply"],
    ["recover-stranded", "recover"],
  ]) {
    expect(
      installedMaintenanceMode(
        ["/Paseo", `--paseo-installed-maintenance=${flag}:${oldToken}:${oldDigest}:${reviewed}`],
        {},
      ),
    ).toEqual({
      operation: "execute-stranded",
      execution: {
        operation,
        scope: {
          interruptedToken: oldToken,
          interruptedDigest: oldDigest,
          reviewedRecovery: reviewed,
        },
      },
    });
  }
  expect(() =>
    installedMaintenanceMode(
      ["/Paseo", `--paseo-installed-maintenance=roll-forward-stranded:${oldToken}:${oldDigest}`],
      {},
    ),
  ).toThrow();
});

it("rescans a transient unknown image without accepting an incomplete inventory", async () => {
  const self = { pid: 1, executable: "/self" };
  let calls = 0;
  expect(
    await stableTextInventory(
      async () => (++calls === 1 ? "p1\nn?" : "p1\nn/self\np2\nn/app/bin"),
      self,
      ["/app"],
    ),
  ).toEqual([2]);
  await expect(stableTextInventory(async () => "p1\nn/self\nn?", self, [])).rejects.toThrow(
    "Unknown",
  );
});
