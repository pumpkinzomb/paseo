import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { sweepOlderInstalledBuilds } from "./older-installed-builds.js";

it.skipIf(process.platform !== "darwin")(
  "removes only released older same-version candidate payloads and preserves receipts",
  async () => {
    const root = await mkdtemp(path.join(await realpath(os.tmpdir()), "neko-retirement-"));
    const old = "a".repeat(32),
      current = "b".repeat(32),
      pending = "c".repeat(32);
    const newer = "d".repeat(32),
      mismatched = "e".repeat(32),
      busy = "f".repeat(32);
    const rollback = "1".repeat(32),
      changed = "2".repeat(32);
    const assertIdle = vi.fn(async () => {});
    try {
      async function put(id: string, build: string, released: boolean, content = "bound") {
        const app = path.join(root, "candidates", id, "candidate.app");
        const journal = path.join(root, "maintenance-transactions-v1", id, "journal");
        const info = path.join(app, "Contents");
        await mkdir(path.join(info, "Resources"), { recursive: true, mode: 0o700 });
        await mkdir(journal, { recursive: true, mode: 0o700 });
        await writeFile(
          path.join(info, "Info.plist"),
          `<?xml version="1.0" encoding="UTF-8"?>
        <plist version="1.0"><dict><key>CFBundleIdentifier</key><string>sh.paseo.local</string>
        <key>CFBundleShortVersionString</key><string>0.20.3</string>
        <key>CFBundleVersion</key><string>${build}</string></dict></plist>`,
        );
        await writeFile(path.join(info, "Resources", "app.asar"), content);
        const revision = "9".repeat(40);
        const plan = JSON.stringify({
          candidate: {
            revision,
            version: "0.20.3",
            asarSha256: createHash("sha256").update("bound").digest("hex"),
          },
          approval: { capability: { token: id, nextRevision: revision } },
        });
        const receipt = path.join(journal, "11-released.json");
        await writeFile(path.join(journal, "..", "approved-plan.json"), plan, { mode: 0o600 });
        if (released)
          await writeFile(
            receipt,
            JSON.stringify({
              schemaVersion: 1,
              phase: "released",
              digest: createHash("sha256").update(plan).digest("hex"),
            }),
            { mode: 0o600 },
          );
        return { app, receipt };
      }
      const one = await put(old, "20261211.9.0", true);
      const two = await put("a1".repeat(16), "20261211.10.0", true);
      const rest = await Promise.all([
        put(current, "20261211.9.0", true),
        put(pending, "20261211.9.0", false),
        put(newer, "20261211.15.0", true),
        put(mismatched, "20261211.9.0", true, "changed"),
        put(busy, "20261211.9.0", true),
        put(rollback, "20261211.9.0", true),
        put(changed, "20261211.9.0", true),
      ]);
      await writeFile(rest[6]!.receipt, "{}");
      await mkdir(path.join(root, "offline-rollbacks-v1", rollback), { recursive: true });
      const assertStillIdle = vi.fn(async () => {});
      const deferred = vi.fn();
      const input = {
        root,
        currentToken: current,
        installedVersion: "0.20.3",
        installedBuild: "20261211.13.0",
        assertIdle,
        assertStillIdle,
        onBusy: deferred,
        inUse: async (target: string) => target === rest[4]!.app,
      };
      await expect(sweepOlderInstalledBuilds(input)).resolves.toMatchObject({
        candidates: 2,
        failed: 0,
      });
      expect(assertIdle).toHaveBeenCalledTimes(1);
      expect(assertStillIdle).toHaveBeenCalledTimes(2);
      await expect(access(two.app)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(sweepOlderInstalledBuilds(input)).resolves.toMatchObject({
        candidates: 0,
        failed: 0,
      });
      const third = await put("a2".repeat(16), "20261211.11.0", true);
      const fourth = await put("a3".repeat(16), "20261211.12.0", true);
      const abort = vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(Error("Update ownership changed"));
      await expect(sweepOlderInstalledBuilds({ ...input, assertStillIdle: abort })).rejects.toThrow(
        "Update ownership changed",
      );
      await expect(access(third.app)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(access(fourth.app)).resolves.toBeUndefined();
      expect(deferred).toHaveBeenCalledWith({
        kind: "candidates",
        slot: busy,
        file: "candidate.app",
      });
      await expect(
        sweepOlderInstalledBuilds({
          ...input,
          inUse: async () => false,
          retryTargets: [deferred.mock.calls[0]![0]],
        }),
      ).resolves.toMatchObject({ candidates: 1, failed: 0 });
      await expect(access(rest[4]!.app)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(access(fourth.app)).resolves.toBeUndefined();
      await expect(access(one.app)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(access(one.receipt)).resolves.toBeUndefined();
      for (const [i, entry] of rest.entries()) {
        if (i !== 4) await expect(access(entry.app)).resolves.toBeUndefined();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it.skipIf(process.platform !== "darwin")(
  "retires a same-version legacy ZIP only with both released digests and no rollback",
  async () => {
    const root = await mkdtemp(path.join(await realpath(os.tmpdir()), "neko-retire-zip-"));
    const current = "f".repeat(32);
    const body = "app archive";
    const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
    try {
      const app = path.join(root, "Neko Agent.app", "Contents");
      await mkdir(path.join(app, "Resources"), { recursive: true, mode: 0o700 });
      await writeFile(
        path.join(app, "Info.plist"),
        `<?xml version="1.0" encoding="UTF-8"?>
        <plist version="1.0"><dict><key>CFBundleIdentifier</key><string>sh.paseo.local</string>
        <key>CFBundleShortVersionString</key><string>0.20.3</string>
        <key>CFBundleVersion</key><string>20261211.9.0</string></dict></plist>`,
      );
      await writeFile(path.join(app, "Resources", "app.asar"), body);
      async function put(ch: string, expectedAsar = digest(body), expectedZip?: string) {
        const token = ch.repeat(32);
        const slot = path.join(root, "candidates", token);
        const control = path.join(root, "maintenance-transactions-v1", token);
        const journal = path.join(control, "journal");
        await mkdir(slot, { recursive: true, mode: 0o700 });
        await mkdir(journal, { recursive: true, mode: 0o700 });
        const zip = path.join(slot, "candidate.zip");
        execFileSync("/usr/bin/zip", ["-q", "-r", zip, "Neko Agent.app"], { cwd: root });
        const revision = "9".repeat(40);
        const plan = JSON.stringify({
          candidate: { revision, version: "0.20.3", asarSha256: expectedAsar },
          approval: {
            candidateDigest: expectedZip ?? digest(await readFile(zip)),
            capability: { token, nextRevision: revision },
          },
        });
        await writeFile(path.join(control, "approved-plan.json"), plan, { mode: 0o600 });
        const receipt = path.join(journal, "11-released.json");
        await writeFile(
          receipt,
          JSON.stringify({ schemaVersion: 1, phase: "released", digest: digest(plan) }),
          { mode: 0o600 },
        );
        return { token, zip, receipt };
      }
      const old = await put("a");
      const other = [
        await put("b", digest("different ASAR")),
        await put("c", undefined, digest("different ZIP")),
        await put("d"),
        await put("e"),
        await put("f"),
        await put("1"),
      ];
      await mkdir(path.join(root, "offline-rollbacks-v1", other[2]!.token), { recursive: true });
      await rm(other[3]!.receipt);
      const inUse = vi.fn(async (target: string) => target === other[5]!.zip);
      const onBusy = vi.fn();
      await expect(
        sweepOlderInstalledBuilds({
          root,
          currentToken: current,
          installedVersion: "0.20.3",
          installedBuild: "20261211.15.0",
          assertIdle: async () => {},
          assertStillIdle: async () => {},
          inUse,
          onBusy,
        }),
      ).resolves.toMatchObject({ candidates: 1, failed: 0 });
      await expect(access(old.zip)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(access(old.receipt)).resolves.toBeUndefined();
      for (const item of other) await expect(access(item.zip)).resolves.toBeUndefined();
      expect(onBusy).toHaveBeenCalledWith({
        kind: "candidates",
        slot: other[5]!.token,
        file: "candidate.zip",
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
