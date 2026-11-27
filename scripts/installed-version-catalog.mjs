// Pure planner. Catalog records are not publication, Apply, or deletion authority.
import path from "node:path";

const version = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const build = /^\d{8}\.\d{1,5}\.\d{1,5}$/;
const token = /^[0-9a-f]{32}$/;
const revision = /^[0-9a-f]{40}$/;
const sha256 = /^[0-9a-f]{64}$/;
const sha512 = /^[0-9a-f]{128}$/;
const maxZipBytes = 512 * 1024 * 1024;
const validString = (pattern, text) =>
  typeof text === "string" && text.trim() === text && pattern.test(text);

export function installedVersionEntry(input) {
  if (
    !input ||
    !validString(version, input.version) ||
    input.version.length > 80 ||
    input.version
      .slice(input.version.indexOf("-") + 1)
      ?.split(".")
      .some((part) => /^0\d+$/.test(part)) ||
    !validString(build, input.build) ||
    !validString(token, input.token) ||
    !validString(revision, input.revision) ||
    !validString(sha256, input.sha256) ||
    !validString(sha512, input.sha512) ||
    !Number.isSafeInteger(input.bytes) ||
    input.bytes < 1 ||
    input.bytes > maxZipBytes
  ) {
    throw Error("Invalid exact installed version artifact");
  }
  return {
    version: input.version,
    build: input.build,
    token: input.token,
    revision: input.revision,
    sha256: input.sha256,
    sha512: input.sha512,
    bytes: input.bytes,
  };
}

export function installedVersionArchivePath(input) {
  const entry = installedVersionEntry(input);
  return path.posix.join(
    "versions",
    entry.version,
    `${entry.build}--${entry.token}`,
    "candidate.zip",
  );
}

function matchesHandoff(entry, handoff) {
  return (
    handoff &&
    entry.token === handoff.token &&
    entry.version === handoff.version &&
    entry.revision === handoff.revision &&
    entry.sha256 === handoff.sha256
  );
}

/**
 * Only a read-only planning result. The caller must supply independently verified
 * immutable owner/lease and finalized-lineage evidence, and revalidate everything
 * before any deletion. The archive vault itself is never a retirement target.
 */
export function planInstalledProducerDuplicates({
  finalized,
  ownedProducer,
  verifiedArchives,
  currentToken,
  pendingTokens,
  rollbackTokens,
  idle,
}) {
  if (
    idle !== true ||
    !validString(token, currentToken) ||
    !Array.isArray(pendingTokens) ||
    !Array.isArray(rollbackTokens)
  )
    return [];
  const protectedSet = new Set([currentToken, ...pendingTokens, ...rollbackTokens]);
  for (const id of protectedSet) {
    if (!validString(token, id)) throw Error("Invalid installed protection identity");
  }
  const keyed = (values, key) => {
    const result = new Map();
    for (const value of values) {
      const id = key(value);
      if (result.has(id)) throw Error("Duplicate installed artifact authority");
      result.set(id, value);
    }
    return result;
  };
  const handoffs = keyed(finalized, (item) => item.token);
  if (!handoffs.has(currentToken)) return [];
  const owners = keyed(ownedProducer.map(installedVersionEntry), (item) => item.token);
  const vault = keyed(verifiedArchives.map(installedVersionEntry), (item) => item.token);
  const plans = [];
  for (const entry of owners.values()) {
    if (protectedSet.has(entry.token)) continue;
    const handoff = handoffs.get(entry.token);
    const archive = vault.get(entry.token);
    if (
      !handoff ||
      !archive ||
      !matchesHandoff(entry, handoff) ||
      JSON.stringify(entry) !== JSON.stringify(archive)
    )
      continue;
    plans.push({
      artifact: entry,
      archiveRelativePath: installedVersionArchivePath(entry),
      producerRelativeSlot: path.posix.join("producer-scratch-v1", entry.token),
    });
  }
  return plans;
}

export { planForwardOnlyArchiveRetirement } from "../packages/server/src/server/installed-version-retirement-plan.ts";
