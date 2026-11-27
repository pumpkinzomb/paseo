import { expect, test } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { installedDaemonEnv, stableInstalledTemp } from "./installed-daemon-env.js";

test.skipIf(process.platform !== "darwin")(
  "minimal-PATH maintenance successor discovers user tools without importing runtime overrides",
  () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "paseo-maintenance-env-"));
    try {
      const bin = path.join(home, ".local", "bin");
      mkdirSync(bin, { recursive: true, mode: 0o755 });
      writeFileSync(path.join(bin, "paseo-codex-fixture"), "#!/bin/sh\nprintf discovered", {
        mode: 0o755,
      });
      const original = {
        PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
        PASEO_INSTALLED_UPDATE_CONTROL: "1",
      };
      const env = installedDaemonEnv(original, home);
      expect(execFileSync("paseo-codex-fixture", [], { env, encoding: "utf8" })).toBe("discovered");
      expect(env.PASEO_INSTALLED_UPDATE_CONTROL).toBe("1");
      expect(original.PATH).toBe("/usr/bin:/bin:/usr/sbin:/sbin");
      expect(installedDaemonEnv(env, home).PATH).toBe(env.PATH);
      chmodSync(bin, 0o777);
      expect(installedDaemonEnv(original, home).PATH?.split(path.delimiter)).not.toContain(bin);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "darwin")(
  "persistent successors replace inherited task scratch with sanitized OS temp",
  () => {
    const original = {
      ...process.env,
      TMPDIR: "/managed/task/controller/tmp",
      TMP: "/managed/task/controller/tmp",
      TEMP: "/managed/task/controller/tmp",
    };
    const stable = stableInstalledTemp(original);
    expect(stable).toMatch(/^\/private\/var\/folders\/[^/]+\/[^/]+\/T$/);
    const result = installedDaemonEnv(original);
    expect([result.TMPDIR, result.TMP, result.TEMP]).toEqual([stable, stable, stable]);
    expect(original.TMPDIR).toBe("/managed/task/controller/tmp");
  },
);
