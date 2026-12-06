import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import test from "node:test";
import {
  assertRegisteredReleaseSpool,
  ensureInternalProjectReleaseSpool,
  readRegisteredReleaseSpool,
  readInstalledProjectViaPinnedCli,
} from "./registered-release-spool.mjs";

const daemon = {
  pid: 14,
  startedAt: "start",
  listen: "local",
  version: "0.16.45",
  serverId: "current",
};
const projectId = "prj_exact";
const storage = {
  mount: "/Volumes/fixture",
  volumeUuid: "11111111-1111-1111-1111-111111111111",
  releases: "/Volumes/fixture/Paseo/a-different-releases-root",
  worktreesRoot: "/Volumes/fixture/Paseo/worktrees",
};
const git = { common: "/fixture/source/.git", dev: "1", ino: "8" };
const releases = { dev: "2", ino: "7" };
function fixture() {
  const project = {
    projectId,
    repository: "/fixture/source",
    settingsRevision: 4,
    preferredLocationId: "preferred",
    locations: [{ id: "preferred", placement: storage }],
  };
  const ports = {
    read: async () => ({ daemon, project: structuredClone(project) }),
    repositoryIdentity: async () => git,
    directoryIdentity: async () => releases,
    select: async (profile) => ({
      kind: "external",
      profile,
      assertCurrent: async () => {},
    }),
  };
  return { project, ports };
}

test("publishes only the exact authenticated registered storage tuple", async () => {
  const { project, ports } = fixture();
  const selected = await readRegisteredReleaseSpool(projectId, daemon, ports);
  assert.equal(selected.proof.storage.releases, storage.releases);
  await assertRegisteredReleaseSpool(
    { registration: selected.proof },
    daemon,
    ports
  );
  project.settingsRevision++;
  await assert.rejects(
    assertRegisteredReleaseSpool(
      { registration: selected.proof },
      daemon,
      ports
    ),
    /independent project proof/
  );
});

test("replacement daemon, drift, wrong physical identity, and disconnection cannot use the old proof", async () => {
  const { project, ports } = fixture();
  const { proof } = await readRegisteredReleaseSpool(projectId, daemon, ports);
  await assert.rejects(
    assertRegisteredReleaseSpool(
      { registration: proof },
      { ...daemon, pid: 15 },
      ports
    ),
    /installed project authority/
  );
  await assert.rejects(
    assertRegisteredReleaseSpool({ registration: proof }, daemon, {
      ...ports,
      directoryIdentity: async () => ({ ...releases, ino: "8" }),
    }),
    /independent project proof/
  );
  await assert.rejects(
    readRegisteredReleaseSpool(projectId, daemon, {
      ...ports,
      select: async (profile) => ({
        kind: "external",
        profile,
        assertCurrent: async () => {
          project.settingsRevision++;
        },
      }),
    }),
    /source or storage changed/
  );
  const absent = { ...ports, select: async () => ({ kind: "internal" }) };
  assert.equal(
    (await readRegisteredReleaseSpool(projectId, daemon, absent)).reason,
    "external-absent"
  );
  await assert.rejects(
    assertRegisteredReleaseSpool({ registration: proof }, daemon, absent),
    /independent project proof/
  );
});

test("tracked operator reads through its exact pinned CLI without inheriting ambient endpoints", async () => {
  const root = await mkdtemp(
    path.join(await realpath(os.tmpdir()), "paseo-release-read-")
  );
  try {
    const cli = path.join(root, "cli.mjs");
    const contents =
      "console.log(JSON.stringify({ args: process.argv.slice(2), inherited: process.env.PASEO_PASSWORD ?? null }));";
    await writeFile(cli, contents);
    const binding = {
      cli,
      cliSha256: createHash("sha256").update(contents).digest("hex"),
      home: root,
      daemonHome: path.join(root, "fixture-home"),
    };
    const observed = await readInstalledProjectViaPinnedCli(binding, projectId);
    assert.deepEqual(observed, {
      args: [
        "daemon",
        "project-storage-inspect",
        "--home",
        binding.daemonHome,
        "--project-id",
        projectId,
        "--json",
      ],
      inherited: null,
    });
    await writeFile(cli, contents + " ");
    await assert.rejects(
      readInstalledProjectViaPinnedCli(binding, projectId),
      /Reviewed project inspection CLI changed/
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


test("internal releases always reuse the same project-scoped manager and reject redirected roots", async (t) => {
  const home = await mkdtemp(path.join(await realpath(os.tmpdir()), "paseo-release-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const expected = path.join(home, "workspaces", "Paseo Releases", projectId);
  assert.equal(await ensureInternalProjectReleaseSpool(home, projectId), expected);
  assert.equal(await ensureInternalProjectReleaseSpool(home, projectId), expected);
  assert.notEqual(await ensureInternalProjectReleaseSpool(home, "prj_second"), expected);
  await assert.rejects(ensureInternalProjectReleaseSpool(home, "../project"), /registered release project ID/);
  const target = path.join(home, "other");
  await mkdir(target, { mode: 0o700 });
  await symlink(target, path.join(path.dirname(expected), "prj_redirected"));
  await assert.rejects(ensureInternalProjectReleaseSpool(home, "prj_redirected"), /private and physical/);
});
