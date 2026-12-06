import path from "node:path";
import type { InstalledVersionArtifact } from "./installed-version-archive-reader.js";
interface Handoff {
  token: string;
  version: string;
  revision: string;
  sha256: string;
}
export interface VersionRetirementState {
  deploymentIdentity: { dev: string; ino: string };
  approvalDigest: string;
  signedInstalled: InstalledVersionArtifact;
  finalizedLineage: readonly Handoff[];
  ownedArchives: readonly InstalledVersionArtifact[];
  completedScratchTokens: readonly string[];
  controls: {
    idle: boolean;
    provisioning: boolean;
    finalizing: boolean;
    recovering: boolean;
    nativeUpdate: boolean;
    pendingTokens: readonly string[];
    rollbackTokens: readonly string[];
    offerToken: string | null;
  };
}
const version = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const build = /^\d{8}\.\d{1,5}\.\d{1,5}$/;
const token = /^[0-9a-f]{32}$/;
const revision = /^[0-9a-f]{40}$/;
const sha256 = /^[0-9a-f]{64}$/;
const sha512 = /^[0-9a-f]{128}$/;
const maxZipBytes = 512 * 1024 * 1024;
const validString = (pattern: RegExp, text: unknown): text is string =>
  typeof text === "string" && text.trim() === text && pattern.test(text);

function installedVersionEntry(input: InstalledVersionArtifact) {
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

function installedVersionArchivePath(input: InstalledVersionArtifact) {
  const entry = installedVersionEntry(input);
  return path.posix.join(
    "versions",
    entry.version,
    `${entry.build}--${entry.token}`,
    "candidate.zip",
  );
}

function matchesHandoff(entry: InstalledVersionArtifact, handoff?: Handoff) {
  return (
    handoff &&
    entry.token === handoff.token &&
    entry.version === handoff.version &&
    entry.revision === handoff.revision &&
    entry.sha256 === handoff.sha256
  );
}

function laterSemver(a: string, b: string) {
  const split = (input: string): [string[], string[]] => {
    const dash = input.indexOf("-");
    return dash < 0
      ? [input.split("."), []]
      : [input.slice(0, dash).split("."), input.slice(dash + 1).split(".")];
  };
  const [aCore, aPre] = split(a),
    [bCore, bPre] = split(b);
  for (let i = 0; i < 3; i++) {
    const [left, right] = [BigInt(aCore[i]), BigInt(bCore[i])];
    if (left !== right) return left > right;
  }
  if (!aPre.length || !bPre.length) return !aPre.length && !!bPre.length;
  for (let i = 0; i < Math.min(aPre.length, bPre.length); i++) {
    const [left, right] = [aPre[i], bPre[i]];
    if (left === right) continue;
    const [numLeft, numRight] = [left, right].map((part) => /^\d+$/.test(part));
    if (numLeft && numRight) return BigInt(left) > BigInt(right);
    if (numLeft !== numRight) return numRight;
    return left > right;
  }
  return aPre.length > bPre.length;
}

function installerBusy(controls: VersionRetirementState["controls"]) {
  return (
    controls?.idle !== true ||
    controls?.provisioning !== false ||
    controls?.finalizing !== false ||
    controls?.recovering !== false ||
    controls?.nativeUpdate !== false ||
    !Array.isArray(controls.pendingTokens) ||
    !Array.isArray(controls.rollbackTokens) ||
    controls.pendingTokens.length > 0 ||
    controls.rollbackTokens.length > 0
  );
}

function verifiedHistory(finalizedLineage: readonly Handoff[]) {
  const history = new Map<string, Handoff>();
  for (const handoff of finalizedLineage) {
    if (
      !handoff ||
      !validString(token, handoff.token) ||
      !validString(version, handoff.version) ||
      !validString(revision, handoff.revision) ||
      !validString(sha256, handoff.sha256) ||
      history.has(handoff.token)
    )
      throw Error("Invalid or repeated forward-only lineage identity");
    history.set(handoff.token, handoff);
  }
  return history;
}

function eligibleArtifact(
  artifact: InstalledVersionArtifact,
  current: InstalledVersionArtifact,
  applied: Handoff,
  safeScratch: ReadonlySet<string>,
) {
  return (
    matchesHandoff(artifact, applied) &&
    safeScratch.has(artifact.token) &&
    artifact.token !== current.token &&
    artifact.revision !== current.revision &&
    artifact.sha256 !== current.sha256 &&
    !laterSemver(artifact.version, current.version)
  );
}

/**
 * Forward-only storage prerequisite. No filesystem actions. All inputs must
 * come from freshly verified control/ownership readers, not directory names.
 * Completed handoff metadata (including its inode bindings) is never a target.
 */
export function planForwardOnlyArchiveRetirement({
  signedInstalled,
  finalizedLineage,
  ownedArchives,
  completedScratchTokens,
  controls,
}: VersionRetirementState) {
  if (
    installerBusy(controls) ||
    !signedInstalled ||
    !Array.isArray(finalizedLineage) ||
    !Array.isArray(ownedArchives) ||
    !Array.isArray(completedScratchTokens)
  )
    return [];
  const current = installedVersionEntry(signedInstalled);
  if (
    (controls.offerToken !== null && controls.offerToken !== current.token) ||
    !finalizedLineage.length ||
    !matchesHandoff(current, finalizedLineage[0])
  )
    return [];
  const history = verifiedHistory(finalizedLineage);
  const safeScratch = new Set(completedScratchTokens);
  for (const id of safeScratch) {
    if (!validString(token, id)) throw Error("Invalid completed scratch identity");
  }
  const seen = new Set();
  const plans = [];
  for (const owned of ownedArchives) {
    const artifact = installedVersionEntry(owned);
    if (seen.has(artifact.token)) throw Error("Ambiguous owned archive token");
    seen.add(artifact.token);
    const applied = history.get(artifact.token);
    if (!applied || !eligibleArtifact(artifact, current, applied, safeScratch)) continue;
    plans.push({
      artifact,
      archiveRelativePath: installedVersionArchivePath(artifact),
    });
  }
  return plans;
}
