import { execFileSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  readInstalledArtifactVersion,
  sweepOlderInstalledBuilds,
} from "./older-installed-builds.js";

let root: string;
const token = (n: number) => n.toString(16).padStart(32, "0");
const slot = (version: string, n: number) => `versions/${version}/20261125.1.0--${token(n)}`;
const absolute = (relative: string) => path.join(root, relative);
async function file(relative: string, content: string) {
  await mkdir(path.dirname(absolute(relative)), { recursive: true });
  await writeFile(absolute(relative), content);
}
const exists = async (relative: string) =>
  lstat(absolute(relative)).then(
    () => true,
    () => false,
  );
const scan = (overrides: Partial<Parameters<typeof sweepOlderInstalledBuilds>[0]> = {}) =>
  sweepOlderInstalledBuilds({
    root,
    installedVersion: "0.16.49",
    currentToken: token(49),
    assertIdle: async () => {},
    inUse: async () => false,
    readVersion: async (p) =>
      (await import("node:fs/promises")).readFile(
        p.endsWith(".zip") ? p : path.join(p, "version"),
        "utf8",
      ),
    ...overrides,
  });

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "paseo-old-build-sweep-")));
});
afterEach(async () => rm(root, { recursive: true, force: true }));

it("sweeps multiple older generations including never-installed archives and split legacy payloads", async () => {
  const artifacts = [
    [`${slot("0.16.19", 1)}/candidate.zip`, "0.16.19"],
    [`${slot("0.16.40", 2)}/candidate.zip`, "0.16.40"],
    [`${slot("0.16.45", 3)}/candidate.zip`, "0.16.45"],
    [`candidates/${token(3)}/candidate.zip`, "0.16.45"],
    [`candidates/${token(3)}/candidate.app/version`, "0.16.45"],
    [`retention-scratch-v1/${token(1)}/extracted/Paseo.app/version`, "0.16.19"],
  ] as const;
  for (const [name, version] of artifacts) await file(name, version);
  const metadata = `${slot("0.16.19", 1)}/owner-v1.json`;
  await file(metadata, "{}");
  expect(await scan()).toEqual({
    archives: 3,
    candidates: 2,
    extracts: 1,
    failed: 0,
    next: null,
  });
  for (const [name] of artifacts) expect(await exists(name)).toBe(false);
  expect(await exists(metadata)).toBe(true);
  expect(await scan()).toEqual({
    archives: 0,
    candidates: 0,
    extracts: 0,
    failed: 0,
    next: null,
  });
});

it("keeps current, newer, busy, mismatched and unowned paths untouched", async () => {
  const kept = [
    [`${slot("0.16.49", 49)}/candidate.zip`, "0.16.49"],
    [`${slot("0.16.50", 50)}/candidate.zip`, "0.16.50"],
    [`${slot("0.16.44", 44)}/candidate.zip`, "0.16.50"],
    [`candidates/${token(49)}/candidate.zip`, "0.16.10"],
    [`candidates/${token(45)}/candidate.zip`, "0.16.45"],
    [`retention-scratch-v1/${token(45)}/retire.lock/owner`, "busy"],
    [`retention-scratch-v1/${token(45)}/extracted/Paseo.app/version`, "0.16.45"],
    ["workspaces/source/candidate.zip", "0.16.10"],
    ["candidates/not-a-slot/candidate.zip", "0.16.10"],
  ] as const;
  for (const [name, version] of kept) await file(name, version);
  const link = `candidates/${token(9)}`;
  await symlink(absolute("workspaces/source"), absolute(link));
  expect(await scan({ inUse: async (target) => target.includes(token(45)) })).toEqual({
    archives: 0,
    candidates: 0,
    extracts: 0,
    failed: 0,
    next: null,
  });
  for (const [name] of kept) expect(await exists(name)).toBe(true);
  expect(await exists(link)).toBe(true);
});

it("retains a payload if the finalization fence rejects mutation", async () => {
  const target = `${slot("0.16.44", 44)}/candidate.zip`;
  await file(target, "0.16.44");
  const onRetained = vi.fn();
  expect(
    (
      await scan({
        assertIdle: async () => {
          throw Error("lost fence");
        },
        onRetained,
      })
    ).failed,
  ).toBe(1);
  expect(onRetained).toHaveBeenCalledWith("archives", expect.any(Error));
  expect(await exists(target)).toBe(true);
});

it.skipIf(process.platform !== "darwin")(
  "reads the version from a real Paseo ZIP without expanding it",
  async () => {
    await file(
      "Paseo.app/Contents/Info.plist",
      `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>sh.paseo.local</string>
<key>CFBundleShortVersionString</key><string>0.16.40</string>
</dict></plist>`,
    );
    execFileSync("/usr/bin/zip", ["-q", "candidate.zip", "Paseo.app/Contents/Info.plist"], {
      cwd: root,
    });
    expect(await readInstalledArtifactVersion(absolute("candidate.zip"))).toBe("0.16.40");
    expect(await readInstalledArtifactVersion(absolute("Paseo.app"))).toBe("0.16.40");
  },
);

it("walks small batches without reprocessing two payloads in the same slot", async () => {
  const names = [
    `${slot("0.16.40", 40)}/candidate.zip`,
    `candidates/${token(1)}/candidate.app/version`,
    `candidates/${token(1)}/candidate.zip`,
    `retention-scratch-v1/${token(2)}/extracted/Paseo.app/version`,
  ];
  for (const name of names) await file(name, "0.16.40");
  let after: string | null = null;
  for (const name of names) {
    const result = await scan({ page: { after, limit: 1 } });
    expect(result.archives + result.candidates + result.extracts).toBe(1);
    expect(await exists(name)).toBe(false);
    after = result.next;
  }
  expect(after).toBeNull();
});

function asarStub(version: string, name = "@getpaseo/desktop") {
  const manifest = Buffer.from(JSON.stringify({ name, version }));
  const json = Buffer.from(JSON.stringify({ files: { "package.json": { size: manifest.length, offset: "0" } } }));
  const header = Buffer.alloc(8 + Math.ceil(json.length / 4) * 4);
  header.writeUInt32LE(header.length - 4, 0);
  header.writeUInt32LE(json.length, 4);
  json.copy(header, 8);
  const prefix = Buffer.alloc(8);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(header.length, 4);
  return Buffer.concat([prefix, header, manifest]);
}

it("clears older ASAR-only app remnants, keeping the current token, fresh builds and unknown trees", async () => {
  const cases = [
    [`candidates/${token(12)}/candidate.app`, "0.16.12", true, false],
    [`retention-scratch-v1/${token(13)}/extracted/Paseo.app`, "0.16.13", true, false],
    [`candidates/${token(49)}/candidate.app`, "0.16.12", false, false],
    [`candidates/${token(50)}/candidate.app`, "0.16.50", false, false],
    [`candidates/${token(14)}/candidate.app`, "0.16.14", false, true],
  ] as const;
  for (const [bundle, version, , extra] of cases) {
    const archive = `${bundle}/Contents/Resources/app.asar`;
    await file(`${bundle}/Contents/Resources/default_app.asar`, "");
    await writeFile(absolute(archive), asarStub(version));
    if (extra) await file(`${bundle}/Contents/Resources/notes.txt`, "unrelated");
  }
  expect(await scan({ readVersion: readInstalledArtifactVersion })).toMatchObject({
    candidates: 1, extracts: 1, failed: 0,
  });
  for (const [bundle, , removed] of cases) expect(await exists(bundle)).toBe(!removed);
});
