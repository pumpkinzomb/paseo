import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { enrollLegacyDirectPredecessor } from "../../../server/src/server/installed-legacy-predecessor.js";
import { finalizeCompletedInstalledUpdate } from "../../../server/src/server/installed-update-finalization.js";
import { retireOwnedVerificationExtract } from "./installed-extract-retirement.js";
import {
  retireFinalizedBareLegacyBatch,
  retireFinalizedInstalledVersionArchives,
  retireOlderInstalledBuildsByVersion,
} from "./installed-version-retirement.js";

vi.mock("@getpaseo/server/daemon-control", async () => ({
  ...(await import("../../../server/src/server/installed-update-finalization.js")),
  ...(await import("../../../server/src/server/installed-version-archive-reader.js")),
  ...(await import("../../../server/src/server/installed-version-retirement-native.js")),
  ...(await import("../../../server/src/server/installed-version-archive-lease.js")),
  ...(await import("../../../server/src/server/installed-legacy-predecessor.js")),
  ...(await import("../../../server/src/server/installed-historical-legacy-archive.js")),
}));

const require = createRequire(import.meta.url);
const { withOwnedVerificationExtraction } =
  require("../../../../scripts/owned-verification-extract.mjs") as {
    withOwnedVerificationExtraction(
      target: { updaterRoot: string; artifact: Artifact },
      verify: (request: { extracted: string; expected: Artifact }) => Promise<unknown>,
    ): Promise<unknown>;
  };
interface Artifact {
  token: string;
  candidateDigest: string;
  nextVersion: string;
  nextRevision: string;
}
const tmp: string[] = [];
afterEach(async () => {
  for (const home of tmp.splice(0)) await rm(home, { recursive: true, force: true });
});
const hex = (input: string, algorithm: "sha256" | "sha512") =>
  createHash(algorithm).update(input).digest("hex");
const exact = async (pathname: string) => {
  const info = await lstat(pathname, { bigint: true });
  return { dev: String(info.dev), ino: String(info.ino) };
};

async function fixture({
  legacyDirect = false,
  witness = false,
  extraHistory = 0,
  extraLegacy = 0,
  mixedVersions = false,
  internalExtract = true,
} = {}) {
  const userHome = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "version-retirement-main-")),
  );
  tmp.push(userHome);
  const root = path.join(userHome, ".paseo-installed");
  const slot = path.join(root, "daemon-update-v1");
  await mkdir(slot, { recursive: true, mode: 0o700 });
  const refs = path.join(root, "version-references-v1");
  await mkdir(refs, { mode: 0o700 });
  const write = (name: string, data: unknown) =>
    writeFile(name, JSON.stringify(data), { mode: 0o600 });
  let oldRevision = "b".repeat(40);
  let live = {
    uid: process.getuid!(),
    home: userHome,
    serverId: "known-server",
    pid: 10,
    startedAt: "first",
    listen: "127.0.0.1:12345",
    version: "1.0.0",
  };
  const verifyCurrent = vi.fn<() => Promise<void>>(async () => {});
  const registered = ({ uid: _uid, ...record }: typeof live) => ({
    schemaVersion: 1,
    approved: true,
    ...record,
  });
  async function finish(n: number, storage: "versioned" | "legacy", requestedVersion?: string) {
    const original = live;
    const token = n.toString(16).repeat(32);
    const nextRevision = n.toString(16).repeat(40);
    const nextVersion = requestedVersion ?? `${n + 1}.0.0`;
    live = { ...original, pid: 10 + n, startedAt: `child-${n}`, version: nextVersion };
    const capability = {
      schemaVersion: 1,
      token,
      oldRevision,
      nextRevision,
      nextVersion,
      original,
    };
    const payload = `candidate ${token}`;
    const id = { token, candidateDigest: hex(payload, "sha256"), nextRevision, nextVersion };
    const build = "20261121.4.0";
    const archive = {
      token,
      version: nextVersion,
      revision: nextRevision,
      build,
      sha256: id.candidateDigest,
      sha512: hex(payload, "sha512"),
      bytes: Buffer.byteLength(payload),
    };
    const pendingApproval = { schemaVersion: 1, candidateDigest: id.candidateDigest, capability };
    const approval = {
      ...pendingApproval,
      approved: true,
      teamId: "A1B2C3D4E5",
      bundleId: "sh.paseo.local",
      zipSha512: archive.sha512,
    };
    const archiveRelativePath =
      storage === "versioned"
        ? `versions/${nextVersion}/${build}--${token}/candidate.zip`
        : `candidates/${token}/candidate.zip`;
    const zip = path.join(root, archiveRelativePath);
    const directory = path.dirname(zip);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(zip, payload, { mode: 0o600 });
    if (storage === "versioned") {
      await write(path.join(refs, token + ".json"), {
        schemaVersion: 1,
        kind: "installed-version-reference",
        artifact: archive,
      });
      await write(path.join(directory, "owner-v1.json"), {
        schemaVersion: 1,
        kind: "installed-version-archive",
        artifact: archive,
        archiveRelativePath,
        deploymentIdentity: await exact(root),
        slotIdentity: await exact(directory),
        archiveIdentity: await exact(zip),
      });
    }
    await write(path.join(root, "approved-update.json"), approval);
    await write(path.join(root, "daemon.json"), registered(live));
    await write(path.join(slot, "approval.json"), pendingApproval);
    await write(path.join(slot, "hold.json"), capability);
    await write(path.join(slot, "stopped.json"), { schemaVersion: 1, token, original });
    await write(path.join(slot, "registration-preimage.json"), registered(original));
    await write(path.join(slot, "native-commit.json"), {
      schemaVersion: 1,
      token,
      revision: nextRevision,
    });
    await write(path.join(slot, "receipt.json"), {
      schemaVersion: 1,
      token,
      revision: nextRevision,
      instance: live,
    });
    const input = {
      userHome,
      runningRevision: nextRevision,
      runningVersion: nextVersion,
      verifyCurrent,
      readLive: async () => live,
      requireCompletion: true,
      pendingApproval,
    };
    expect(await finalizeCompletedInstalledUpdate(input)).toBe(true);
    oldRevision = nextRevision;
    return { id, input, zip, directory, archive };
  }
  const earlier = [];
  for (let n = 4; n < 4 + extraLegacy; n++) earlier.push(await finish(n, "legacy", `1.1.${n}`));
  const legacy = await finish(1, legacyDirect ? "versioned" : "legacy");
  const historical = await finish(2, legacyDirect ? "legacy" : "versioned");
  if (witness) {
    const oldOffer = await readFile(path.join(root, "approved-update.json"), "utf8");
    await mkdir(path.join(root, "provision.lock"), { mode: 0o700 });
    try {
      await enrollLegacyDirectPredecessor(
        {
          root,
          deploymentIdentity: await exact(root),
          predecessor: historical.id,
          successorToken: "3".repeat(32),
        },
        hex(oldOffer, "sha256"),
        async () => {},
      );
    } finally {
      await rm(path.join(root, "provision.lock"), { recursive: true });
    }
  }
  const extras = [];
  for (let n = 3; n < 3 + extraHistory; n++) {
    const mixed = n === 3 ? "99.0.0" : "5.0.0";
    const requested = mixedVersions ? mixed : undefined;
    extras.push(await finish(n, "versioned", requested));
  }
  const current = await finish(3 + extraHistory, "versioned", mixedVersions ? "5.0.0" : undefined);
  const ownExtract = (entry: typeof historical) =>
    withOwnedVerificationExtraction(
      { updaterRoot: root, artifact: entry.id },
      async ({ extracted, expected }) => {
        const bundle = path.join(extracted, "Neko Agent.app");
        await mkdir(bundle);
        await writeFile(path.join(bundle, "sealed"), "proof-owned extraction");
        return { ...expected, archiveParityVerified: true };
      },
    );
  async function retireExtract(entry = historical) {
    const eligibility = { schemaVersion: 1, current: current.id, retired: entry.id };
    return retireOwnedVerificationExtract({
      updaterRoot: root,
      eligibility,
      revalidate: async () => eligibility,
      active: async () => false,
    });
  }
  if (internalExtract) await ownExtract(historical);
  return {
    root,
    historical,
    current,
    legacy,
    verifyCurrent,
    retireExtract,
    extras,
    earlier,
    ownExtract,
  };
}

it("verified post-Apply desktop coordinator skips uncompleted extraction, retires exact archive only after cleanup", async () => {
  const f = await fixture();
  const shouldBeHeld = async () => {
    expect((await lstat(path.join(f.root, "provision.lock"))).isFile()).toBe(true);
    expect((await lstat(path.join(f.root, "daemon-update-v1/handoff.lock"))).isFile()).toBe(true);
    expect((await lstat(path.join(f.root, ".version-archive-exclusive-v1.lock"))).isFile()).toBe(
      true,
    );
    return false;
  };
  await expect(
    retireFinalizedInstalledVersionArchives(f.current.input, shouldBeHeld),
  ).resolves.toEqual([]);
  expect(await f.retireExtract()).toBe(true);
  await expect(
    retireFinalizedInstalledVersionArchives(f.current.input, shouldBeHeld),
  ).resolves.toEqual([{ token: f.historical.id.token, outcome: "retired" }]);
  await expect(access(f.historical.directory)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(readFile(f.legacy.zip)).resolves.toBeInstanceOf(Buffer);
  await expect(readFile(f.current.zip)).resolves.toBeInstanceOf(Buffer);
  await expect(
    readFile(
      path.join(f.root, "completed-daemon-updates-v1", f.historical.id.token, "receipt.json"),
    ),
  ).resolves.toBeInstanceOf(Buffer);
  for (const lock of [
    "provision.lock",
    "daemon-update-v1/handoff.lock",
    ".version-archive-exclusive-v1.lock",
  ])
    await expect(access(path.join(f.root, lock))).rejects.toMatchObject({ code: "ENOENT" });
});

it("failed signature or busy provision cannot touch historical payload", async () => {
  const f = await fixture();
  expect(await f.retireExtract()).toBe(true);
  const inspect = vi.fn(async () => false);
  f.verifyCurrent.mockRejectedValueOnce(Error("signed app changed"));
  await expect(retireFinalizedInstalledVersionArchives(f.current.input, inspect)).rejects.toThrow(
    "signed app changed",
  );
  await mkdir(path.join(f.root, "provision.lock"));
  await expect(retireFinalizedInstalledVersionArchives(f.current.input, inspect)).rejects.toThrow(
    "provisioning",
  );
  expect(inspect).not.toHaveBeenCalled();
  await expect(access(f.historical.zip)).resolves.toBeUndefined();
}, 15_000);

it("reference replaced during use check leaves the detached payload intact for review", async () => {
  const f = await fixture();
  expect(await f.retireExtract()).toBe(true);
  const reference = path.join(f.root, "version-references-v1", f.historical.id.token + ".json");
  let observed = 0;
  const result = await retireFinalizedInstalledVersionArchives(f.current.input, async () => {
    if (++observed === 2) await writeFile(reference, "{}");
    return false;
  });
  expect(result).toEqual([{ token: f.historical.id.token, outcome: "uncertain" }]);
  const control = path.join(f.root, ".retirement-v1");
  const claim = JSON.parse(
    await readFile(path.join(control, f.historical.id.token + ".lock"), "utf8"),
  );
  expect(await readFile(path.join(claim.quarantine, "owned-slot/candidate.zip"), "utf8")).toBe(
    `candidate ${f.historical.id.token}`,
  );
  await expect(access(f.current.zip)).resolves.toBeUndefined();
});

it("legacy-only canary retires the witnessed direct predecessor only after scratch and reader clearance", async () => {
  const f = await fixture({ legacyDirect: true, witness: true });
  const canary = { legacyPredecessorOnly: true };
  const usage = vi.fn(async () => true);
  await retireFinalizedInstalledVersionArchives(f.current.input, usage, canary);
  expect(usage).not.toHaveBeenCalled();
  expect(await f.retireExtract()).toBe(true);
  await retireFinalizedInstalledVersionArchives(f.current.input, usage, canary);
  expect(usage).toHaveBeenCalled();
  await expect(access(f.historical.zip)).resolves.toBeUndefined();
  const closed = async () => {
    expect((await lstat(path.join(f.root, ".version-archive-exclusive-v1.lock"))).isFile()).toBe(
      true,
    );
    return false;
  };
  await retireFinalizedInstalledVersionArchives(f.current.input, closed, canary);
  await expect(access(f.historical.zip)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(access(f.current.zip)).resolves.toBeUndefined();
  await expect(access(f.legacy.zip)).resolves.toBeUndefined();
});

it("legacy-only canary leaves both unwitnessed legacy and eligible older versioned archives alone", async () => {
  const canary = { legacyPredecessorOnly: true };
  for (const legacyDirect of [true, false]) {
    const f = await fixture({ legacyDirect });
    expect(await f.retireExtract()).toBe(true);
    const usage = vi.fn(async () => false);
    await expect(
      retireFinalizedInstalledVersionArchives(f.current.input, usage, canary),
    ).resolves.toEqual([]);
    expect(usage).not.toHaveBeenCalled();
    await expect(access(f.historical.zip)).resolves.toBeUndefined();
  }
});

it.runIf(process.platform === "darwin")(
  "native usage probe retains an open legacy ZIP and retires after the actual handle closes",
  async () => {
    const f = await fixture({ legacyDirect: true, witness: true });
    expect(await f.retireExtract()).toBe(true);
    const canary = { legacyPredecessorOnly: true };
    const borrowed = await open(f.historical.zip);
    try {
      await retireFinalizedInstalledVersionArchives(f.current.input, undefined, canary);
      await expect(access(f.historical.zip)).resolves.toBeUndefined();
    } finally {
      await borrowed.close();
    }
    await retireFinalizedInstalledVersionArchives(f.current.input, undefined, canary);
    await expect(access(f.historical.zip)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it("advances past the first eight exact ancestors and safely replays after restart", async () => {
  const f = await fixture({ extraHistory: 9 });
  const ordered = [...f.extras.toReversed(), f.historical];
  const active = ordered[0]!;
  const unknown = ordered[1]!;
  for (const entry of ordered) {
    if (entry === unknown) continue;
    if (entry !== f.historical) await f.ownExtract(entry);
    expect(await f.retireExtract(entry)).toBe(true);
  }
  let firstFence: string | undefined;
  let latestFence: string | undefined;
  const results = await retireFinalizedInstalledVersionArchives(
    f.current.input,
    async (directory) => {
      const fence = (await exact(path.join(f.root, "provision.lock"))).ino;
      firstFence ??= fence;
      latestFence = fence;
      return directory === active.directory;
    },
  );
  expect(results.filter((entry) => entry.outcome === "retired")).toHaveLength(8);
  expect(latestFence).not.toBe(firstFence);
  await expect(access(f.historical.zip)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(access(active.zip)).resolves.toBeUndefined();
  await expect(access(unknown.zip)).resolves.toBeUndefined();
  await expect(access(f.current.zip)).resolves.toBeUndefined();
  await expect(access(f.legacy.zip)).resolves.toBeUndefined();
  const rerun = await retireFinalizedInstalledVersionArchives(f.current.input, async () => false);
  expect(rerun).toEqual([{ token: active.id.token, outcome: "retired" }]);
  await expect(access(active.zip)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(access(unknown.zip)).resolves.toBeUndefined();
}, 30_000);

it("keeps same-version and newer history while following verified lineage to older payloads", async () => {
  const f = await fixture({ extraHistory: 2, mixedVersions: true });
  for (const entry of f.extras) {
    await f.ownExtract(entry);
    expect(await f.retireExtract(entry)).toBe(true);
  }
  expect(await f.retireExtract()).toBe(true);
  const results = await retireFinalizedInstalledVersionArchives(f.current.input, async () => false);
  expect(results).toEqual([{ token: f.historical.id.token, outcome: "retired" }]);
  for (const entry of [f.current, ...f.extras])
    await expect(access(entry.zip)).resolves.toBeUndefined();
});

it("releases and reacquires exact historical authority across a bounded legacy cursor", async () => {
  const f = await fixture({ extraLegacy: 6 });
  const idle = async () => {
    for (const name of [
      "provision.lock",
      "daemon-update-v1/handoff.lock",
      ".version-archive-exclusive-v1.lock",
    ])
      await expect(access(path.join(f.root, name))).resolves.toBeUndefined();
    return false;
  };
  const first = await retireFinalizedBareLegacyBatch(f.current.input, null, idle);
  expect(first).toMatchObject({ retired: 6, skipped: 1, more: true });
  expect(first?.cursor?.currentToken).toBe(f.current.id.token);
  await expect(access(path.join(f.root, "provision.lock"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  const cursor = first?.cursor;
  expect(cursor).toBeTruthy();
  await expect(
    retireFinalizedBareLegacyBatch(
      f.current.input,
      {
        currentToken: "f".repeat(32),
        afterToken: cursor!.afterToken,
      },
      idle,
    ),
  ).rejects.toThrow("different installed build");
  const second = await retireFinalizedBareLegacyBatch(f.current.input, cursor, idle);
  expect(second).toEqual({ retired: 1, skipped: 0, more: false, cursor: null });
  for (const release of [f.legacy, ...f.earlier])
    await expect(access(release.zip)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(access(f.historical.zip)).resolves.toBeUndefined();
  await expect(access(f.current.zip)).resolves.toBeUndefined();
});

it("resumes an enrolled archived edge after another Apply, even after both versioned predecessors retire", async () => {
  const f = await fixture({ legacyDirect: true, witness: true, extraHistory: 2 });
  await expect(
    retireFinalizedBareLegacyBatch(f.current.input, null, async () => false),
  ).resolves.toMatchObject({ retired: 0 });
  await expect(access(f.historical.zip)).resolves.toBeUndefined();
  for (const previous of f.extras) {
    await f.ownExtract(previous);
    expect(await f.retireExtract(previous)).toBe(true);
  }
  expect(await f.retireExtract()).toBe(true);
  const versioned = await retireFinalizedInstalledVersionArchives(
    f.current.input,
    async () => false,
  );
  expect(versioned.map(({ token, outcome }) => ({ token, outcome }))).toEqual(
    f.extras.toReversed().map(({ id }) => ({ token: id.token, outcome: "retired" })),
  );
  const retired = await retireFinalizedBareLegacyBatch(f.current.input, null, async (directory) => {
    if (directory === f.historical.directory) {
      expect((await lstat(path.join(f.root, "provision.lock"))).isFile()).toBe(true);
      expect((await lstat(path.join(f.root, ".version-archive-exclusive-v1.lock"))).isFile()).toBe(
        true,
      );
    }
    return false;
  });
  expect(retired).toMatchObject({ retired: 1 });
  await expect(access(f.historical.zip)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(access(f.current.zip)).resolves.toBeUndefined();
}, 20_000);

it("an archived enrollment cannot bypass active, unknown, or changed direct finalization", async () => {
  const f = await fixture({ legacyDirect: true, witness: true, extraHistory: 1 });
  expect(await f.retireExtract()).toBe(true);
  await retireFinalizedBareLegacyBatch(f.current.input, null, async () => true);
  await expect(access(f.historical.zip)).resolves.toBeUndefined();
  await retireFinalizedBareLegacyBatch(f.current.input, null, async () => {
    throw Error("reading processes uncertain");
  });
  await expect(access(f.historical.zip)).resolves.toBeUndefined();
  const successor = f.extras[0]!.id.token;
  const hold = path.join(f.root, "completed-daemon-updates-v1", successor, "hold.json");
  let calls = 0;
  await retireFinalizedBareLegacyBatch(f.current.input, null, async (directory) => {
    if (directory === f.historical.directory && ++calls === 3)
      await writeFile(hold, "{}", { mode: 0o600 });
    return false;
  });
  const quarantine = path.join(
    f.historical.directory,
    ".legacy-retirement-" + successor,
    "candidate.zip",
  );
  await expect(readFile(quarantine, "utf8")).resolves.toBe(`candidate ${f.historical.id.token}`);
  await expect(access(f.current.zip)).resolves.toBeUndefined();
});

it("a missing or invalid enrollment does not adopt an owned historical legacy ZIP", async () => {
  const f = await fixture({ legacyDirect: true, extraHistory: 1 });
  expect(await f.retireExtract()).toBe(true);
  const usage = vi.fn(async () => false);
  await expect(retireFinalizedBareLegacyBatch(f.current.input, null, usage)).resolves.toMatchObject(
    { retired: 0 },
  );
  await expect(access(f.historical.zip)).resolves.toBeUndefined();
  expect(usage).not.toHaveBeenCalled();
});

it("retains the exact current zipper and prunes a finalized old archive only after a typed external retirement witness", async () => {
  const f = await fixture({ internalExtract: false });
  const use = async () => false;
  await expect(retireFinalizedInstalledVersionArchives(f.current.input, use)).resolves.toEqual([]);
  const catalog = path.join(f.root, "published-scratch-retirements-v1");
  await mkdir(catalog, { mode: 0o700 });
  const ref = path.join(f.root, "version-references-v1", f.historical.id.token + ".json");
  const record = path.join(catalog, f.historical.id.token + ".json");
  const reference = {
    ...(await exact(ref)),
    sha256: hex(await readFile(ref, "utf8"), "sha256"),
  };
  const seal = {
    schemaVersion: 1,
    kind: "published-scratch-retirement",
    artifact: f.historical.archive,
    deploymentIdentity: await exact(f.root),
    archiveIdentity: await exact(f.historical.zip),
    reference,
    publicationDigest: "a".repeat(64),
    producerProofDigest: "b".repeat(64),
    extractOwnerDigest: "c".repeat(64),
    journalDigest: "d".repeat(64),
  };
  await writeFile(record, JSON.stringify({ ...seal, reference: { ...reference, ino: "0" } }), {
    mode: 0o600,
  });
  await expect(retireFinalizedInstalledVersionArchives(f.current.input, use)).resolves.toEqual([]);
  await writeFile(record, JSON.stringify(seal), { mode: 0o600 });
  await expect(retireFinalizedInstalledVersionArchives(f.current.input, use)).resolves.toEqual([
    { token: f.historical.id.token, outcome: "retired" },
  ]);
  await expect(access(f.historical.zip)).rejects.toMatchObject({
    code: "ENOENT",
  });
  await expect(readFile(f.current.zip)).resolves.toBeInstanceOf(Buffer);
  await expect(
    readFile(
      path.join(f.root, "completed-daemon-updates-v1", f.historical.id.token, "receipt.json"),
    ),
  ).resolves.toBeInstanceOf(Buffer);
});

it.skipIf(process.platform !== "darwin")(
  "retirement under the installed-update fence reclaims an older never-installed ZIP after its reader closes",
  async () => {
    const f = await fixture({ internalExtract: false });
    const zipDir = path.join(f.root, "versions/0.16.19/20261121.1.0--" + "f".repeat(32));
    const staging = path.join(f.root, "test-zip-input");
    const infoDir = path.join(staging, "Paseo.app/Contents");
    await mkdir(zipDir, { recursive: true, mode: 0o700 });
    await mkdir(infoDir, { recursive: true, mode: 0o700 });
    await writeFile(
      path.join(infoDir, "Info.plist"),
      `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>sh.paseo.local</string>
<key>CFBundleShortVersionString</key><string>0.16.19</string>
</dict></plist>`,
    );
    const zip = path.join(zipDir, "candidate.zip");
    execFileSync("/usr/bin/zip", ["-q", zip, "Paseo.app/Contents/Info.plist"], {
      cwd: staging,
    });
    const reader = await open(zip, "r");
    try {
      expect((await retireOlderInstalledBuildsByVersion(f.current.input))?.archives).toBe(0);
      await expect(access(zip)).resolves.toBeUndefined();
    } finally {
      await reader.close();
    }
    expect((await retireOlderInstalledBuildsByVersion(f.current.input))?.archives).toBe(1);
    await expect(access(zip)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(f.current.zip)).resolves.toBeUndefined();
  },
  20_000,
);

it.skipIf(process.platform !== "darwin")(
  "direct installation reaps every older managed ZIP after cold restart without a current ZIP reference",
  async () => {
    const f = await fixture({ internalExtract: false });
    const current = f.current;
    await rm(path.join(f.root, "version-references-v1", current.id.token + ".json"));
    const live = { ...(await current.input.readLive()), pid: 54321, startedAt: "restarted" };
    const { uid: _uid, ...registration } = live;
    const registered = { schemaVersion: 1, approved: true, ...registration };
    await writeFile(path.join(f.root, "daemon.json"), JSON.stringify(registered), { mode: 0o600 });
    async function archive(version: string, token: string) {
      const slot = path.join(f.root, "versions", version, "20261121.1.0--" + token.repeat(32));
      const staging = path.join(f.root, "zip-input-" + token);
      const contents = path.join(staging, "Neko Agent.app", "Contents");
      await mkdir(slot, { recursive: true, mode: 0o700 });
      await mkdir(contents, { recursive: true, mode: 0o700 });
      await writeFile(
        path.join(contents, "Info.plist"),
        `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>sh.paseo.local</string><key>CFBundleShortVersionString</key><string>${version}</string></dict></plist>`,
      );
      const zip = path.join(slot, "candidate.zip");
      execFileSync("/usr/bin/zip", ["-q", zip, "Neko Agent.app/Contents/Info.plist"], {
        cwd: staging,
      });
      return zip;
    }
    const older = [await archive("0.16.19", "e"), await archive("0.16.20", "f")];
    const newer = await archive("99.0.0", "d");
    const restarted = { ...current.input, readLive: async () => live };
    await expect(
      retireOlderInstalledBuildsByVersion({
        ...restarted,
        readLive: async () => ({ ...live, pid: live.pid + 1 }),
      }),
    ).rejects.toThrow("live registration");
    for (const zip of older) await expect(access(zip)).resolves.toBeUndefined();
    expect((await retireOlderInstalledBuildsByVersion(restarted))?.archives).toBe(2);
    for (const zip of older) await expect(access(zip)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(current.zip)).resolves.toBeUndefined();
    await expect(access(newer)).resolves.toBeUndefined();
  },
);
