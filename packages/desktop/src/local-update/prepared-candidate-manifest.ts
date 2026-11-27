import { sign, verify, type KeyObject } from "node:crypto";
import type { LocalUpdatePreparation } from "./local-update-preparation.js";

const domain = Buffer.from("paseo:local-prepared-display:v1\0", "utf8");
const revision = /^[0-9a-f]{40}$/;
const digest = /^[0-9a-f]{64}$/;
const signature = /^[0-9a-f]{128}$/;
const maximumManifestBytes = 2048;

export interface PreparedCandidateEvidence {
  predecessorRevision: string;
  candidateRevision: string;
  bundleSha256: string;
  zipSha256: string;
}

export interface ObservedPreparedCandidate extends PreparedCandidateEvidence {
  /** From the independently verified signed candidate ASAR, not the manifest. */
  signedPreparation: LocalUpdatePreparation | null;
}

/** Advisory only; no token, path, approval, or Apply capability. */
export interface PreparedCandidateDisplay {
  status: "prepared";
  candidateRevision: string;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function exactString(value: unknown, pattern: RegExp, width: number): value is string {
  return typeof value === "string" && value.length === width && pattern.test(value);
}

function parseEvidence(value: unknown): PreparedCandidateEvidence | null {
  const input = record(value);
  if (!input || Object.keys(input).length !== 4) return null;
  const { predecessorRevision, candidateRevision, bundleSha256, zipSha256 } = input;
  if (
    !exactString(predecessorRevision, revision, 40) ||
    !exactString(candidateRevision, revision, 40) ||
    predecessorRevision === candidateRevision ||
    !exactString(bundleSha256, digest, 64) ||
    !exactString(zipSha256, digest, 64)
  )
    return null;
  return { predecessorRevision, candidateRevision, bundleSha256, zipSha256 };
}

function payload(evidence: PreparedCandidateEvidence) {
  return {
    schemaVersion: 1,
    scope: "local-prepared-display",
    bundleId: "sh.paseo.local",
    evidence,
  } as const;
}

function signatureInput(evidence: PreparedCandidateEvidence): Buffer {
  return Buffer.concat([domain, Buffer.from(JSON.stringify(payload(evidence)), "utf8")]);
}

function manifestBytes(evidence: PreparedCandidateEvidence, signatureHex: string): Buffer {
  return Buffer.from(JSON.stringify({ ...payload(evidence), signature: signatureHex }), "utf8");
}

/** Offline producer contract. The private key must be supplied by its trusted caller. */
export function createPreparedCandidateManifest(
  evidence: PreparedCandidateEvidence,
  privateKey: KeyObject,
): Buffer {
  const parsed = parseEvidence(evidence);
  if (!parsed || privateKey.type !== "private" || privateKey.asymmetricKeyType !== "ed25519")
    throw new Error("Invalid prepared candidate signing input");
  return manifestBytes(parsed, sign(null, signatureInput(parsed), privateKey).toString("hex"));
}

/**
 * The main-process caller must obtain observed from independently verified installed
 * and candidate bytes, and trustedKey from trusted app configuration, never the inbox.
 * This verifier is pure and cannot register, admit, install or apply a candidate.
 */
export function verifyPreparedCandidateManifest(
  bytes: Uint8Array | null,
  observed: ObservedPreparedCandidate,
  trustedKey: KeyObject,
): PreparedCandidateDisplay | null {
  if (
    !bytes ||
    bytes.byteLength === 0 ||
    bytes.byteLength > maximumManifestBytes ||
    trustedKey.type !== "public" ||
    trustedKey.asymmetricKeyType !== "ed25519"
  )
    return null;
  const { signedPreparation, ...observedEvidence } = observed;
  const expected = parseEvidence(observedEvidence);
  if (
    !expected ||
    signedPreparation?.schemaVersion !== 1 ||
    signedPreparation.predecessorRevision !== expected.predecessorRevision
  )
    return null;
  try {
    const raw = Buffer.from(bytes);
    const parsed = record(JSON.parse(raw.toString("utf8")) as unknown);
    const evidence = parseEvidence(parsed?.evidence);
    if (
      !parsed ||
      !evidence ||
      !exactString(parsed.signature, signature, 128) ||
      !raw.equals(manifestBytes(evidence, parsed.signature)) ||
      JSON.stringify(evidence) !== JSON.stringify(expected) ||
      !verify(null, signatureInput(evidence), trustedKey, Buffer.from(parsed.signature, "hex"))
    )
      return null;
    return { status: "prepared", candidateRevision: evidence.candidateRevision };
  } catch {
    return null;
  }
}
