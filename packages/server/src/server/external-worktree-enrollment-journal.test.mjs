import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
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
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { manifestDigest, scanRelease } from "../../../../scripts/dev-update-store.mjs";
const hooks = registerHooks({
  resolve(specifier, context, next) {
    return next(
      [
        "./external-task-worktree.js",
        "./external-worktree-enrollment-journal.js",
        "./project-new-task-placement.js",
        "./project-worktree-volume.js",
        "./external-task-workspace-adoption.js",
        "./owner-task-storage-admission.js",
        "./owner-new-task-placement.js",
      ].includes(specifier)
        ? specifier.replace(/\.js$/, ".ts")
        : specifier,
      context,
    );
  },
});
const {
  beginJournaledExternalEnrollment,
  inspectJournaledExternalEnrollment,
  readExternalOwnerRetentionEnrollment,
} = await import("./external-worktree-enrollment-journal.ts");
const { enrollExternalTaskWorktree } = await import("./external-task-worktree.ts");
const { attestExternalTaskSealedDonor } = await import("./external-task-sealed-donor.ts");
const { adoptJournaledExternalTask } = await import("./external-task-workspace-adoption.ts");
const { enrollProjectOwnedDevelopmentTask } = await import("./project-owned-task-enrollment.ts");
const { issueOwnerTaskStorageAdmission } = await import("./owner-task-storage-admission.ts");
const { enrollNativeOwnerTask } = await import("./owner-task-native-enrollment.ts");
const { setExternalOwnerTaskRetainedArchive } = await import("./external-owner-task-retention.ts");
const { createExternalOwnerIdleRetentionGuard } =
  await import("./external-owner-retention-admission.ts");
const { WorkspaceTaskFinalizationGate } = await import("./workspace-task-finalization-gate.ts");
hooks.deregister();

const exec = promisify(execFile);
async function fixture(t) {
  const home = await realpath(await mkdtemp(path.join(tmpdir(), "paseo-enroll-intent-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const repository = path.join(home, "repo"),
    mount = path.join(home, "mock external");
  const projectParent = path.join(mount, "tasks/project1"),
    journalRoot = path.join(home, "journal");
  await mkdir(projectParent, { recursive: true });
  await mkdir(journalRoot, { mode: 0o700 });
  await exec("git", ["init", "-q", repository]);
  for (const name of ["package.json", "package-lock.json"]) {
    await writeFile(path.join(repository, name), "{}");
  }
  await exec("git", ["add", "."], { cwd: repository });
  await exec(
    "git",
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-qm",
      "seed",
      "--allow-empty",
    ],
    { cwd: repository },
  );
  const baseCommit = (await exec("git", ["rev-parse", "HEAD"], { cwd: repository })).stdout.trim();
  const state = { live: true, detachOnAdd: false, addCalls: 0, donorAvailable: true };
  const intentPath = path.join(journalRoot, "wks_test.intent.json");
  const outcomePath = path.join(journalRoot, "wks_test.enrolled.json");
  const input = {
    journalRoot,
    workspaceId: "wks_test",
    projectId: "prj_test",
    donor: { id: "sealed", digest: "a".repeat(64) },
    enrollment: {
      repository,
      projectParent,
      commonGitDir: path.join(repository, ".git"),
      slug: "task-only",
      branch: "test/enrolled",
      baseCommit,
      placement: {
        kind: "external",
        profile: {
          mount,
          volumeUuid: "94e3fb1a-11f4-46ac-8152-8984ff512883",
          worktreesRoot: path.dirname(projectParent),
          releases: path.join(mount, "donors"),
        },
        async assertCurrent(parent, target) {
          if (parent !== undefined) assert.equal(parent, projectParent);
          if (!state.live) throw Error("detached");
          if (target) assert.ok((await lstat(target)).isDirectory());
        },
      },
    },
  };
  const ports = {
    async attestDonor(bound) {
      assert.equal(bound.donor.digest, input.donor.digest);
      if (!state.donorAvailable) throw Error("donor not verified");
    },
    async git(args, options) {
      if (args.includes("add")) {
        state.addCalls++;
        const intent = JSON.parse(await readFile(intentPath, "utf8"));
        assert.equal(intent.baseCommit, baseCommit);
        assert.equal(intent.donor.digest, input.donor.digest);
      }
      const result = await exec("git", args, options);
      if (args.includes("add") && state.detachOnAdd) {
        state.live = false;
        await rename(projectParent, projectParent + ".detached");
      }
      return result;
    },
  };
  return { input, ports, state, intentPath, outcomePath };
}

test("durable commit precedes native Git and inspect is idempotent/read-only", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await inspectJournaledExternalEnrollment(f.input, f.ports), {
    state: "not-started",
  });
  const bound = await beginJournaledExternalEnrollment(f.input, f.ports);
  assert.equal(
    JSON.parse(await readFile(f.outcomePath, "utf8")).binding.worktreeRoot,
    bound.worktreeRoot,
  );
  assert.deepEqual(await inspectJournaledExternalEnrollment(f.input, f.ports), {
    state: "enrolled",
    binding: bound,
  });
  await assert.rejects(
    beginJournaledExternalEnrollment(f.input, f.ports),
    /outcome already exists/,
  );
  assert.equal(f.state.addCalls, 1);
});

test("detach after Git remains pending; reconnect recovers only the existing locked registration", async (t) => {
  const f = await fixture(t);
  f.state.detachOnAdd = true;
  await assert.rejects(beginJournaledExternalEnrollment(f.input, f.ports), /locked registration/);
  assert.deepEqual(await inspectJournaledExternalEnrollment(f.input, f.ports), {
    state: "pending",
  });
  await rename(f.input.enrollment.projectParent + ".detached", f.input.enrollment.projectParent);
  f.state.live = true;
  assert.equal(
    (await inspectJournaledExternalEnrollment(f.input, f.ports)).state,
    "locked-recoverable",
  );
  await assert.rejects(beginJournaledExternalEnrollment(f.input, f.ports), /intent already exists/);
  await assert.rejects(lstat(f.outcomePath), { code: "ENOENT" });
  assert.equal(f.state.addCalls, 1);
});

test("failed donor proof creates no intent; malformed or conflicting intent does not retry", async (t) => {
  const f = await fixture(t);
  f.state.donorAvailable = false;
  await assert.rejects(beginJournaledExternalEnrollment(f.input, f.ports), /donor not verified/);
  await assert.rejects(lstat(f.intentPath), { code: "ENOENT" });
  f.state.donorAvailable = true;
  await writeFile(f.intentPath, "{partial", { mode: 0o600 });
  await assert.rejects(inspectJournaledExternalEnrollment(f.input, f.ports), SyntaxError);
  await assert.rejects(beginJournaledExternalEnrollment(f.input, f.ports), /intent already exists/);
  assert.equal(f.state.addCalls, 0);
});

test("concurrent starts use one exact private intent and dispatch Git once", async (t) => {
  const f = await fixture(t);
  const results = await Promise.allSettled([
    beginJournaledExternalEnrollment(f.input, f.ports),
    beginJournaledExternalEnrollment(f.input, f.ports),
  ]);
  assert.equal(results.filter((x) => x.status === "fulfilled").length, 1);
  assert.equal(f.state.addCalls, 1);
  await assert.rejects(
    inspectJournaledExternalEnrollment({ ...f.input, projectId: "prj_other" }, f.ports),
    /different/,
  );
});

async function actualSeal(f) {
  const { enrollment, donor, projectId } = f.input;
  const releaseRoot = path.join(enrollment.placement.profile.releases, donor.id);
  const dependency = path.join(releaseRoot, "node_modules/fixture/index.js");
  await mkdir(path.dirname(dependency), { recursive: true });
  await writeFile(dependency, "only verified content");
  for (const name of ["package.json", "package-lock.json"]) {
    await writeFile(path.join(releaseRoot, name), "{}");
  }
  const manifest = {
    schemaVersion: 1,
    id: donor.id,
    stateCompatibility: "preserve",
    sourceRevision: enrollment.baseCommit,
    entries: await scanRelease(releaseRoot),
  };
  await writeFile(path.join(releaseRoot, "release.json"), JSON.stringify(manifest));
  donor.digest = manifestDigest(manifest);
  const authority = {
    hostId: "host_fixture",
    projectId,
    sourceRoot: enrollment.repository,
    donor: { ...donor },
    placement: { ...enrollment.placement.profile },
  };
  f.ports.attestDonor = (input) =>
    attestExternalTaskSealedDonor(input, {
      hostId: authority.hostId,
      authority: async () => structuredClone(authority),
      git: f.ports.git,
    });
  return { dependency, authority };
}

function proposedRecord(f, hostId) {
  const { enrollment, projectId, workspaceId } = f.input;
  const worktreeRoot = path.join(enrollment.projectParent, enrollment.slug);
  return {
    workspaceId,
    projectId,
    creatorAgent: { serverId: hostId, agentId: "agent_fixture" },
    worktreeRoot,
    cwd: worktreeRoot,
    workspacePurpose: "task",
    kind: "worktree",
    isPaseoOwnedWorktree: true,
    mainRepoRoot: enrollment.repository,
    branch: enrollment.branch,
    archivedAt: null,
  };
}

function testingRegistry() {
  const entries = new Map();
  const registry = {
    async commitLeadAssociationMutation(stage, validate) {
      const updates = stage(entries);
      await validate();
      for (const record of updates) entries.set(record.workspaceId, record);
    },
  };
  return { entries, registry };
}

test("real sealed donor and Git journal adopt only an unclaimed exact task, still unprepared", async (t) => {
  const f = await fixture(t);
  const { authority } = await actualSeal(f);
  const { registry, entries } = testingRegistry();
  const ports = { ...f.ports, registry, hostId: authority.hostId, authorized: () => true };
  const record = proposedRecord(f, authority.hostId);
  await assert.rejects(adoptJournaledExternalTask(f.input, record, ports), /completed/);
  const binding = await beginJournaledExternalEnrollment(f.input, ports);
  const adopted = await adoptJournaledExternalTask(f.input, record, ports);
  assert.deepEqual(adopted.externalTaskPlacement, binding);
  assert.equal(entries.get(record.workspaceId).managedDependencyPreparation, undefined);
  await assert.rejects(adoptJournaledExternalTask(f.input, record, ports), /already claimed/);
  assert.equal(f.state.addCalls, 1);
});

test("tamper of native donor or mismatched approved digest prevents enrollment/admission", async (t) => {
  const f = await fixture(t);
  const { dependency, authority } = await actualSeal(f);
  const { registry, entries } = testingRegistry();
  const ports = { ...f.ports, registry, hostId: authority.hostId, authorized: () => true };
  const record = proposedRecord(f, authority.hostId);
  await assert.rejects(
    beginJournaledExternalEnrollment(
      { ...f.input, donor: { ...f.input.donor, digest: "b".repeat(64) } },
      ports,
    ),
    /does not authorize/,
  );
  await beginJournaledExternalEnrollment(f.input, ports);
  await writeFile(dependency, "tampered");
  await assert.rejects(adoptJournaledExternalTask(f.input, record, ports), /completed/);
  assert.equal(entries.size, 0);
});

test("foreign same-path same-commit generic lock cannot masquerade as the journal nonce", async (t) => {
  const f = await fixture(t);
  const { authority } = await actualSeal(f);
  const { registry, entries } = testingRegistry();
  const ports = { ...f.ports, registry, hostId: authority.hostId, authorized: () => true };
  const foreignGit = (args, options) => exec("git", args, options);
  await enrollExternalTaskWorktree(f.input.enrollment, foreignGit);
  await assert.rejects(beginJournaledExternalEnrollment(f.input, ports), /already exists/);
  assert.deepEqual(await inspectJournaledExternalEnrollment(f.input, ports), { state: "pending" });
  await assert.rejects(
    adoptJournaledExternalTask(f.input, proposedRecord(f, authority.hostId), ports),
    /completed/,
  );
  assert.equal(entries.size, 0);
});

async function scopedFixture(t, prepareFixture) {
  const f = await fixture(t);
  await prepareFixture?.(f);
  const { authority } = await actualSeal(f);
  const { registry, entries } = testingRegistry();
  const source = {
    hostId: authority.hostId,
    projectId: authority.projectId,
    repository: authority.sourceRoot,
    repositoryIdentity: "local-canonical-git",
  };
  const creator = {
    hostId: source.hostId,
    projectId: source.projectId,
    workspaceId: "wks_parent",
    agentId: "agent_fixture",
  };
  const state = { mounted: true, creator: true, internalCalls: 0 };
  const record = { ...proposedRecord(f, source.hostId), parentWorkspaceId: creator.workspaceId };
  const ports = {
    ...f.ports,
    registry,
    hostId: source.hostId,
    authorized: () => true,
    creatorCurrent: async (seen) => {
      assert.deepEqual(seen, creator);
      return state.creator;
    },
    project: async () => ({
      projectId: source.projectId,
      rootPath: source.repository,
      kind: "git",
      archivedAt: null,
      projectStorageLocations: {
        revision: 1,
        preferredLocationId: "46ccde92-5944-48d2-934b-f09194453c9e",
        locations: [
          {
            id: "46ccde92-5944-48d2-934b-f09194453c9e",
            placement: f.input.enrollment.placement.profile,
          },
        ],
      },
    }),
    donor: async () => ({
      hostId: source.hostId,
      projectId: source.projectId,
      sourceRoot: source.repository,
      repositoryIdentity: source.repositoryIdentity,
      donor: f.input.donor,
    }),
    mountCheck: async () => (state.mounted ? f.input.enrollment.placement : { kind: "internal" }),
    attest: async () => f.ports.attestDonor(f.input),
    stage: async () => ({ journal: f.input, record }),
    internal: async () => {
      state.internalCalls++;
      return "existing-internal-allocator";
    },
  };
  return { f, source, creator, ports, state, entries };
}

test("scoped owned new-task boundary composes external selection, donor, Git and registry", async (t) => {
  const d = await scopedFixture(t);
  const result = await enrollProjectOwnedDevelopmentTask(d.source, d.creator, "automatic", d.ports);
  assert.equal(result.kind, "external");
  assert.equal(result.workspace.creatorAgent.agentId, d.creator.agentId);
  assert.equal(result.workspace.parentWorkspaceId, d.creator.workspaceId);
  assert.ok(result.workspace.externalTaskPlacement);
  assert.equal(result.workspace.managedDependencyPreparation, undefined);
  assert.equal(d.entries.size, 1);
  assert.equal(d.state.internalCalls, 0);
});

test("owned auto absence and override delegate internally; loss after selection never does", async (t) => {
  const d = await scopedFixture(t);
  const choose = (mode) => enrollProjectOwnedDevelopmentTask(d.source, d.creator, mode, d.ports);
  assert.equal((await choose("internal")).kind, "internal");
  d.state.mounted = false;
  assert.equal((await choose("automatic")).kind, "internal");
  await assert.rejects(lstat(d.f.intentPath), { code: "ENOENT" });
  d.state.mounted = true;
  d.f.state.detachOnAdd = true;
  await assert.rejects(choose("automatic"), /locked registration/);
  assert.equal(d.state.internalCalls, 2);
  assert.equal(d.f.state.addCalls, 1);
  assert.equal(d.entries.size, 0);
  assert.ok((await lstat(d.f.intentPath)).isFile());
});

test("unavailable caller is refused before new location selection or Git mutation", async (t) => {
  const d = await scopedFixture(t);
  d.state.creator = false;
  await assert.rejects(
    enrollProjectOwnedDevelopmentTask(d.source, d.creator, "automatic", d.ports),
    /creator or parent/,
  );
  assert.equal(d.state.internalCalls, 0);
  assert.equal(d.f.state.addCalls, 0);
});

async function ownerFixture(t, prepareFixture) {
  const d = await scopedFixture(t, prepareFixture);
  const origin = { live: true, hooks: [] };
  const admission = issueOwnerTaskStorageAdmission({
    projectId: d.source.projectId,
    workspaceId: d.f.input.workspaceId,
    trustedSourceCurrent: () => origin.live,
    permissionsCurrent: () => true,
  });
  const input = {
    admission,
    workspaceId: d.f.input.workspaceId,
    source: d.source,
    choice: "automatic",
  };
  const ports = {
    ...d.ports,
    prepareBranch: async () => d.f.input,
    candidate: async () => {
      const { creatorAgent: _, ...owner } = proposedRecord(d.f, d.source.hostId);
      return owner;
    },
    afterGit: async () => {
      origin.hooks.push("post-git");
      assert.equal(d.entries.size, 0);
    },
    publish: async (record) => {
      origin.hooks.push("post-registry");
      assert.deepEqual(d.entries.get(record.workspaceId), record);
    },
  };
  return { ...d, origin, input, ports };
}

test("native owner enrolled through a real sealed donor and persistent Git journal, without a fabricated parent", async (t) => {
  const d = await ownerFixture(t);
  const result = await enrollNativeOwnerTask(d.input, d.ports);
  assert.equal(result.kind, "external");
  assert.deepEqual(result.workspace.externalOwnerTaskOrigin, {
    kind: "authenticated-owner",
    hostId: d.source.hostId,
  });
  assert.deepEqual(result.workspace.externalDependencyDonor, d.f.input.donor);
  assert.equal(result.workspace.creatorAgent, undefined);
  assert.equal(result.workspace.parentWorkspaceId, undefined);
  assert.equal(result.workspace.managedDependencyPreparation, undefined);
  assert.deepEqual(d.origin.hooks, ["post-git", "post-registry"]);
  const persisted = JSON.parse(await readFile(d.f.intentPath, "utf8"));
  assert.deepEqual(persisted.ownerOrigin, result.workspace.externalOwnerTaskOrigin);
});

test("native owner uses normal internal route only on explicit override or absence; late detach leaves one intent", async (t) => {
  const d = await ownerFixture(t);
  assert.equal(
    (await enrollNativeOwnerTask({ ...d.input, choice: "internal" }, d.ports)).result,
    "existing-internal-allocator",
  );
  d.state.mounted = false;
  assert.equal((await enrollNativeOwnerTask(d.input, d.ports)).kind, "internal");
  d.state.mounted = true;
  d.f.state.detachOnAdd = true;
  await assert.rejects(enrollNativeOwnerTask(d.input, d.ports), /locked registration/);
  assert.equal(d.f.state.addCalls, 1);
  assert.equal(d.state.internalCalls, 2);
  assert.deepEqual(d.origin.hooks, []);
  assert.equal(d.entries.size, 0);
});

test("losing owner authority after the post-Git lifecycle leaves no registry publication or fallback", async (t) => {
  const d = await ownerFixture(t);
  await assert.rejects(
    enrollNativeOwnerTask(d.input, {
      ...d.ports,
      afterGit: async () => {
        d.origin.live = false;
      },
    }),
    /no longer current/,
  );
  assert.equal(d.entries.size, 0);
  assert.equal(d.f.state.addCalls, 1);
  assert.equal(d.state.internalCalls, 0);
});

async function configureOptionalPhysicalOwnerFixture(f) {
  const parent = process.env.PASEO_TEST_NATIVE_OWNER_FIXTURE;
  const mount = process.env.PASEO_TEST_NATIVE_OWNER_MOUNT;
  const volumeUuid = process.env.PASEO_TEST_NATIVE_OWNER_UUID;
  const paseo = path.join(mount, "Paseo");
  assert.equal(path.dirname(mount), "/Volumes");
  assert.equal(path.dirname(parent), paseo);
  assert.match(path.basename(parent), /^paseo-owner-worker-fixture\.[A-Za-z0-9]+$/);
  const directories = [mount, paseo, parent];
  const identities = await Promise.all(directories.map((dir) => lstat(dir)));
  assert.equal(identities[0].dev, identities[1].dev);
  assert.equal(identities[0].dev, identities[2].dev);
  assert.notEqual(identities[0].dev, (await lstat(f.input.enrollment.repository)).dev);
  assert.equal(identities[2].uid, process.getuid());
  assert.equal(identities[2].mode & 0o077, 0);
  assert.deepEqual(await readdir(parent), []);
  async function verifyChain() {
    const result = await exec("/usr/sbin/diskutil", ["info", "-plist", mount]);
    const info = (key) =>
      execFileSync("/usr/bin/plutil", ["-extract", key, "raw", "-"], {
        input: result.stdout,
        encoding: "utf8",
      }).trim();
    assert.equal(info("MountPoint"), mount);
    assert.equal(info("VolumeUUID"), volumeUuid);
    assert.equal(info("FilesystemType"), "apfs");
    assert.equal(info("Internal"), "false");
    for (const [index, dir] of directories.entries()) {
      assert.equal(await realpath(dir), dir);
      const current = await lstat(dir);
      assert.ok(current.isDirectory());
      assert.equal(current.dev, identities[index].dev);
      assert.equal(current.ino, identities[index].ino);
    }
  }
  await verifyChain();
  const worktreesRoot = path.join(parent, "worktrees");
  const projectParent = path.join(worktreesRoot, "project1");
  const releases = path.join(parent, "donors");
  for (const directory of [worktreesRoot, projectParent, releases]) {
    await verifyChain();
    await mkdir(directory, { mode: 0o700 });
  }
  const { selectNewProjectPlacement } = await import("./project-worktree-volume.ts");
  const placement = await selectNewProjectPlacement({ mount, volumeUuid, worktreesRoot, releases });
  assert.equal(placement.kind, "external");
  f.input.enrollment.projectParent = projectParent;
  f.input.enrollment.placement = {
    ...placement,
    async assertCurrent(...args) {
      await verifyChain();
      await placement.assertCurrent(...args);
    },
  };
}

test(
  "owner native Git adoption uses real project/workspace persistence and ordinary workspace lifecycle",
  { skip: !process.env.PASEO_TEST_NATIVE_REGISTRY },
  async (t) => {
    const native = Boolean(process.env.PASEO_TEST_NATIVE_OWNER_FIXTURE);
    const d = await ownerFixture(t, native ? configureOptionalPhysicalOwnerFixture : undefined);
    const { FileBackedProjectRegistry, FileBackedWorkspaceRegistry, createPersistedProjectRecord } =
      await import("./workspace-registry.ts");
    const { createWorkspaceProvisioningService } =
      await import("./session/workspace-provisioning/workspace-provisioning-service.ts");
    const { createPaseoWorktree, completeOwnerExternalCreation } =
      await import("./paseo-worktree-service.ts");
    const { readPaseoWorktreeMetadata } = await import("../utils/worktree-metadata.ts");
    const { default: pino } = await import("pino");
    const logger = pino({ level: "silent" });
    const registryFile = path.join(d.f.input.journalRoot, "registry-workspaces.json");
    const registry = new FileBackedWorkspaceRegistry(registryFile, logger);
    const projects = new FileBackedProjectRegistry(
      path.join(d.f.input.journalRoot, "registry-projects.json"),
      logger,
    );
    const date = new Date().toISOString();
    await projects.upsert({
      ...createPersistedProjectRecord({
        projectId: d.source.projectId,
        rootPath: d.source.repository,
        displayName: "Disposable repo",
        kind: "git",
        createdAt: date,
        updatedAt: date,
      }),
      projectStorageLocations: (await d.ports.project()).projectStorageLocations,
    });
    const created = [];
    const provisioning = createWorkspaceProvisioningService({
      serverId: d.source.hostId,
      workspaceRegistry: registry,
      projectRegistry: projects,
      workspaceGitService: {},
      isDirectory: async () => true,
      logger,
      lifecycle: { emit: (name) => created.push(name) },
    });
    let reserved;
    const ports = {
      ...d.ports,
      registry,
      project: (id) => projects.get(id),
      candidate: async ({ enrollment, projectId, workspaceId }) => {
        const root = path.join(enrollment.projectParent, enrollment.slug);
        reserved = await provisioning.prepareOwnerNativeWorktreeCandidate(
          {
            projectId,
            workspaceId,
            sourceCwd: d.source.repository,
            repoRoot: d.source.repository,
            cwd: root,
            worktreeRoot: root,
            branch: enrollment.branch,
            baseBranch: "refs/heads/main",
          },
          d.input.admission,
        );
        assert.equal(await registry.get(workspaceId), null);
        return reserved.workspace;
      },
      afterGit: async (candidate) => {
        await assert.rejects(
          provisioning.publishOwnerNativeWorktreeCandidate(reserved, d.input.admission),
          /has not committed/,
        );
        await completeOwnerExternalCreation(
          {
            sourceCwd: d.source.repository,
            sourceCheckout: d.source.repository,
            worktree: { worktreePath: candidate.worktreeRoot, branchName: candidate.branch },
            baseRef: "refs/heads/main",
            baseCommit: d.f.input.enrollment.baseCommit,
            async check() {
              assert.ok((await lstat(candidate.worktreeRoot)).isDirectory());
              await d.f.input.enrollment.placement.assertCurrent(
                d.f.input.enrollment.projectParent,
                candidate.worktreeRoot,
              );
            },
          },
          {
            async wait(name) {
              created.push(name);
            },
          },
        );
      },
      publish: async () =>
        provisioning.publishOwnerNativeWorktreeCandidate(reserved, d.input.admission),
    };
    const result = await createPaseoWorktree(
      {
        cwd: d.source.repository,
        projectId: d.source.projectId,
        workspaceId: d.input.workspaceId,
        ownerStorageAdmission: d.input.admission,
      },
      {
        github: {},
        workspaceGitService: {},
        workspaceProvisioning: provisioning,
        async ownerPlacement(nativeInput) {
          assert.equal(nativeInput.ownerStorageAdmission, d.input.admission);
          const routed = await enrollNativeOwnerTask(d.input, ports);
          assert.equal(routed.kind, "external");
          return {
            kind: "external",
            result: {
              created: true,
              repoRoot: d.source.repository,
              workspace: routed.workspace,
              worktree: {
                worktreePath: routed.workspace.worktreeRoot,
                branchName: routed.workspace.branch,
              },
              intent: {
                kind: "branch-off",
                branchName: routed.workspace.branch,
                baseBranch: "refs/heads/main",
              },
            },
          };
        },
      },
    );
    assert.deepEqual(created, ["worktree.create.after", "workspace.create.after"]);
    assert.equal(
      (await readPaseoWorktreeMetadata(result.workspace.worktreeRoot)).reviewBaseSha,
      d.f.input.enrollment.baseCommit,
    );
    const reopened = new FileBackedWorkspaceRegistry(registryFile, logger);
    assert.deepEqual(await reopened.get(d.input.workspaceId), result.workspace);
    assert.equal(result.workspace.managedDependencyPreparation, undefined);
    const { issueTaskDependencyPreparation } = await import("./workspace-managed-dependencies.ts");
    await assert.rejects(
      issueTaskDependencyPreparation(reopened, d.source.hostId, d.input.workspaceId),
      /requires its exact project-bound setup recipe/,
    );
    const binding = { projectId: d.source.projectId, recipeFingerprint: "a".repeat(64) };
    await assert.rejects(
      issueTaskDependencyPreparation(reopened, "wrong-host", d.input.workspaceId, binding),
      /bound to a different host/,
    );
    if (native) {
      const { prepareRegisteredTaskDependencies, resolveProjectDependencyRecipe } =
        await import("./project-dependency-setup.ts");
      const { repository } = await import("./development-review.ts");
      const recipe = {
        serverId: d.source.hostId,
        projectId: d.source.projectId,
        sourceWorkspaceId: "provenance-only",
        sourceRoot: d.source.repository,
        repository: await repository({ cwd: d.source.repository }),
        releases: d.f.input.enrollment.placement.profile.releases,
        donor: d.f.input.donor,
      };
      const resolveCurrent = () =>
        resolveProjectDependencyRecipe({
          configured: recipe,
          registry: reopened,
          projects,
          workspaceId: d.input.workspaceId,
          serverId: d.source.hostId,
          protectedRoots: [d.f.input.journalRoot],
        });
      const requested = await resolveCurrent();
      await prepareRegisteredTaskDependencies({
        ...requested,
        registry: reopened,
        serverId: d.source.hostId,
        workspaceId: d.input.workspaceId,
        home: d.f.input.journalRoot,
        entry: fileURLToPath(
          new URL("../../../../scripts/project-dependency-preparation.mjs", import.meta.url),
        ),
        signal: AbortSignal.timeout(60_000),
        async validateCurrent() {
          assert.deepEqual(await resolveCurrent(), requested);
        },
      });
      const final = await new FileBackedWorkspaceRegistry(registryFile, logger).get(
        d.input.workspaceId,
      );
      assert.equal(final.managedDependencyPreparation.state, "prepared");
      assert.equal(final.managedDependencyPreparation.writerState, "closed");
      assert.ok(final.managedDependencyPreparation.receipt.sha256);
      assert.equal(
        await readFile(path.join(final.cwd, "node_modules/fixture/index.js"), "utf8"),
        "only verified content",
      );
      return;
    }
    // The fixture used a simulated mount for enrollment. The actual worker
    // branch must not turn that into a real native mount proof.
    await assert.rejects(
      issueTaskDependencyPreparation(reopened, d.source.hostId, d.input.workspaceId, binding),
      /Invalid external project storage profile/,
    );
    assert.equal((await reopened.get(d.input.workspaceId)).managedDependencyPreparation, undefined);
    const { runWorktreeSetupInBackground } = await import("./worktree-session.ts");
    const updates = [];
    await runWorktreeSetupInBackground(
      {
        prepareTaskDependencies: async () => false,
        assertTaskRuntimeReady: () =>
          assert.fail("missing managed preparation must not enter runtime"),
        cacheWorkspaceSetupSnapshot: (_id, snapshot) => updates.push(snapshot),
        emit() {},
        emitWorkspaceUpdateForWorkspaceId() {},
        sessionLogger: logger,
        terminalManager: {
          registerCwdEnv: () => assert.fail("no environment without prepared receipt"),
        },
      },
      {
        requestCwd: d.source.repository,
        repoRoot: d.source.repository,
        workspaceId: result.workspace.workspaceId,
        worktree: result.worktree,
        shouldBootstrap: true,
        slug: path.basename(result.worktree.worktreePath),
        worktreePath: result.worktree.worktreePath,
        requireManagedDependencies: true,
      },
    );
    assert.deepEqual(
      updates.map(({ status }) => status),
      ["running", "failed"],
    );
    assert.match(updates[1].error, /requires a verified managed dependency receipt/);
  },
);

async function retainedOwnerFixture(t) {
  const d = await ownerFixture(t);
  const result = await enrollNativeOwnerTask(d.input, d.ports);
  const root = result.workspace.cwd;
  const git = (args, cwd = root) => d.f.ports.git(args, { cwd, timeout: 10_000 });
  const state = { available: true };
  const taskRetention = {
    hostId: d.source.hostId,
    registry: { ...d.ports.registry, get: async (id) => d.entries.get(id) ?? null },
    git: d.f.ports.git,
    authorized: () => true,
    readEnrollment: async (record) => ({
      ...d.f.input,
      ownerOrigin: record.externalOwnerTaskOrigin,
    }),
    whileQuiesced: async (id, action) => {
      assert.equal(id, d.input.workspaceId);
      return action(() => {
        if (!state.available) throw Error("Owner task writers were not confirmed closed");
      });
    },
  };
  return { ...d, root, git, state, taskRetention };
}

test("external archive-only and restore keep newer commit, staged/dirty files, exact lock and sibling", async (t) => {
  const d = await retainedOwnerFixture(t);
  const { root, git } = d;
  await writeFile(path.join(root, "committed.txt"), "new task work");
  await git(["add", "committed.txt"]);
  await git([
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-qm",
    "later work",
  ]);
  const later = (await git(["rev-parse", "HEAD"])).stdout.trim();
  assert.notEqual(later, d.f.input.enrollment.baseCommit);
  await writeFile(path.join(root, "staged.txt"), "staged");
  await git(["add", "staged.txt"]);
  await writeFile(path.join(root, "staged.txt"), "unstaged");
  const repo = d.source.repository;
  const sibling = path.join(path.dirname(repo), "sibling");
  await git(["worktree", "add", "-b", "sibling", sibling], repo);
  const inventory = (await git(["worktree", "list", "--porcelain"], repo)).stdout;
  const invoke = (operation) =>
    setExternalOwnerTaskRetainedArchive(
      { workspaceId: d.input.workspaceId, operation },
      d.taskRetention,
    );
  assert.ok((await invoke("archive")).archivedAt);
  d.f.state.live = false;
  await assert.rejects(invoke("restore"), /detached/);
  assert.ok(d.entries.get(d.input.workspaceId).archivedAt);
  d.f.state.live = true;
  assert.equal((await invoke("restore")).archivedAt, null);
  assert.equal((await git(["rev-parse", "HEAD"])).stdout.trim(), later);
  assert.equal((await git(["show", ":staged.txt"])).stdout, "staged");
  assert.equal(await readFile(path.join(root, "staged.txt"), "utf8"), "unstaged");
  assert.equal((await git(["worktree", "list", "--porcelain"], repo)).stdout, inventory);
});

test("external archive rejects foreign lock and unproved drain before registry mutation", async (t) => {
  const d = await retainedOwnerFixture(t);
  const invoke = () =>
    setExternalOwnerTaskRetainedArchive(
      { workspaceId: d.input.workspaceId, operation: "archive" },
      d.taskRetention,
    );
  d.state.available = false;
  await assert.rejects(invoke(), /writers were not confirmed closed/);
  d.state.available = true;
  await d.git(["worktree", "unlock", d.root], d.source.repository);
  await d.git(["worktree", "lock", "--reason", "not-owned", d.root], d.source.repository);
  await assert.rejects(invoke(), /exact locked worktree registration/);
  assert.equal(d.entries.get(d.input.workspaceId).archivedAt, null);
  assert.ok((await lstat(d.root)).isDirectory());
});

test("external archive identity refuses same-path checkout substitution despite matching old Git pointer", async (t) => {
  const d = await retainedOwnerFixture(t);
  const original = d.root + ".original";
  await rename(d.root, original);
  await mkdir(d.root);
  await writeFile(path.join(d.root, ".git"), await readFile(path.join(original, ".git")));
  await assert.rejects(
    setExternalOwnerTaskRetainedArchive(
      { workspaceId: d.input.workspaceId, operation: "archive" },
      d.taskRetention,
    ),
    /checkout or retention journal was replaced/,
  );
  assert.equal(d.entries.get(d.input.workspaceId).archivedAt, null);
  assert.ok((await lstat(original)).isDirectory());
});

test("owner lifecycle reloads exact journal and uses scoped idle admission without reopening runtime", async (t) => {
  const d = await retainedOwnerFixture(t);
  const gate = new WorkspaceTaskFinalizationGate();
  gate.watch(d.input.workspaceId, ["owner-agent"]);
  const probe = { services: 1 };
  const ports = {
    ...d.taskRetention,
    readEnrollment: (record) =>
      readExternalOwnerRetentionEnrollment(d.f.input.journalRoot, record, async (pinned) => {
        assert.deepEqual(pinned, record.externalTaskPlacement);
        await d.f.input.enrollment.placement.assertCurrent(
          pinned.projectParent,
          pinned.worktreeRoot,
        );
        return d.f.input.enrollment.placement;
      }),
    whileQuiesced: createExternalOwnerIdleRetentionGuard({
      gate,
      async inventory(id) {
        assert.equal(id, d.input.workspaceId);
        assert.throws(() => gate.agentActivity("owner-agent"), /finalization/);
        assert.throws(() => gate.admit(id), /finalization/);
        gate.admit("unrelated")();
        return { liveAgents: 0, terminals: 0, setup: false, services: probe.services };
      },
    }),
  };
  const invoke = (operation) =>
    setExternalOwnerTaskRetainedArchive({ workspaceId: d.input.workspaceId, operation }, ports);
  await assert.rejects(invoke("archive"), /Stop the exact task/);
  assert.equal(d.entries.get(d.input.workspaceId).archivedAt, null);
  probe.services = 0;
  const archived = await invoke("archive");
  assert.ok(archived.archivedAt);
  const stored = d.entries.get(d.input.workspaceId);
  d.entries.set(d.input.workspaceId, { ...stored, branch: "foreign" });
  await assert.rejects(invoke("restore"), /differs from the exact registered task/);
  d.entries.set(d.input.workspaceId, stored);
  assert.equal((await invoke("restore")).archivedAt, null);
  assert.doesNotThrow(() => gate.admit(d.input.workspaceId)());
});
