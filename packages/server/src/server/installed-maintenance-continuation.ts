import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { createHash, randomBytes, verify } from "node:crypto";
import { request } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";
import os from "node:os";
import { z } from "zod";

export const INSTALLED_MAINTENANCE_TRUST = Object.freeze({
  teamId: "3S673N48Y4",
  authority: "Developer ID Application: Taewon Park (3S673N48Y4)",
  bundleId: "sh.paseo.local",
});
const exec = promisify(execFile);
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const owner = z
  .object({
    pid: z.number().int().positive(),
    startedAt: z.string().min(1),
    executable: z.string().min(1),
  })
  .strict();
const markerSchema = z
  .object({
    schemaVersion: z.literal(1),
    purpose: z.literal("installed-maintenance"),
    planDigest: sha,
    nonce: z.string().regex(/^[a-f0-9]{64}$/),
    home: z.string(),
    serverId: z.string().min(1),
    sourceRevision: z.string().regex(/^[a-f0-9]{40}$/),
    teamId: z.string().regex(/^[A-Z0-9]{10}$/),
    candidateToken: z.string().regex(/^[a-f0-9]{32}$/),
    candidateAsarSha256: sha,
    owner,
    publicKey: z.string().min(1).max(1024),
  })
  .strict();
const grantSchema = z
  .object({
    payload: markerSchema
      .extend({
        scope: z.literal("start-installed-daemon"),
        executor: owner,
        generation: z.string().uuid(),
        challenge: z
          .object({
            port: z.number().int().min(1).max(65535),
            publicKey: z.string().min(1).max(1024),
          })
          .strict(),
      })
      .strict(),
    signature: z
      .string()
      .regex(/^[A-Za-z0-9+/]+={0,2}$/)
      .max(256),
  })
  .strict();
export type InstalledMaintenanceMarker = z.infer<typeof markerSchema>;

async function privateDirectory(directory: string) {
  const info = await lstat(directory);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    info.uid !== process.getuid!() ||
    (info.mode & 0o777) !== 0o700 ||
    (await realpath(directory)) !== directory
  )
    throw Error("Untrusted installed maintenance directory");
}
async function record(file: string) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.uid !== process.getuid!() ||
      (info.mode & 0o777) !== 0o600 ||
      info.size > 16384
    )
      throw Error("Untrusted installed maintenance record");
    const bytes = await handle.readFile("utf8");
    return { bytes, dev: info.dev, ino: info.ino };
  } finally {
    await handle.close();
  }
}

export function authenticateInstalledMaintenanceGrant(rawMarker: unknown, encoded: string) {
  if (encoded.length > 32768) throw Error("Maintenance grant too large");
  const grant = grantSchema.parse(JSON.parse(Buffer.from(encoded, "base64").toString("utf8")));
  const marker = markerSchema.parse(rawMarker);
  if (marker.teamId !== INSTALLED_MAINTENANCE_TRUST.teamId)
    throw Error("Untrusted installed maintenance signing root");
  const {
    scope: _scope,
    generation: _generation,
    executor: _executor,
    challenge: _challenge,
    ...binding
  } = grant.payload;
  if (
    JSON.stringify(binding) !== JSON.stringify(marker) ||
    !verify(
      null,
      Buffer.from(JSON.stringify(grant.payload)),
      marker.publicKey,
      Buffer.from(grant.signature, "base64"),
    )
  )
    throw Error("Unauthenticated installed maintenance continuation");
  return { marker, grant };
}

export function assertMaintenanceListenerWitness(output: string, pid: number, port: number) {
  const fields = output.trim().split("\n");
  if (
    fields.length !== 3 ||
    fields[0] !== `p${pid}` ||
    !/^f[0-9]+$/.test(fields[1]) ||
    fields[2] !== `n127.0.0.1:${port}`
  )
    throw Error("Maintenance listener is not owned by the exact live helper");
}
async function assertChallengeListener(
  executor: InstalledMaintenanceMarker["owner"],
  port: number,
) {
  const processInfo = (
    await exec("/bin/ps", ["-p", String(executor.pid), "-o", "lstart=", "-o", "comm="], {
      timeout: 5000,
      maxBuffer: 16384,
    })
  ).stdout.trim();
  if (
    !processInfo.endsWith(executor.executable) ||
    processInfo.slice(0, -executor.executable.length).trim() !== executor.startedAt
  )
    throw Error("Maintenance challenge owner absent or reused");
  const witness = (
    await exec(
      "/usr/sbin/lsof",
      ["-nP", "-a", "-p", String(executor.pid), `-iTCP:${port}`, "-sTCP:LISTEN", "-Fpn"],
      { timeout: 5000, maxBuffer: 16384 },
    )
  ).stdout;
  assertMaintenanceListenerWitness(witness, executor.pid, port);
}
export async function verifyLiveMaintenanceChallenge(
  encoded: string,
  grant: z.infer<typeof grantSchema>,
  phase: string,
) {
  const executor = grant.payload.executor,
    endpoint = grant.payload.challenge;
  await assertChallengeListener(executor, endpoint.port);
  const nonce = randomBytes(32).toString("hex"),
    body = JSON.stringify({ grant: encoded, nonce });
  const response = await new Promise<string>((resolve, reject) => {
    const req = request(
      {
        hostname: "127.0.0.1",
        port: endpoint.port,
        path: "/installed-maintenance/start",
        method: "POST",
        agent: false,
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
        timeout: 3000,
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          reject(Error("Live helper did not issue this maintenance grant"));
          return;
        }
        let value = "";
        res.on("data", (chunk) => {
          value += chunk.toString();
          if (Buffer.byteLength(value) > 8192)
            res.destroy(Error("Maintenance challenge response too large"));
        });
        res.on("error", reject);
        res.on("end", () => resolve(value));
      },
    );
    req.on("error", reject);
    req.on("timeout", () => req.destroy(Error("Maintenance challenge deadline")));
    req.end(body);
  });
  const result = z
    .object({
      payload: z.unknown(),
      signature: z
        .string()
        .regex(/^[A-Za-z0-9+/]+={0,2}$/)
        .max(256),
    })
    .strict()
    .parse(JSON.parse(response));
  const expected = {
    schemaVersion: 1,
    nonce,
    grantSha256: createHash("sha256").update(encoded).digest("hex"),
    home: grant.payload.home,
    serverId: grant.payload.serverId,
    sourceRevision: grant.payload.sourceRevision,
    candidateToken: grant.payload.candidateToken,
    planDigest: grant.payload.planDigest,
    generation: grant.payload.generation,
    executor,
    phase,
  };
  if (
    JSON.stringify(result.payload) !== JSON.stringify(expected) ||
    !verify(
      null,
      Buffer.from(JSON.stringify(result.payload)),
      endpoint.publicKey,
      Buffer.from(result.signature, "base64"),
    )
  )
    throw Error("Live maintenance challenge binding changed");
  await assertChallengeListener(executor, endpoint.port);
}

const strandedContinuation = z
  .object({
    interruptedToken: z.string().regex(/^[a-f0-9]{32}$/),
    interruptedDigest: sha,
    reviewedRecovery: sha,
  })
  .strict();
// Incident-bound exception; the desktop also requires exact offline evidence
// before it can mint this signed continuation. Do not permit arbitrary finalized plans.
const finalizedStrandedScope = Object.freeze({
  interruptedToken: "d3192819c69cda59579fca72ded72a66",
  interruptedDigest: "a0548a95d932eb8b58c803af9f7bcac9ef190763bb19e656d29f03202c41f081",
  originalVersion: "0.16.32",
  correctedVersion: "0.16.33",
});
const atomic0193Stranded = Object.freeze({
  interruptedToken: "2566a6eb30f6bbd96700039a76c2fb57",
  interruptedDigest: "89ab6fc3e9cdff50e0840ced65c3cfeaffcd22bcfece5940c5fb16956de1f6dd",
  originalVersion: "0.19.1",
  correctedVersion: "0.19.3",
});
function isAtomic0193Stranded(scope: z.infer<typeof strandedContinuation>) {
  return (
    scope.interruptedToken === atomic0193Stranded.interruptedToken &&
    scope.interruptedDigest === atomic0193Stranded.interruptedDigest
  );
}
function assertFinalizedStrandedScope(
  scope: z.infer<typeof strandedContinuation>,
  candidateToken: string,
  originalVersion: string | undefined,
  nextVersion: string | undefined,
  verifiedVersion: string | undefined,
) {
  const expected = isAtomic0193Stranded(scope) ? atomic0193Stranded : finalizedStrandedScope;
  if (
    scope.interruptedToken === candidateToken ||
    scope.interruptedToken !== expected.interruptedToken ||
    scope.interruptedDigest !== expected.interruptedDigest ||
    originalVersion !== expected.originalVersion ||
    nextVersion !== expected.correctedVersion ||
    verifiedVersion !== expected.correctedVersion
  )
    throw Error("Finalized predecessor stranded continuation scope changed");
}
type MaintenanceInvocationKind =
  | "completed"
  | "precommit"
  | { stranded: z.infer<typeof strandedContinuation> };

/** Match the entire kernel-observed command for this sealed executable. The
 * kind comes only from the plan whose bytes were matched to the signed marker.
 */
export function assertMaintenanceOwnerInvocation(
  args: string,
  executable: string,
  planDigest: string,
  kind: MaintenanceInvocationKind,
) {
  if (typeof kind !== "string") {
    const proof = kind.stranded;
    const tuple = `${proof.interruptedToken}:${proof.interruptedDigest}:${proof.reviewedRecovery}`;
    if (
      args !== `${executable} --paseo-installed-maintenance=roll-forward-stranded:${tuple}` &&
      args !== `${executable} --paseo-installed-maintenance=recover-stranded:${tuple}`
    )
      throw Error("Maintenance owner invocation changed");
    return;
  }
  const suffix = kind === "precommit" ? "-precommit" : "";
  if (
    args !== `${executable} --paseo-installed-maintenance=apply${suffix}:${planDigest}` &&
    args !== `${executable} --paseo-installed-maintenance=recover${suffix}:${planDigest}`
  )
    throw Error("Maintenance owner invocation changed");
}

async function verifyMaintenanceOwnerAndChild(
  root: string,
  userHome: string,
  marker: InstalledMaintenanceMarker,
  executor: InstalledMaintenanceMarker["owner"],
  invocationKind: MaintenanceInvocationKind,
) {
  const candidate = path.join(root, "candidates", marker.candidateToken, "Neko Agent.app");
  const executable = path.join(candidate, "Contents", "MacOS", "Neko Agent");
  if (executor.executable !== executable || (await realpath(executable)) !== executable)
    throw Error("Maintenance executable changed");
  const { stdout: processInfo } = await exec(
    "/bin/ps",
    ["-p", String(executor.pid), "-o", "lstart=", "-o", "comm="],
    { timeout: 5000, maxBuffer: 16384 },
  );
  const line = processInfo.trim();
  if (!line.endsWith(executable) || line.slice(0, -executable.length).trim() !== executor.startedAt)
    throw Error("Maintenance external owner absent or changed");
  const args = (
    await exec("/bin/ps", ["-p", String(executor.pid), "-o", "command="], {
      timeout: 5000,
      maxBuffer: 16384,
    })
  ).stdout.trim();
  assertMaintenanceOwnerInvocation(args, executable, marker.planDigest, invocationKind);
  const modulePath = fileURLToPath(import.meta.url);
  const asarIndex = modulePath.indexOf("/Contents/Resources/app.asar/");
  if (asarIndex < 0) throw Error("Maintenance child must use sealed packaged source");
  const childBundle = modulePath.slice(0, asarIndex);
  const installed = path.join(userHome, "Documents", "Paseo", "Neko Agent.app");
  if (childBundle !== candidate && childBundle !== installed)
    throw Error("Unapproved maintenance child bundle");
  const requirement = `=anchor apple generic and identifier "sh.paseo.local" and certificate leaf[subject.OU] = "${INSTALLED_MAINTENANCE_TRUST.teamId}" and certificate leaf[subject.CN] = "${INSTALLED_MAINTENANCE_TRUST.authority}"`;
  for (const bundle of new Set([candidate, childBundle])) {
    await exec("/usr/bin/codesign", ["--verify", "--strict", "--deep", "-R", requirement, bundle], {
      timeout: 20000,
      maxBuffer: 16384,
    });
    // Electron's patched fs interprets .asar as a virtual directory. The trust
    // digest must cover the physical sealed archive, including in Node mode.
    const physicalFs = createRequire(import.meta.url)("original-fs") as typeof import("node:fs");
    const archive = await physicalFs.promises.open(
      path.join(bundle, "Contents", "Resources", "app.asar"),
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    try {
      const hash = createHash("sha256");
      for await (const chunk of archive.createReadStream({ autoClose: false })) hash.update(chunk);
      if (hash.digest("hex") !== marker.candidateAsarSha256)
        throw Error("Maintenance child source changed");
    } finally {
      await archive.close();
    }
  }
}

export async function assertContinuationPlan(bytes: string, marker: InstalledMaintenanceMarker) {
  if (createHash("sha256").update(bytes).digest("hex") !== marker.planDigest)
    throw Error("Maintenance plan changed");
  const plan = z
    .object({
      schemaVersion: z.literal(1),
      purpose: z.literal("installed-maintenance"),
      appReplacement: z.literal("atomic-exchange-v1").optional(),
      precommit: z
        .object({
          finalized: z.literal(true).optional(),
          legacyFinalizedControl: z.literal(true).optional(),
          active: z.object({ dev: z.number(), ino: z.number() }).strict(),
          archived: z.object({ dev: z.number(), ino: z.number() }).strict(),
          finalization: sha,
          previousApproval: z
            .object({ bytes: z.string().max(8192), dev: z.number(), ino: z.number() })
            .strict()
            .nullable(),
          control: z
            .object({ bytes: z.string().max(8192), dev: z.number(), ino: z.number() })
            .strict(),
        })
        .strict()
        .optional(),
      stranded: strandedContinuation.optional(),
      approval: z
        .object({
          teamId: z.literal(INSTALLED_MAINTENANCE_TRUST.teamId),
          bundleId: z.literal(INSTALLED_MAINTENANCE_TRUST.bundleId),
          capability: z
            .object({
              token: z.string(),
              oldRevision: z.string().optional(),
              nextRevision: z.string(),
              nextVersion: z.string().optional(),
              original: z
                .object({
                  uid: z.number(),
                  home: z.string(),
                  serverId: z.string(),
                  version: z.string().optional(),
                })
                .passthrough(),
            })
            .passthrough(),
        })
        .passthrough(),
      installed: z
        .object({ revision: z.string(), asarSha256: z.string(), version: z.string() })
        .passthrough()
        .optional(),
      candidate: z
        .object({ revision: z.string(), asarSha256: z.string(), version: z.string().optional() })
        .passthrough(),
    })
    .passthrough()
    .parse(JSON.parse(bytes));
  const c = plan.approval.capability;
  const verifyContinuationIdentity = async () => {
    if (
      c.original.uid !== process.getuid!() ||
      c.original.home !== marker.home ||
      c.original.serverId !== marker.serverId ||
      c.token !== marker.candidateToken ||
      c.nextRevision !== marker.sourceRevision ||
      plan.candidate.revision !== marker.sourceRevision ||
      plan.candidate.asarSha256 !== marker.candidateAsarSha256 ||
      (await record(path.join(marker.home, "server-id"))).bytes.trim() !== marker.serverId
    )
      throw Error("Maintenance continuation plan identity mismatch");
  };
  await verifyContinuationIdentity();
  const verifyLegacyPlan = () => {
    if (
      plan.precommit?.legacyFinalizedControl &&
      (!plan.precommit.finalized ||
        plan.precommit.previousApproval !== null ||
        (plan.stranded && !isAtomic0193Stranded(plan.stranded)) ||
        c.oldRevision !== "212754dfedb49d7b933aa7c63618a04fad96360d" ||
        c.original.version !== "0.19.1" ||
        plan.installed?.revision !== c.oldRevision ||
        plan.installed.version !== "0.19.1" ||
        plan.installed.asarSha256 !==
          "6de6511857d283abaed563321a5b1e20cd59451455ef959b69700a262836bebb" ||
        c.nextVersion !== "0.19.3" ||
        plan.candidate.version !== c.nextVersion)
    )
      throw Error("Legacy finalized control continuation scope changed");
  };
  verifyLegacyPlan();
  // Finalized-predecessor plans carry the precommit-shaped archival evidence,
  // but the signed desktop owner uses the ordinary apply/recover invocation.
  if (plan.precommit?.finalized) {
    if (plan.precommit.previousApproval)
      throw Error("Finalized predecessor cannot claim staged approval");
    const scope = plan.stranded;
    if (!scope) return "completed" as const;
    if (isAtomic0193Stranded(scope) && !plan.precommit.legacyFinalizedControl)
      throw Error("Atomic stranded continuation requires the exact legacy finalized control proof");
    assertFinalizedStrandedScope(
      scope,
      c.token,
      c.original.version,
      c.nextVersion,
      plan.candidate.version,
    );
    return { stranded: scope };
  }
  if (plan.stranded) {
    if (!plan.precommit || plan.stranded.interruptedToken === c.token)
      throw Error("Maintenance stranded continuation scope changed");
    return { stranded: plan.stranded };
  }
  return plan.precommit ? ("precommit" as const) : ("completed" as const);
}

async function recheckContinuationFences(
  root: string,
  control: string,
  handoff: string,
  value: { provision: { dev: number; ino: number }; handoff: { dev: number; ino: number } },
  phaseBefore: Awaited<ReturnType<typeof record>>,
) {
  for (const [file, expected] of [
    [path.join(root, "provision.lock"), value.provision],
    [handoff, value.handoff],
  ] as const) {
    await privateDirectory(file);
    const info = await lstat(file);
    if (info.dev !== expected.dev || info.ino !== expected.ino)
      throw Error("Maintenance fence changed during challenge");
  }
  const phaseAfter = await record(path.join(control, "phase.json"));
  if (JSON.stringify(phaseBefore) !== JSON.stringify(phaseAfter))
    throw Error("Maintenance phase changed during challenge");
}
/** No token/boolean bypass: every startup seam authenticates the signed grant,
 * live signed external owner, exact private journal/locks and sealed child source.
 * The migration marker is checked separately and can never use this capability.
 */
export async function verifyInstalledMaintenanceContinuation(
  home: string,
  encoded: string,
): Promise<void> {
  if (process.platform !== "darwin") throw Error("Installed maintenance continuation unavailable");

  const userHome = os.homedir();
  const root = path.join(userHome, ".paseo-installed");
  const markerFile = path.join(home, ".home-activation-lease-v1");
  await privateDirectory(home);
  const before = await record(markerFile);
  const { marker, grant } = authenticateInstalledMaintenanceGrant(
    JSON.parse(before.bytes),
    encoded,
  );
  const catalog = path.join(root, "maintenance-transactions-v1");
  const control = path.join(catalog, marker.candidateToken);
  for (const dir of [
    root,
    catalog,
    control,
    path.join(control, "owner.lock"),
    path.join(root, "provision.lock"),
  ])
    await privateDirectory(dir);
  const lockFile = path.join(control, "owner.lock", "owner.json");
  const executor = grant.payload.executor;
  if (marker.home !== home) throw Error("Maintenance home changed");
  const ownership = await record(lockFile);
  const value = z
    .object({
      marker: markerSchema,
      executor: owner,
      provision: z.object({ dev: z.number(), ino: z.number() }).strict(),
      handoff: z.object({ dev: z.number(), ino: z.number() }).strict(),
      activation: z.object({ dev: z.number(), ino: z.number() }).strict(),
    })
    .strict()
    .parse(JSON.parse(ownership.bytes));
  if (
    JSON.stringify(value.marker) !== JSON.stringify(marker) ||
    JSON.stringify(value.executor) !== JSON.stringify(executor) ||
    value.activation.dev !== before.dev ||
    value.activation.ino !== before.ino
  )
    throw Error("Maintenance owner changed");
  const handoff = path.join(root, "daemon-update-v1", "handoff.lock");
  await privateDirectory(handoff);
  for (const [file, expected] of [
    [path.join(root, "provision.lock"), value.provision],
    [handoff, value.handoff],
  ] as const) {
    const info = await lstat(file);
    if (info.dev !== expected.dev || info.ino !== expected.ino)
      throw Error("Maintenance startup fence changed");
  }
  const plan = await record(path.join(control, "plan.json"));
  const invocationKind = await assertContinuationPlan(plan.bytes, marker);
  const phaseBefore = await record(path.join(control, "phase.json"));
  const phase = z
    .object({
      schemaVersion: z.literal(1),
      planDigest: sha,
      phase: z.enum(["installed", "starting", "started", "registered", "ready"]),
      generation: z.string().uuid(),
    })
    .strict()
    .parse(JSON.parse(phaseBefore.bytes));
  if (phase.planDigest !== marker.planDigest || phase.generation !== grant.payload.generation)
    throw Error("Maintenance startup phase changed");
  await verifyMaintenanceOwnerAndChild(root, userHome, marker, executor, invocationKind);
  await verifyLiveMaintenanceChallenge(encoded, grant, phase.phase);
  await verifyMaintenanceOwnerAndChild(root, userHome, marker, executor, invocationKind);
  await recheckContinuationFences(root, control, handoff, value, phaseBefore);
  const after = await record(markerFile),
    afterOwner = await record(lockFile);
  if (
    after.bytes !== before.bytes ||
    after.ino !== before.ino ||
    after.dev !== before.dev ||
    afterOwner.bytes !== ownership.bytes ||
    afterOwner.ino !== ownership.ino ||
    afterOwner.dev !== ownership.dev
  )
    throw Error("Maintenance capability changed during startup");
}
