import { createRequire } from "node:module";
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { retireOwnedVerificationExtract } from "./installed-extract-retirement.js";

const require = createRequire(import.meta.url);
const cleanup: string[] = [];
const retired = {
  token: "a".repeat(32),
  candidateDigest: "a".repeat(64),
  nextRevision: "a".repeat(40),
  nextVersion: "0.16.10",
};
const current = {
  token: "b".repeat(32),
  candidateDigest: "b".repeat(64),
  nextRevision: "b".repeat(40),
  nextVersion: "0.16.11",
};
const eligibility = { schemaVersion: 1, current, retired };
type Artifact = typeof retired;
const { withOwnedVerificationExtraction } =
  require("../../../../scripts/owned-verification-extract.mjs") as {
    withOwnedVerificationExtraction(
      input: { updaterRoot: string; artifact: Artifact },
      verifier: (value: {
        extracted: string;
        expected: Artifact;
      }) => Promise<Artifact & { archiveParityVerified: true }>,
    ): Promise<unknown>;
  };

afterEach(async () => {
  for (const dir of cleanup.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function fixture() {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "paseo-test-retire-extract-")));
  cleanup.push(root);
  const updaterRoot = path.join(root, ".paseo-installed");
  await mkdir(updaterRoot, { mode: 0o700 });
  const protectedArchive = path.join(updaterRoot, "candidate.zip");
  await writeFile(protectedArchive, "zip kept");
  for (const artifact of [current, retired]) {
    await withOwnedVerificationExtraction(
      { updaterRoot, artifact },
      async ({ extracted, expected }) => {
        const app = path.join(extracted, "Paseo.app");
        await mkdir(app);
        await writeFile(path.join(app, "sealed"), "fixture signed bytes");
        await symlink("sealed", path.join(app, "own-link"));
        return { ...expected, archiveParityVerified: true };
      },
    );
  }
  const spool = path.join(updaterRoot, "retention-scratch-v1");
  const entry = path.join(spool, retired.token);
  const targeted = path.join(entry, "extracted/Paseo.app");
  const unaffected = path.join(spool, current.token, "extracted/Paseo.app");
  const legacy = path.join(root, "old-unregistered-extracted");
  await mkdir(legacy);
  await writeFile(path.join(legacy, "leave-in-place"), "separate old data");
  return { updaterRoot, protectedArchive, entry, targeted, unaffected, legacy };
}
async function proved(by: Awaited<ReturnType<typeof fixture>>) {
  return {
    updaterRoot: by.updaterRoot,
    eligibility,
    revalidate: vi.fn(async () => eligibility),
    active: vi.fn(async (_bundle: string) => false),
  };
}

test("only exact retired duplicate is reclaimed, current archive and evidence survive, idempotent", async () => {
  const fx = await fixture();
  const params = await proved(fx);
  await expect(retireOwnedVerificationExtract(params)).resolves.toBe(true);
  await expect(access(fx.targeted)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(readFile(path.join(fx.unaffected, "sealed"), "utf8")).resolves.toBe(
    "fixture signed bytes",
  );
  await expect(readFile(fx.protectedArchive, "utf8")).resolves.toBe("zip kept");
  await expect(readFile(path.join(fx.legacy, "leave-in-place"), "utf8")).resolves.toBe(
    "separate old data",
  );
  expect((await lstat(path.join(fx.entry, "owned-extract.json"))).isFile()).toBe(true);
  expect(params.revalidate).toHaveBeenCalledTimes(3);
  await expect(retireOwnedVerificationExtract(params)).resolves.toBe(false);
});

test("invalid receipt, blocked process scan, changed bytes or unverified lineage do not reclaim", async () => {
  const fx = await fixture();
  const params = await proved(fx);
  await expect(
    retireOwnedVerificationExtract({ ...params, revalidate: async () => null }),
  ).resolves.toBe(false);
  await expect(
    retireOwnedVerificationExtract({ ...params, active: async () => true }),
  ).resolves.toBe(false);
  await expect(
    retireOwnedVerificationExtract({
      ...params,
      active: async () => {
        throw Error("inventory unavailable");
      },
    }),
  ).rejects.toThrow(/inventory unavailable/);
  await expect(
    retireOwnedVerificationExtract({
      ...params,
      eligibility: { ...eligibility, retired: { ...retired, token: "a".repeat(64) } },
    }),
  ).rejects.toThrow();
  await writeFile(path.join(fx.targeted, "sealed"), "modified duplicate");
  await expect(retireOwnedVerificationExtract(params)).rejects.toThrow(/extraction changed/);
  await expect(readFile(path.join(fx.targeted, "sealed"), "utf8")).resolves.toBe(
    "modified duplicate",
  );
});

test("revocation or a running process after quarantine retains bytes and never retries", async () => {
  const fx = await fixture();
  const params = await proved(fx);
  params.revalidate
    .mockResolvedValueOnce(eligibility)
    .mockResolvedValueOnce({ ...eligibility, current: { ...current, token: "c".repeat(32) } });
  await expect(retireOwnedVerificationExtract(params)).resolves.toBe(false);
  const quarantine = path.join(fx.entry, "extracted/.retired-verification.pending");
  await expect(readFile(path.join(quarantine, "sealed"), "utf8")).resolves.toBe(
    "fixture signed bytes",
  );
  await expect(access(path.join(fx.entry, "retire.lock"))).resolves.toBeUndefined();
  await expect(retireOwnedVerificationExtract(params)).resolves.toBe(false);
});

test("concurrent retirement serializes under one exact lock", async () => {
  const fx = await fixture();
  const params = await proved(fx);
  let letProceed!: () => void;
  const wait = new Promise<void>((resolve) => {
    letProceed = resolve;
  });
  let signalled!: () => void;
  const locked = new Promise<void>((resolve) => {
    signalled = resolve;
  });
  const first = retireOwnedVerificationExtract({
    ...params,
    revalidate: async () => {
      signalled();
      await wait;
      return eligibility;
    },
  });
  await locked;
  try {
    await expect(retireOwnedVerificationExtract(params)).resolves.toBe(false);
  } finally {
    letProceed();
  }
  await expect(first).resolves.toBe(true);
});

test.runIf(process.platform === "darwin")(
  "packaged Electron accepts Node's physical ASAR tree proof without caching the retiring archive",
  async () => {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const { createPackage } = await import("@electron/asar");
    const ts = await import("typescript");
    const temp = await realpath(await mkdtemp(path.join(os.tmpdir(), "paseo-physical-asar-")));
    cleanup.push(temp);
    const updaterRoot = path.join(temp, ".paseo-installed");
    await mkdir(updaterRoot, { mode: 0o700 });
    const content = path.join(temp, "verification-content");
    await mkdir(content);
    await writeFile(path.join(content, "file.txt"), "signed stand-in content");
    await withOwnedVerificationExtraction(
      { updaterRoot, artifact: retired },
      async ({ extracted, expected }) => {
        const resources = path.join(extracted, "Paseo.app", "Contents", "Resources");
        await mkdir(resources, { recursive: true, mode: 0o700 });
        await createPackage(content, path.join(resources, "app.asar"));
        return { ...expected, archiveParityVerified: true };
      },
    );
    const ownerRoot = path.join(updaterRoot, "retention-scratch-v1", retired.token);
    const original = path.join(ownerRoot, "extracted/Paseo.app/Contents/Resources/app.asar");
    const owned = JSON.parse(await readFile(path.join(ownerRoot, "owned-extract.json"), "utf8"));
    expect(owned.treeDigest).toMatch(/^[a-f0-9]{64}$/);
    expect((await lstat(original, { bigint: true })).size).toBeGreaterThan(0n);

    // Put the compiled product module in an actual ASAR, not a mock Electron fs.
    const packageTree = path.join(temp, "package-input");
    await mkdir(packageTree);
    const source = await readFile(
      new URL("./installed-extract-retirement.ts", import.meta.url),
      "utf8",
    );
    const compiled = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
      },
    }).outputText;
    await writeFile(path.join(packageTree, "installed-extract-retirement.cjs"), compiled);
    await writeFile(
      path.join(packageTree, "entry.cjs"),
      `
      const { execFileSync } = require("node:child_process");
      const { retireOwnedVerificationExtract, verifyOwnedExtractionRetired } =
        require("./installed-extract-retirement.cjs");
      const inspect = () => execFileSync("/usr/sbin/lsof", ["-nP", "-p", String(process.pid)], {
        encoding: "utf8",
      }).split("\\n").some(line => line.includes(process.env.ARCHIVE_ORIGINAL) ||
        line.includes(process.env.ARCHIVE_QUARANTINE));
      (async () => {
        const { updaterRoot, eligibility } = JSON.parse(process.env.OWNED_EXTRACT_REQUEST);
        const before = inspect();
        const retired = await retireOwnedVerificationExtract({
          updaterRoot, eligibility, revalidate: async () => eligibility,
        });
        const proved = await verifyOwnedExtractionRetired(updaterRoot, eligibility);
        console.log(JSON.stringify({ before, retired, proved, after: inspect() }));
      })().catch(error => { console.error(error); process.exitCode = 1; });
    `,
    );
    const packaged = path.join(temp, "runtime.asar");
    await createPackage(packageTree, packaged);
    const electronPath: string = require("electron");
    const nodePath = path.dirname(path.dirname(require.resolve("zod/package.json")));
    const { stdout } = await promisify(execFile)(
      electronPath,
      ["-e", "require(process.env.PACKAGED_RETIREMENT_ENTRY)"],
      {
        timeout: 20_000,
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: "1",
          NODE_PATH: nodePath,
          PACKAGED_RETIREMENT_ENTRY: path.join(packaged, "entry.cjs"),
          OWNED_EXTRACT_REQUEST: JSON.stringify({ updaterRoot, eligibility }),
          ARCHIVE_ORIGINAL: original,
          ARCHIVE_QUARANTINE: path.join(ownerRoot, "extracted/.retired-verification.pending"),
        },
      },
    );
    expect(JSON.parse(stdout.trim())).toEqual({
      before: false,
      retired: true,
      proved: true,
      after: false,
    });
    await expect(access(original)).rejects.toMatchObject({ code: "ENOENT" });
  },
  30_000,
);
