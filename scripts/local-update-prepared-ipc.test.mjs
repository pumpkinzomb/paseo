import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import { registerLocalUpdateIpc } from "../packages/desktop/src/local-update/ipc.ts";
import {
  createPreparedCandidateManifest,
  verifyPreparedCandidateManifest,
} from "../packages/desktop/src/local-update/prepared-candidate-manifest.ts";

const identity = {
  predecessorRevision: "a".repeat(40),
  candidateRevision: "b".repeat(40),
  bundleSha256: "c".repeat(64),
  zipSha256: "d".repeat(64),
};
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const manifest = createPreparedCandidateManifest(identity, privateKey);
const observed = {
  ...identity,
  signedPreparation: { schemaVersion: 1, predecessorRevision: identity.predecessorRevision },
};
const sender = Symbol("trusted main frame");

function fixture(options = {}) {
  const handlers = new Map();
  let applied = 0;
  const dispose = registerLocalUpdateIpc({
    ipcMain: {
      handle: (channel, handler) => handlers.set(channel, handler),
      removeHandler: (channel) => handlers.delete(channel),
    },
    isTrustedSender: (event) => event === sender,
    driver: {
      readStatus: async () => ({ currentVersion: "1", phase: "idle", ...options.legacy }),
      requestUpdate: async () => {
        applied += 1;
      },
    },
    productionReady: options.productionReady ?? true,
    preparedDiscovery: options.discovery,
  });
  return {
    status: (event = sender) => handlers.get("local-update:status")(event),
    apply: (token) => handlers.get("local-update:request")(sender, token),
    applied: () => applied,
    dispose,
  };
}

test("signed prepared candidate reaches the trusted status channel but cannot Apply", async () => {
  const app = fixture({
    discovery: {
      isOwnerOptedIn: () => true,
      readVerified: async () => verifyPreparedCandidateManifest(manifest, observed, publicKey),
    },
  });
  assert.deepEqual(await app.status(), {
    phase: "idle",
    currentVersion: "1",
    canApply: false,
    prepared: { status: "prepared", candidateRevision: identity.candidateRevision },
  });
  await assert.rejects(app.apply(identity.zipSha256), /Local update request failed/);
  assert.equal(app.applied(), 0);
  await assert.rejects(app.status(Symbol("other frame")), /Untrusted local update sender/);
});

test("discovery stays off by default or until the owner enables it", async () => {
  assert.equal((await fixture().status()).prepared, undefined);
  let reads = 0;
  const never = async () => {
    reads += 1;
    return null;
  };
  const discovery = (enabled) => ({ isOwnerOptedIn: () => enabled, readVerified: never });
  assert.equal((await fixture({ discovery: discovery(false) }).status()).prepared, undefined);
  const unprovisioned = fixture({ discovery: discovery(true), productionReady: false });
  assert.equal((await unprovisioned.status()).prepared, undefined);
  assert.equal(reads, 0);
});

test("legacy offer and failed/recovering updater states take precedence", async () => {
  let reads = 0;
  const discovery = {
    isOwnerOptedIn: () => true,
    readVerified: async () => {
      reads += 1;
      return null;
    },
  };
  for (const legacy of [
    { phase: "applying" },
    { failure: { code: "recovery_required", retryable: false } },
    { candidate: { version: "2", token: "e".repeat(64) } },
  ]) {
    assert.equal((await fixture({ legacy, discovery }).status()).prepared, undefined);
  }
  const app = fixture({
    legacy: { candidate: { version: "2", token: "e".repeat(64) } },
    discovery,
  });
  assert.equal((await app.status()).canApply, true);
  await app.apply("e".repeat(64));
  assert.equal(app.applied(), 1);
  assert.equal(reads, 0);
});

test("bad proofs, discovery errors and revocation during verification are invisible", async () => {
  let enabled = true;
  for (const readVerified of [
    async () =>
      verifyPreparedCandidateManifest(
        manifest,
        { ...observed, zipSha256: "e".repeat(64) },
        publicKey,
      ),
    async () => {
      throw new Error("invalid candidate");
    },
    async () => {
      enabled = false;
      return verifyPreparedCandidateManifest(manifest, observed, publicKey);
    },
  ]) {
    const app = fixture({ discovery: { isOwnerOptedIn: () => enabled, readVerified } });
    assert.equal((await app.status()).prepared, undefined);
    assert.equal(app.applied(), 0);
  }
});

test("an Apply attempt that finishes during verification invalidates the old preview", async () => {
  let entered;
  let release;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  const paused = new Promise((resolve) => {
    release = resolve;
  });
  const app = fixture({
    discovery: {
      isOwnerOptedIn: () => true,
      readVerified: async () => {
        entered();
        await paused;
        return verifyPreparedCandidateManifest(manifest, observed, publicKey);
      },
    },
  });
  const old = app.status();
  await started;
  await assert.rejects(app.apply(identity.zipSha256), /Local update request failed/);
  release();
  assert.equal((await old).prepared, undefined);
  assert.equal(app.applied(), 0);
});
