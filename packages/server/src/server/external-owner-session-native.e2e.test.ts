import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import path from "node:path";

import { expect, test } from "vitest";
import { createTestLogger } from "../test-utils/test-logger.js";
import { repository } from "./development-review.js";
import { DaemonClient } from "./test-utils/index.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "./test-utils/paseo-daemon.js";
import {
  createPersistedProjectRecord,
  FileBackedProjectRegistry,
  FileBackedWorkspaceRegistry,
} from "./workspace-registry.js";

const fixturePath = process.env.PASEO_TEST_NATIVE_SESSION_ROOT;
const mount = process.env.PASEO_TEST_NATIVE_SESSION_MOUNT;
const volumeUuid = process.env.PASEO_TEST_NATIVE_SESSION_UUID;

async function provePhysicalFixture(parent: string, externalMount: string, uuid: string) {
  assert.equal(path.dirname(externalMount), "/Volumes");
  const paseo = path.join(externalMount, "Paseo");
  assert.equal(path.dirname(parent), paseo);
  assert.match(path.basename(parent), /^paseo-owner-session-fixture\.[A-Za-z0-9]+$/);
  const directories = [externalMount, paseo, parent];
  const identities = await Promise.all(directories.map((directory) => lstat(directory)));
  assert.equal(identities[2]!.uid, process.getuid());
  assert.equal(identities[2]!.mode & 0o077, 0);
  const check = async () => {
    const plist = execFileSync("/usr/sbin/diskutil", ["info", "-plist", externalMount]);
    const value = (key: string) =>
      execFileSync("/usr/bin/plutil", ["-extract", key, "raw", "-"], {
        input: plist,
        encoding: "utf8",
      }).trim();
    assert.equal(value("MountPoint"), externalMount);
    assert.equal(value("VolumeUUID"), uuid);
    assert.equal(value("FilesystemType"), "apfs");
    assert.equal(value("Internal"), "false");
    for (const [index, directory] of directories.entries()) {
      assert.equal(await realpath(directory), directory);
      const identity = await lstat(directory);
      assert.ok(identity.isDirectory());
      assert.equal(identity.dev, identities[0]!.dev);
      assert.equal(identity.ino, identities[index]!.ino);
    }
  };
  await check();
  assert.deepEqual(await readdir(parent), []);
  return { check, device: identities[0]!.dev };
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trimEnd();
}

async function localSession(daemon: TestPaseoDaemon) {
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    localCredential: async () =>
      (await readFile(path.join(daemon.paseoHome, "local-credential"), "utf8")).trim(),
  });
  await client.connect();
  return client;
}

async function assertCanonicalWireList(client: DaemonClient, projectId: string, uuid: string) {
  const canonical = await client.manageProjectStorage(projectId, { kind: "list" });
  expect(canonical.snapshot?.locations[0]?.placement.volumeUuid).toBe(uuid.toLowerCase());
  expect(canonical.snapshot?.locations[0]?.state).toBe("connected");
}

async function waitForSetup(
  client: DaemonClient,
  id: string,
  readWorkspace: () => ReturnType<FileBackedWorkspaceRegistry["get"]>,
) {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const { snapshot } = await client.fetchWorkspaceSetupStatus(id);
    if (snapshot?.status === "completed") return;
    if (snapshot?.status === "failed" || snapshot?.status === "blocked" || Date.now() >= deadline) {
      const preparation = (await readWorkspace())?.managedDependencyPreparation;
      throw new Error(
        `Native owner workspace setup did not complete: ${JSON.stringify({
          status: snapshot?.status ?? "no status",
          error: snapshot?.error,
          output: snapshot?.detail.log.slice(-16_384),
          commands: snapshot?.detail.commands.map(({ command, exitCode, status, log }) => ({
            command,
            exitCode,
            status,
            output: log.slice(-8_192),
          })),
          preparation: preparation && {
            state: preparation.state,
            writerState: preparation.writerState,
          },
        })}`,
      );
    }
    await delay(200);
  }
}

test.skipIf(!fixturePath || !mount || !volumeUuid || process.platform !== "darwin")(
  "native physical owner Session creates one pinned checkout and parks/reopens without writing task files",
  async () => {
    assert.ok(fixturePath && mount && volumeUuid);
    const physical = await provePhysicalFixture(fixturePath, mount, volumeUuid);
    // This is an installed-runtime test. Source Session resolves its fixed worker
    // relative to src/, but the actual worker exists only in emitted dist/scripts.
    const worker = new URL(
      "../../dist/scripts/managed-dependencies/project-dependency-preparation.mjs",
      import.meta.url,
    );
    const entry = new URL("../../dist/server/server/bootstrap.js", import.meta.url);
    await realpath(worker).catch(() => {
      throw Error(
        "Build @getpaseo/server in this exact checkout before the native Session fixture",
      );
    });
    const built = (await import(
      /* @vite-ignore */ pathToFileURL(await realpath(entry)).href
    )) as typeof import("./bootstrap.js");

    const { manifestDigest, scanRelease } = (await import(
      new URL("../../../../scripts/dev-update-store.mjs", import.meta.url).href
    )) as {
      manifestDigest(value: unknown): string;
      scanRelease(root: string): Promise<Record<string, unknown>>;
    };
    const lab = await realpath(await mkdtemp(path.join(tmpdir(), "paseo-owner-session-native-")));
    const source = path.join(lab, "source");
    const staticDir = path.join(lab, "static");
    const home = path.join(lab, ".paseo");
    const internal = path.join(lab, "internal");
    const projectId = "prj_physical_owner_fixture";
    const worktreesRoot = path.join(fixturePath, "worktrees");
    const parent = path.join(worktreesRoot, projectId);
    const hiddenParent = path.join(worktreesRoot, projectId + ".fixture-offline");
    const releases = path.join(fixturePath, "donors");
    const donorRoot = path.join(releases, "fixture");
    const logger = createTestLogger();
    const workspaceFile = path.join(home, "projects", "workspaces.json");
    const start = () =>
      createTestPaseoDaemon({
        paseoHomeRoot: lab,
        worktreesRoot: internal,
        staticDir,
        desktopManaged: true,
        daemonFactory: built.createPaseoDaemon,
        cleanup: false,
        mcpEnabled: false,
      });
    let daemon: TestPaseoDaemon | undefined;
    let client: Awaited<ReturnType<typeof localSession>> | undefined;
    let hidden = false;
    try {
      assert.notEqual((await lstat(lab)).dev, physical.device);
      await mkdir(source);
      await mkdir(staticDir);
      await physical.check();
      await mkdir(parent, { recursive: true, mode: 0o700 });
      await physical.check();
      await mkdir(path.join(donorRoot, "node_modules/fixture"), { recursive: true, mode: 0o700 });
      for (const name of ["package.json", "package-lock.json"]) {
        await writeFile(path.join(source, name), "{}");
        await writeFile(path.join(donorRoot, name), "{}");
      }
      git(source, ["init", "-b", "main"]);
      git(source, ["add", "."]);
      git(source, [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-qm",
        "seed",
      ]);
      await writeFile(path.join(donorRoot, "node_modules/fixture/index.js"), "tiny sealed fixture");
      const release = {
        schemaVersion: 1,
        id: "fixture",
        sourceRevision: git(source, ["rev-parse", "HEAD"]),
        stateCompatibility: "preserve",
        entries: await scanRelease(donorRoot),
      };
      await writeFile(path.join(donorRoot, "release.json"), JSON.stringify(release));
      const donor = { id: release.id, digest: manifestDigest(release) };
      const projects = new FileBackedProjectRegistry(
        path.join(home, "projects", "projects.json"),
        logger,
      );
      const timestamp = new Date().toISOString();
      await projects.upsert(
        createPersistedProjectRecord({
          projectId,
          displayName: "Synthetic APFS owner project",
          kind: "git",
          rootPath: source,
          createdAt: timestamp,
          updatedAt: timestamp,
        }),
      );
      daemon = await start();
      client = await localSession(daemon);
      const serverId = daemon.daemon.getServerId();
      await client.patchDaemonConfig({
        projectDependencyRecipe: {
          serverId,
          projectId,
          sourceWorkspaceId: "synthetic-provenance-only",
          sourceRoot: source,
          repository: await repository({ cwd: source }),
          releases,
          donor,
        },
      });
      const listed = await client.manageProjectStorage(projectId, { kind: "list" });
      expect(listed.snapshot?.placementEnabled).toBe(true);
      const registered = await client.manageProjectStorage(projectId, {
        kind: "register",
        revision: listed.snapshot!.revision,
        worktreesRoot,
        releases,
      });
      expect(registered.error).toBeNull();
      const location = registered.snapshot!.locations[0]!;
      expect(location.placement.volumeUuid).toBe(volumeUuid.toLowerCase());
      await assertCanonicalWireList(client, projectId, volumeUuid);
      const preferred = await client.manageProjectStorage(projectId, {
        kind: "prefer",
        revision: registered.snapshot!.revision,
        locationId: location.id,
      });
      expect(preferred.error).toBeNull();

      const forced = await client.createWorkspace({
        source: {
          kind: "worktree",
          projectId,
          action: "branch-off",
          branchName: "physical-internal",
          worktreeSlug: "physical-internal",
          baseBranch: "main",
          storageChoice: "internal",
        },
      });
      assert.ok(forced.workspace && forced.error === null);
      expect(forced.workspace.workspaceDirectory.startsWith(internal + path.sep)).toBe(true);
      const create = {
        source: {
          kind: "worktree" as const,
          projectId,
          action: "branch-off" as const,
          branchName: "physical-external",
          worktreeSlug: "physical-external",
          baseBranch: "main",
        },
        idempotencyKey: "physical-owner-external-fixture",
      };
      const created = await client.createWorkspace(create);
      assert.ok(
        created.workspace && created.error === null,
        created.error ?? "external task missing",
      );
      const id = created.workspace.id;
      const root = path.join(parent, "physical-external");
      expect(created.workspace.workspaceDirectory).toBe(root);
      expect((await lstat(root)).dev).toBe(physical.device);
      expect((await client.createWorkspace(create)).workspace?.id).toBe(id);
      const before = git(source, ["worktree", "list", "--porcelain"]);
      expect(before.split("\n").filter((line) => line === "worktree " + root)).toHaveLength(1);
      expect(before).toContain("locked Paseo managed external storage ");
      const readWorkspace = () => new FileBackedWorkspaceRegistry(workspaceFile, logger).get(id);
      await waitForSetup(client, id, readWorkspace);
      const checkoutFile = path.join(root, "node_modules/fixture/index.js");
      const receiptFile = path.join(root, ".managed-dependencies.json");
      const receipt = await readFile(receiptFile);
      expect(await readFile(checkoutFile, "utf8")).toBe("tiny sealed fixture");
      await writeFile(path.join(root, "retained-owner-fixture.txt"), "dirty source survives");
      const parked = await client.setExternalWorkspaceParked(id, true);
      expect(parked).toMatchObject({ parked: true, error: null });
      const parkedRecord = await readWorkspace();
      expect(parkedRecord?.archivedAt).toBeTruthy();
      expect(parkedRecord?.externalTaskPlacement?.worktreeRoot).toBe(root);
      expect(parkedRecord?.managedDependencyPreparation?.writerState).toBe("closed");

      // Remove only the exact synthetic project-parent path from the probe.
      // The native volume stays mounted; an actual detach/eject is never done.
      await physical.check();
      await rename(parent, hiddenParent);
      hidden = true;
      await client.close();
      client = undefined;
      await daemon.close();
      daemon = undefined;
      daemon = await start();
      client = await localSession(daemon);
      expect(daemon.daemon.getServerId()).toBe(serverId);
      const unavailable = await client.setExternalWorkspaceParked(id, false);
      expect(unavailable.parked).toBeNull();
      expect(unavailable.error).toBeTruthy();
      expect(await readWorkspace()).toEqual(parkedRecord);
      await physical.check();
      await rename(hiddenParent, parent);
      hidden = false;
      const reopened = await client.setExternalWorkspaceParked(id, false);
      expect(reopened).toMatchObject({ parked: false, error: null });
      expect((await readWorkspace())?.cwd).toBe(root);
      expect((await readWorkspace())?.managedDependencyPreparation).toEqual(
        parkedRecord?.managedDependencyPreparation,
      );
      expect(await readFile(receiptFile)).toEqual(receipt);
      expect(await readFile(path.join(root, "retained-owner-fixture.txt"), "utf8")).toBe(
        "dirty source survives",
      );
      expect(git(source, ["worktree", "list", "--porcelain"])).toBe(before);
      expect((await lstat(forced.workspace.workspaceDirectory)).isDirectory()).toBe(true);
    } finally {
      try {
        if (hidden) {
          await physical.check();
          await rename(hiddenParent, parent);
        }
      } finally {
        await client?.close().catch(() => {});
        await daemon?.close();
        await rm(lab, { recursive: true, force: true });
      }
      // Keep the exact external synthetic folder for checked recoverable Trash.
    }
  },
  120_000,
);
