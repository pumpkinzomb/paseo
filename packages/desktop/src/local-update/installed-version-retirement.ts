// Main-process only. No IPC, renderer or producer can supply authority.
import { execFile } from "node:child_process";
import { setTimeout as pause } from "node:timers/promises";
import { promisify } from "node:util";
import {
  resolveInstalledVersionArchive,
  retireForwardOnlyVersionArchives,
  withInstalledVersionRetirementFence,
  assertInstalledVersionArchiveLease,
  withInstalledVersionArchiveLease,
  retireLegacyDirectPredecessor,
  InstalledUpdateFinalizationBusy,
  InstalledVersionArchiveBusy,
  retireHistoricalLegacyZipOnly,
  hasEnrolledLegacyPredecessor,
  retireArchivedLegacyPredecessor,
} from "@getpaseo/server/daemon-control";
import {
  readInstalledArtifactIdentity,
  sweepOlderInstalledBuilds,
  type OlderBuildRetry,
} from "./older-installed-builds.js";
import { verifyOwnedExtractionRetired } from "./installed-extract-retirement.js";
import {
  hasPublishedScratchRetirement,
  verifyPublishedScratchRetirement,
} from "./published-scratch-retirement.js";

const exec = promisify(execFile);
const maxItemsPerPass = 8;
type Input = Parameters<typeof withInstalledVersionRetirementFence>[0];
type Identity = Parameters<Parameters<typeof withInstalledVersionRetirementFence>[1]>[0]["current"];

const reference = (id: Identity) => ({
  token: id.token,
  version: id.nextVersion,
  revision: id.nextRevision,
  sha256: id.candidateDigest,
});

async function archiveInUse(directory: string) {
  if (process.platform !== "darwin") return true;
  try {
    const { stderr, stdout } = await exec(
      "/usr/sbin/lsof",
      [
        "-nP",
        "-a",
        "-u",
        String(process.getuid!()),
        "-t",
        ...(directory.endsWith(".zip") ? ["--", directory] : ["+D", directory]),
      ],
      {
        timeout: 5000,
        maxBuffer: 1024 * 1024,
        env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LC_ALL: "C" },
      },
    );
    return Boolean(stderr) || Boolean(stdout.trim());
  } catch (error) {
    const result = error as { code?: number; stdout?: string; stderr?: string };
    if (result.code === 1 && !result.stdout && !result.stderr) return false;
    throw error;
  }
}

export async function retireOlderInstalledBuildsByVersion(
  input: Input,
  onRetained?: (kind: string, error: unknown) => void,
  runningBundle?: string,
) {
  const total = { archives: 0, candidates: 0, extracts: 0, failed: 0 };
  let after: string | null = null;
  let approvalDigest: string | null = null;
  const busy = new Map<string, OlderBuildRetry>();
  function onBusy(target: OlderBuildRetry) {
    if (busy.size < 24) busy.set(JSON.stringify(target), target);
  }
  async function sweep(retryTargets?: readonly OlderBuildRetry[]) {
    return retryRetirementPage(() => {
      // Reuse only this held page's signed-bundle verification. Every lease
      // assertion still reads the live daemon and validates receipts/fences.
      let signedBundle: Promise<void> | undefined;
      const verifyBundleOnce = () => (signedBundle ??= input.verifyCurrent());
      return withInstalledVersionRetirementFence(
        { ...input, verifyCurrent: verifyBundleOnce },
        async (auth) => {
          if (approvalDigest !== null && approvalDigest !== auth.approvalDigest) return null;
          approvalDigest = auth.approvalDigest;
          const installed = runningBundle
            ? await readInstalledArtifactIdentity(runningBundle)
            : null;
          const operation = {
            kind: "retire" as const,
            currentToken: auth.current.token,
            installedRevision: auth.current.nextRevision,
            approvalDigest: auth.approvalDigest,
          };
          const scope = { deploymentRoot: auth.root, operation };
          return withInstalledVersionArchiveLease(
            {
              ...scope,
              deploymentIdentity: auth.deploymentIdentity,
              assertCurrent: async () => {
                await auth.assertCurrent();
                return true;
              },
            },
            (lease) =>
              sweepOlderInstalledBuilds({
                root: auth.root,
                installedVersion: auth.current.nextVersion,
                installedBuild:
                  installed?.version === auth.current.nextVersion ? installed.build : null,
                currentToken: auth.current.token,
                assertIdle: async () => {
                  // Refresh before any bounded batch is allowed to remove files.
                  signedBundle = undefined;
                  await assertInstalledVersionArchiveLease(lease, scope);
                },
                assertStillIdle: () => assertInstalledVersionArchiveLease(lease, scope),
                inUse: archiveInUse,
                onRetained,
                onBusy,
                retryTargets,
                page: retryTargets ? undefined : { after, limit: 6 },
              }),
          );
        },
        { after: null, limit: 1, strictOlder: true, registeredRestart: true },
      );
    });
  }
  function accumulate(batch: NonNullable<Awaited<ReturnType<typeof sweep>>>) {
    total.archives += batch.archives;
    total.candidates += batch.candidates;
    total.extracts += batch.extracts;
    total.failed += batch.failed;
  }
  for (;;) {
    const batch = await sweep();
    if (!batch) return after ? total : null;
    accumulate(batch);
    if (!batch.next || (after && batch.next <= after)) break;
    after = batch.next;
    // Keep locks out of the yield so this scan doesn't monopolize Apply/readers.
    await pause(250, undefined, { ref: false });
  }
  // Bounded retries yield all three updater locks. Changed approval ends retry;
  // if still busy, leave the artifact for the next normal maintenance pass.
  for (const waitMs of [1000, 4000]) {
    if (!busy.size) break;
    await pause(waitMs, undefined, { ref: false });
    const targets = [...busy.values()];
    busy.clear();
    for (let i = 0; i < targets.length; i += 4) {
      const batch = await sweep(targets.slice(i, i + 4));
      if (!batch) return total;
      accumulate(batch);
    }
  }
  return total;
}

type ExecutorResult = Awaited<ReturnType<typeof retireForwardOnlyVersionArchives>>;
interface Cursor {
  token: string;
  approvalDigest: string;
}
const maxPagesPerSweep = 64; // existing verified lineage proof budget (512)
const retriesPerPage = 3;

/** Legacy is a single canary. Generalized mode yields between pages and never
 * carries live file/lease authority through a delay, only the exact approved
 * pointer digest and verified archived lineage cursor. A later process can
 * safely restart from the top; retired, missing and blocked slots are skipped. */
export async function retireFinalizedInstalledVersionArchives(
  input: Input,
  inspectUse = archiveInUse,
  { legacyPredecessorOnly = false }: { legacyPredecessorOnly?: boolean } = {},
) {
  if (legacyPredecessorOnly) {
    const canary = await retireVersionArchivePage(input, inspectUse, true, null);
    return canary?.results ?? [];
  }
  let after: Cursor | null = null;
  const results: ExecutorResult = [];
  for (let page = 0; page < maxPagesPerSweep; page++) {
    const batch = await retryRetirementPage(() =>
      retireVersionArchivePage(input, inspectUse, false, after),
    );
    if (!batch) return results;
    results.push(...batch.results);
    if (!batch.next) return results;
    after = batch.next;
    await pause(250, undefined, { ref: false });
  }
  return results;
}

async function retryRetirementPage<T>(run: () => Promise<T>) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      if (
        attempt === retriesPerPage ||
        !(
          error instanceof InstalledUpdateFinalizationBusy ||
          error instanceof InstalledVersionArchiveBusy
        )
      )
        throw error;
      await pause(1000 * (attempt + 1), undefined, { ref: false });
    }
  }
}

async function retireVersionArchivePage(
  input: Input,
  inspectUse: typeof archiveInUse,
  legacyPredecessorOnly: boolean,
  after: Cursor | null,
) {
  return withInstalledVersionRetirementFence(
    input,
    async (auth) => {
      const empty = { results: [], next: null };
      if (after && after.approvalDigest !== auth.approvalDigest) return empty;
      const { root, deploymentIdentity } = auth;
      const resolve = (id: Identity) =>
        resolveInstalledVersionArchive({
          updaterRoot: root,
          deploymentIdentity,
          expected: reference(id),
        });
      const current = await resolve(auth.current);
      if (current.storage !== "versioned" || current.artifact.sha512 !== auth.currentZipSha512)
        return empty;
      const selected: Array<{
        historical: Identity;
        archive: Extract<
          Awaited<ReturnType<typeof resolveInstalledVersionArchive>>,
          { storage: "versioned" }
        >;
      }> = [];
      const extractProof = (retired: Identity) => ({
        schemaVersion: 1,
        current: auth.current,
        retired,
      });
      const predecessor = legacyPredecessorOnly ? auth.directPredecessor : null;
      if (predecessor) {
        const operation = {
          kind: "retire" as const,
          currentToken: auth.current.token,
          installedRevision: auth.current.nextRevision,
          approvalDigest: auth.approvalDigest,
        };
        const assertCurrent = async () => {
          await auth.assertCurrent();
          await current.assertReferenceUnchanged();
          return true;
        };
        try {
          if (await verifyOwnedExtractionRetired(root, extractProof(predecessor))) {
            await withInstalledVersionArchiveLease(
              {
                deploymentRoot: root,
                deploymentIdentity,
                operation,
                assertCurrent,
              },
              async (lease) => {
                await retireLegacyDirectPredecessor(
                  {
                    root,
                    deploymentIdentity,
                    successorToken: auth.current.token,
                    predecessor,
                  },
                  async () => {
                    await assertInstalledVersionArchiveLease(lease, {
                      deploymentRoot: root,
                      operation,
                    });
                    await assertCurrent();
                    await auth.assertHistorical(predecessor);
                    if (!(await verifyOwnedExtractionRetired(root, extractProof(predecessor))))
                      throw Error("Legacy predecessor extraction retirement proof changed");
                  },
                  inspectUse,
                );
              },
            );
          }
        } catch (error) {
          console.warn("Direct legacy predecessor retained", error);
        }
      }
      if (legacyPredecessorOnly) return empty;
      for (const historical of auth.historical) {
        try {
          const extracted = await verifyOwnedExtractionRetired(root, extractProof(historical));
          if (!extracted && !(await hasPublishedScratchRetirement(root, historical.token)))
            continue;
          await auth.assertHistorical(historical);
          const former = await resolve(historical);
          if (
            former.storage === "versioned" &&
            (extracted ||
              (await verifyPublishedScratchRetirement(root, deploymentIdentity, former)))
          )
            selected.push({ historical, archive: former });
        } catch {
          // A missing/invalid reference or incomplete extraction cannot authorize
          // this target and must not stop another independently proved candidate.
        }
      }
      const next = auth.nextHistorical
        ? { token: auth.nextHistorical, approvalDigest: auth.approvalDigest }
        : null;
      if (!selected.length) return { results: [], next };
      const results = await retireForwardOnlyVersionArchives(
        { deploymentRoot: root, deploymentIdentity },
        {
          withIdleInstallerLease: async (run) => {
            await auth.assertCurrent();
            return run();
          },
          readVerifiedState: async () => {
            await auth.assertCurrent();
            await current.assertReferenceUnchanged();
            const eligible: typeof selected = [];
            for (const item of selected) {
              try {
                await auth.assertHistorical(item.historical);
                await item.archive.assertReferenceUnchanged();
                if (
                  (await verifyOwnedExtractionRetired(root, extractProof(item.historical))) ||
                  (await verifyPublishedScratchRetirement(root, deploymentIdentity, item.archive))
                )
                  eligible.push(item);
              } catch {
                // Changed controls neither grant removal nor make an unrelated
                // independently verified prefix eligible by approximation.
              }
            }
            return {
              deploymentIdentity,
              approvalDigest: auth.approvalDigest,
              signedInstalled: current.artifact,
              finalizedLineage: [reference(auth.current), ...auth.historical.map(reference)],
              ownedArchives: eligible.map((entry) => entry.archive.artifact),
              completedScratchTokens: eligible.map((entry) => entry.historical.token),
              controls: {
                idle: true,
                provisioning: false,
                finalizing: false,
                recovering: false,
                nativeUpdate: false,
                pendingTokens: [],
                rollbackTokens: [],
                offerToken: auth.current.token,
              },
            };
          },
          archiveInUse: ({ currentSlot }) => inspectUse(currentSlot),
        },
      );
      return { results, next };
    },
    {
      after: after?.token ?? null,
      limit: legacyPredecessorOnly ? 1 : maxItemsPerPass,
      strictOlder: !legacyPredecessorOnly,
    },
  );
}

type Authority = Parameters<Parameters<typeof withInstalledVersionRetirementFence>[1]>[0];
interface LegacyBatchCursor {
  currentToken: string;
  afterToken: string;
}
interface LegacyBatchResult {
  retired: number;
  skipped: number;
  more: boolean;
  cursor: LegacyBatchCursor | null;
}
const noLegacyBatch = (): LegacyBatchResult => ({
  retired: 0,
  skipped: 0,
  more: false,
  cursor: null,
});
async function nativeLegacyUse(directory: string) {
  if (process.platform !== "darwin") return true;
  const { stdout, stderr } = await exec("/bin/ps", ["-axo", "command="], {
    timeout: 4000,
    maxBuffer: 1024 * 1024,
    env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
  });
  return Boolean(stderr) || stdout.includes(directory) || (await archiveInUse(directory));
}

/** Each invocation reacquires official authority; one cursor is bound to one
 * finalized current token. Do not schedule on an ambiguous or busy rejection. */
export async function retireFinalizedBareLegacyBatch(
  input: Input,
  cursor: LegacyBatchCursor | null = null,
  inspectUse = nativeLegacyUse,
): Promise<LegacyBatchResult | null> {
  return withInstalledVersionRetirementFence(input, async (auth) => {
    if (cursor && cursor.currentToken !== auth.current.token)
      throw Error("Historical ZIP cleanup cursor belongs to a different installed build");
    const current = await resolveInstalledVersionArchive({
      updaterRoot: auth.root,
      deploymentIdentity: auth.deploymentIdentity,
      expected: { ...reference(auth.current), sha512: auth.currentZipSha512 },
    });
    if (current.storage !== "versioned") return noLegacyBatch();
    return retireVerifiedBareLegacyBatch(
      auth,
      current.assertReferenceUnchanged,
      cursor,
      inspectUse,
    );
  });
}

async function retireVerifiedBareLegacyBatch(
  auth: Authority,
  archiveUnchanged: () => Promise<void>,
  cursor: LegacyBatchCursor | null,
  inspectUse: (directory: string) => Promise<boolean>,
) {
  const { root, deploymentIdentity } = auth;
  const operation = {
    kind: "retire" as const,
    currentToken: auth.current.token,
    installedRevision: auth.current.nextRevision,
    approvalDigest: auth.approvalDigest,
  };
  const assertCurrent = async () => {
    await auth.assertCurrent();
    await archiveUnchanged();
    return true;
  };
  const entries = auth.olderLegacyHistory;
  const offset = cursor ? entries.findIndex((item) => item.token === cursor.afterToken) + 1 : 0;
  if (cursor && offset === 0)
    throw Error("Historical ZIP cleanup cursor is outside verified history");
  if (offset === entries.length) return noLegacyBatch();
  return withInstalledVersionArchiveLease(
    { deploymentRoot: root, deploymentIdentity, operation, assertCurrent },
    async (lease) => {
      let retired = 0,
        skipped = 0,
        next = offset;
      const deadline = Date.now() + 45_000;
      while (next < entries.length && retired < 6 && next - offset < 12 && Date.now() < deadline) {
        const former = entries[next++]!;
        try {
          const permit = async () => {
            await assertInstalledVersionArchiveLease(lease, { deploymentRoot: root, operation });
            await assertCurrent();
            await auth.assertHistorical(former);
          };
          if (await tryRetireHistoricalLegacyCandidate(auth, former, permit, inspectUse)) retired++;
          else skipped++;
        } catch (error) {
          skipped++;
          console.warn("Historical legacy ZIP retained", error);
        }
      }
      // Do not requeue the same cursor if no independently verified progress
      // through the search was made or lifecycle authority became uncertain.
      await assertCurrent();
      const more = next > offset && next < entries.length;
      return {
        retired,
        skipped,
        more,
        cursor: more
          ? { currentToken: auth.current.token, afterToken: entries[next - 1]!.token }
          : null,
      };
    },
  );
}

async function tryRetireHistoricalLegacyCandidate(
  auth: Authority,
  former: Identity,
  permit: () => Promise<void>,
  inspectUse: (directory: string) => Promise<boolean>,
) {
  const successorToken = auth.archivedSuccessor(former);
  if (successorToken) {
    const scope = {
      root: auth.root,
      deploymentIdentity: auth.deploymentIdentity,
      predecessor: former,
      successorToken,
    };
    if (await hasEnrolledLegacyPredecessor(scope)) {
      const eligibility = { schemaVersion: 1, current: auth.current, retired: former };
      if (!(await verifyOwnedExtractionRetired(auth.root, eligibility))) return false;
      // A witnessed edge never falls through to the unenrolled bare path.
      return retireArchivedLegacyPredecessor(
        scope,
        async () => {
          await permit();
          await auth.assertArchivedEdge(former, successorToken);
          if (!(await verifyOwnedExtractionRetired(auth.root, eligibility)))
            throw Error("Archived legacy predecessor extraction retirement proof changed");
        },
        inspectUse,
      );
    }
  }
  return retireHistoricalLegacyZipOnly(auth.root, reference(former), permit, async (directory) =>
    (await inspectUse(directory)) ? "active" : "idle",
  );
}
