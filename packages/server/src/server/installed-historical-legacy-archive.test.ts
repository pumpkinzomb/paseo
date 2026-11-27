import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import {
  inspectHistoricalLegacyZipOnly,
  retireHistoricalLegacyZipOnly,
} from "./installed-historical-legacy-archive.js";

async function fixture(
  work: (f: {
    root: string;
    slot: string;
    zip: string;
    expected: { token: string; version: string; revision: string; sha256: string };
  }) => Promise<void>,
) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "legacy-slot-")));
  try {
    const contents = "synthetic ZIP-only fixture";
    const expected = {
      token: "a".repeat(32),
      version: "0.16.9",
      revision: "b".repeat(40),
      sha256: createHash("sha256").update(contents).digest("hex"),
    };
    const slot = path.join(root, "candidates", expected.token);
    await fs.mkdir(slot, { recursive: true, mode: 0o700 });
    const zip = path.join(slot, "candidate.zip");
    await fs.writeFile(zip, contents, { mode: 0o600 });
    await work({ root, slot, zip, expected });
  } finally {
    await fs.rm(root, { force: true, recursive: true });
  }
}
test("plans exact archived digest and known idle ZIP-only directory, never writes", async () => {
  await fixture(async ({ root, slot, zip, expected }) => {
    const before = await fs.lstat(zip, { bigint: true });
    const plan = await inspectHistoricalLegacyZipOnly(root, expected, async (candidate) => {
      expect(candidate).toBe(slot);
      return "idle";
    });
    expect(plan?.relativePath).toBe(path.join("candidates", expected.token, "candidate.zip"));
    expect(plan?.observedZip).toEqual({ dev: String(before.dev), ino: String(before.ino) });
    expect(await fs.readdir(root)).toEqual(["candidates"]);
    expect(await fs.readdir(slot)).toEqual(["candidate.zip"]);
    expect(await inspectHistoricalLegacyZipOnly(root, expected, async () => "active")).toBeNull();
    expect(await inspectHistoricalLegacyZipOnly(root, expected, async () => "unknown")).toBeNull();
  });
});
test("never plans mixed, enrolled, stale or substituted files", async () => {
  await fixture(async ({ root, slot, zip, expected }) => {
    const ready = async () => "idle" as const;
    await fs.mkdir(path.join(slot, "candidate.app"));
    expect(await inspectHistoricalLegacyZipOnly(root, expected, ready)).toBeNull();
    await fs.rmdir(path.join(slot, "candidate.app"));
    const spool = path.join(root, "retention-scratch-v1", expected.token);
    await fs.mkdir(spool, { recursive: true, mode: 0o700 });
    expect(await inspectHistoricalLegacyZipOnly(root, expected, ready)).toBeNull();
    await fs.rmdir(spool);
    await expect(
      inspectHistoricalLegacyZipOnly(root, expected, async () => {
        await fs.writeFile(zip, "mutated while inspecting processes");
        return "idle";
      }),
    ).rejects.toThrow("changed");
    await expect(inspectHistoricalLegacyZipOnly(root, expected, ready)).rejects.toThrow(
      "archive changed",
    );
  });
});

test("approved historical ZIP-only slot retires under repeated proof, keeping compact facts outside", async () => {
  await fixture(async ({ root, slot, expected }) => {
    const operation = await retireHistoricalLegacyZipOnly(
      root,
      expected,
      async () => {},
      async () => "idle",
    );
    expect(operation).toBe(true);
    await expect(fs.lstat(slot)).rejects.toMatchObject({ code: "ENOENT" });
    const journal = path.join(root, "historical-legacy-retirement-v1", expected.token);
    expect((await fs.readdir(journal)).sort()).toEqual(["intent.json", "retired.json"]);
    expect(JSON.parse(await fs.readFile(path.join(journal, "retired.json"), "utf8"))).toMatchObject(
      {
        token: expected.token,
        sha256: expected.sha256,
      },
    );
    expect(
      await retireHistoricalLegacyZipOnly(
        root,
        expected,
        async () => {},
        async () => "idle",
      ),
    ).toBe(false);
  });
});

test("ambiguous process use or authority change retains quarantine and never replays", async () => {
  await fixture(async ({ root, slot, expected }) => {
    let inspections = 0;
    const result = await retireHistoricalLegacyZipOnly(
      root,
      expected,
      async () => {},
      async () => (++inspections === 3 ? "unknown" : "idle"),
    );
    expect(result).toBe(false);
    const journal = path.join(root, "historical-legacy-retirement-v1", expected.token);
    expect((await fs.readdir(journal)).sort()).toEqual(["held", "intent.json"]);
    expect(await fs.readFile(path.join(journal, "held", "candidate.zip"), "utf8")).toBe(
      "synthetic ZIP-only fixture",
    );
    await expect(fs.lstat(slot)).rejects.toMatchObject({ code: "ENOENT" });
    expect(
      await retireHistoricalLegacyZipOnly(
        root,
        expected,
        async () => {},
        async () => "idle",
      ),
    ).toBe(false);
  });
});
