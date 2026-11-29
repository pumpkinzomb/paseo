// Resolve and verify registered storage before any publication or cleanup. Packet
// fields are equality assertions, not authority to choose arbitrary paths.
import { execFile } from "node:child_process";
import { lstat, mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual as equal, promisify } from "node:util";
import { selectNewProjectPlacement } from "../packages/server/src/server/project-worktree-volume.ts";

const run = promisify(execFile);
const id = /^prj_[A-Za-z0-9_-]{1,128}$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const locId = /^[A-Za-z0-9_-]{1,128}$/;

async function directoryIdentity(file) {
  const stat = await lstat(file, { bigint: true });
  if (
    !stat.isDirectory() ||
    (await realpath(file)) !== file ||
    stat.uid !== BigInt(process.getuid()) ||
    (stat.mode & 0o022n) !== 0n
  )
    throw Error("Registered release directory is not private and physical");
  return { dev: String(stat.dev), ino: String(stat.ino) };
}

/** New internal releases have a single managed, project-scoped parent.
 * Do not derive the fallback from the current checkout or move existing jobs. */
export async function ensureInternalProjectReleaseSpool(home, projectId) {
  if (!id.test(projectId ?? "") || !path.isAbsolute(home ?? "") || path.normalize(home) !== home)
    throw Error("Exact home and registered release project ID required");
  let parent = home;
  let parentIdentity = await directoryIdentity(parent);
  for (const component of ["workspaces", "Paseo Releases", projectId]) {
    const next = path.join(parent, component);
    if (!equal(await directoryIdentity(parent), parentIdentity))
      throw Error("Internal release parent changed");
    await mkdir(next, { mode: 0o700 }).catch((error) => {
      if (error.code !== "EEXIST") throw error;
    });
    const nextIdentity = await directoryIdentity(next);
    if (!equal(await directoryIdentity(parent), parentIdentity) ||
        nextIdentity.dev !== parentIdentity.dev)
      throw Error("Internal release parent or disk changed");
    parent = next;
    parentIdentity = nextIdentity;
  }
  return parent;
}

async function repositoryIdentity(repository) {
  const git = async (...args) =>
    (
      await run("/usr/bin/git", ["-C", repository, "rev-parse", ...args], {
        env: { LANG: "C", PATH: "/usr/bin:/bin" },
        timeout: 5000,
        maxBuffer: 32768,
      })
    ).stdout.trim();
  await directoryIdentity(repository);
  if ((await git("--show-toplevel")) !== repository)
    throw Error(
      "Registered release repository is not a canonical Git checkout"
    );
  const common = await realpath(
    await git("--path-format=absolute", "--git-common-dir")
  );
  // Reject a linked-worktree alias even if it happens to share Git identity.
  if (common !== path.join(repository, ".git"))
    throw Error("Registered repository is not the primary checkout");
  return { common, ...(await directoryIdentity(common)) };
}

export async function readRegisteredReleaseSpool(projectId, daemon, ports) {
  if (!id.test(projectId ?? ""))
    throw Error("Exact native release project ID required");
  const read = async () => {
    const reply = await ports.read(projectId);
    if (
      !reply?.daemon ||
      !["pid", "startedAt", "listen", "version", "serverId"].every(
        (k) => daemon[k] != null && reply.daemon[k] === daemon[k]
      )
    )
      throw Error("Exact authenticated installed project authority changed");
    const p = reply.project;
    if (
      p?.projectId !== projectId ||
      !path.isAbsolute(p.repository ?? "") ||
      !Number.isSafeInteger(p.settingsRevision) ||
      p.settingsRevision < 0 ||
      !Array.isArray(p.locations)
    )
      throw Error("Exact registered project storage unavailable");
    return p;
  };
  const p = await read();
  const git = await (ports.repositoryIdentity ?? repositoryIdentity)(
    p.repository
  );
  if (p.preferredLocationId === null) {
    if (!equal(p, await read()))
      throw Error("Registered release preference changed");
    return {
      kind: "internal",
      reason: "unconfigured",
      repository: p.repository,
      git,
    };
  }
  const entries = p.locations.filter(
    (entry) => entry.id === p.preferredLocationId
  );
  if (!locId.test(p.preferredLocationId ?? "") || entries.length !== 1)
    throw Error("Registered release preference is not unique");
  const placement = await (ports.select ?? selectNewProjectPlacement)(
    entries[0].placement
  );
  if (placement.kind === "internal") {
    if (!equal(p, await read()))
      throw Error("Registered release preference changed");
    return {
      kind: "internal",
      reason: "external-absent",
      repository: p.repository,
      git,
    };
  }
  const storage = placement.profile;
  if (
    !uuid.test(storage.volumeUuid) ||
    !storage.releases.startsWith(path.join(storage.mount, "Paseo") + path.sep)
  )
    throw Error(
      "Registered releases must be below the mounted Paseo directory"
    );
  const releasesIdentity = await (ports.directoryIdentity ?? directoryIdentity)(
    storage.releases
  );
  await placement.assertCurrent();
  if (
    !equal(p, await read()) ||
    !equal(
      git,
      await (ports.repositoryIdentity ?? repositoryIdentity)(p.repository)
    ) ||
    !equal(
      releasesIdentity,
      await (ports.directoryIdentity ?? directoryIdentity)(storage.releases)
    )
  )
    throw Error("Registered release source or storage changed");
  return {
    kind: "external",
    proof: {
      schemaVersion: 2,
      projectId,
      repository: p.repository,
      git,
      storageRevision: p.settingsRevision,
      locationId: p.preferredLocationId,
      storage: { ...storage },
      releasesIdentity,
    },
  };
}

export async function assertRegisteredReleaseSpool(spec, daemon, ports) {
  const result = await readRegisteredReleaseSpool(
    spec.registration?.projectId,
    daemon,
    ports
  );
  if (result.kind !== "external" || !equal(result.proof, spec.registration))
    throw Error(
      "Registered release spool no longer matches its independent project proof"
    );
  return result.proof;
}

/** From the operator's already reviewed built CLI; execute no caller-selected
 * endpoint or password, and check the executable before and after each read. */
export async function readInstalledProjectViaPinnedCli(
  { cli, cliSha256, home, daemonHome },
  projectId
) {
  const { createHash } = await import("node:crypto");
  const { readFile } = await import("node:fs/promises");
  const assertCli = async () => {
    if (
      !/^[a-f0-9]{64}$/.test(cliSha256) ||
      (await realpath(cli)) !== cli ||
      createHash("sha256")
        .update(await readFile(cli))
        .digest("hex") !== cliSha256
    )
      throw Error("Reviewed project inspection CLI changed");
  };
  await assertCli();
  const response = await run(
    process.execPath,
    [
      cli,
      "daemon",
      "project-storage-inspect",
      "--home",
      daemonHome,
      "--project-id",
      projectId,
      "--json",
    ],
    {
      timeout: 15000,
      maxBuffer: 1024 * 1024,
      env: {
        HOME: home,
        PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
        LANG: "en_US.UTF-8",
      },
    }
  );
  await assertCli();
  return JSON.parse(response.stdout);
}
