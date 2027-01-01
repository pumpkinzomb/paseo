import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  createManagedSigningAttempt,
  localBuilderLaunch,
  inspectOrPruneSigning,
  runManagedSigning,
  reclaimManagedPreSignAttempt,
  retireTerminalManagedAttempt,
} from "./local-signing-attempts.mjs";

const failedAt = Date.UTC(2026, 10, 20, 1, 2, 3);
const oldEnough = failedAt + 24 * 3600 * 1000;
async function fixture(t) {
  const temp = await fs.mkdtemp(
    path.join(await fs.realpath(os.tmpdir()), "paseo-signing-attempts-"),
  );
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const root = path.join(temp, "lab");
  const live = path.join(temp, "protected");
  await fs.mkdir(root, { mode: 0o700 });
  await fs.writeFile(
    path.join(root, "package.json"),
    JSON.stringify({ packageManager: "npm@10.9.2" }),
  );
  await fs.mkdir(live);
  await fs.writeFile(path.join(live, "retained"), "not ours");
  await fs.writeFile(
    path.join(root, ".lab-config.json"),
    JSON.stringify({
      role: "development-lab",
      root,
      protectedRoots: [live],
      daemonPort: 6795,
      metroPort: 8105,
    }),
  );
  return { root, live, state: path.join(root, ".lab", "developer-id-attempts") };
}
async function record(
  fx,
  {
    status = 1,
    signal = null,
    interrupted = false,
    unsigned = true,
    autoReclaim = false,
    decorate = async () => {},
  } = {},
) {
  const result = await runManagedSigning(fx.root, "20261120.3.0", {
    now: () => failedAt,
    unsigned: typeof unsigned === "function" ? unsigned : async () => unsigned,
    autoReclaim,
    active: async () => false,
    run: async ({ output, log, env }) => {
      for (const name of ["TMPDIR", "TMP", "TEMP"])
        assert.equal(env[name], path.join(path.dirname(output), "signing-tmp"));
      const app = path.join(output, "mac-arm64", "Neko Agent.app");
      const executable = path.join(app, "Contents/MacOS/Neko Agent");
      await fs.mkdir(path.dirname(executable), { recursive: true });
      await fs.writeFile(executable, "fixture, not executable");
      await log.write("diagnostic sample");
      await decorate(app);
      return { status, signal, interrupted };
    },
  });
  const dir = path.join(fx.state, result.id);
  return { ...result, dir, app: path.join(dir, "output/mac-arm64/Neko Agent.app") };
}
function assess(fx, id, options, { time = oldEnough, busy = false } = {}) {
  return inspectOrPruneSigning(fx.root, id, options, {
    now: () => time,
    active: async () => busy,
  });
}

test("preview is inert; exact expired owned unsigned bundle prunes alone and keeps diagnostics", async (t) => {
  const fx = await fixture(t);
  const attempt = await record(fx, {
    decorate: (app) => fs.symlink("MacOS", path.join(app, "Contents/link")),
  });
  assert.equal(attempt.state, "unsigned-failure-recorded");
  const before = await fs.readdir(attempt.dir);
  assert.deepEqual(await assess(fx, attempt.id, {}, { time: oldEnough - 1 }), {
    id: attempt.id,
    state: "retained",
    reason: "retention-window",
  });
  const preview = await assess(fx, attempt.id);
  assert.equal(preview.state, "eligible");
  assert.equal(preview.files, 2);
  assert.deepEqual(await fs.readdir(attempt.dir), before);
  await assert.rejects(assess(fx, attempt.id, { planDigest: "0".repeat(64) }), /digest changed/);
  assert.equal((await assess(fx, attempt.id, { planDigest: preview.digest })).state, "pruned");
  await assert.rejects(fs.access(attempt.app), { code: "ENOENT" });
  assert.equal(
    await fs.readFile(path.join(attempt.dir, "builder.log"), "utf8"),
    "diagnostic sample",
  );
  assert.equal((await assess(fx, attempt.id)).reason, "no-bundle");
  assert.equal(await fs.readFile(path.join(fx.live, "retained"), "utf8"), "not ours");
});

test("successful, signed-or-uncertain, signaled, and interrupted attempts are never eligible", async (t) => {
  const fx = await fixture(t);
  for (const option of [
    { status: 0 },
    { unsigned: false },
    { status: null, signal: "SIGTERM" },
    { interrupted: true },
  ]) {
    const attempt = await record(fx, option);
    assert.equal((await assess(fx, attempt.id)).reason, "no-owned-unsigned-failure");
    await fs.access(attempt.app);
  }
});
test("active and newly modified attempts are blocked after prior dry-run", async (t) => {
  const fx = await fixture(t);
  const attempt = await record(fx);
  const { digest } = await assess(fx, attempt.id);
  assert.equal(
    (await assess(fx, attempt.id, { planDigest: digest }, { busy: true })).reason,
    "attempt-in-use",
  );
  await fs.writeFile(path.join(attempt.app, "Contents/MacOS/Neko Agent"), "different write");
  await assert.rejects(assess(fx, attempt.id, { planDigest: digest }), /changed since/);
  await fs.access(attempt.app);
});
test("legacy paths, physical aliases, external links, linked files and interrupted prune fail closed", async (t) => {
  const fx = await fixture(t);
  const attempt = await record(fx);
  await assert.rejects(assess(fx, "../developer-id"), /exact managed attempt ID/);
  await fs.mkdir(path.join(attempt.dir, "reclaimed-bundle.pending"));
  await assert.rejects(assess(fx, attempt.id), /interrupted prune/);
  await fs.symlink(fx.live, path.join(fx.state, "attempt-aliasA"));
  await assert.rejects(assess(fx, "attempt-aliasA"), /physical attempt/);
  await assert.rejects(
    record(fx, {
      decorate: (app) => fs.symlink(fx.live, path.join(app, "external")),
    }),
    /link escapes/,
  );
  await assert.rejects(
    record(fx, {
      decorate: (app) => fs.link(path.join(fx.live, "retained"), path.join(app, "shared")),
    }),
    /shared/,
  );
  assert.equal(await fs.readFile(path.join(fx.live, "retained"), "utf8"), "not ours");
});

test("fresh normally failed unsigned output is automatically reclaimed, even inside retry retention", async (t) => {
  const fx = await fixture(t);
  const fresh = await record(fx, { autoReclaim: true });
  assert.equal(fresh.state, "unsigned-failure-reclaimed");
  assert.equal(fresh.status, 1);
  assert.equal(fresh.reclaim.state, "pruned");
  await assert.rejects(fs.access(fresh.app), { code: "ENOENT" });
  assert.equal(await fs.readFile(path.join(fresh.dir, "builder.log"), "utf8"), "diagnostic sample");

  const signedFailure = await record(fx, { autoReclaim: true, unsigned: false });
  assert.equal(signedFailure.state, "failure-retained");
  await fs.access(signedFailure.app);
});

test("unknown process inventory fails closed and no active detached payload is deleted", async (t) => {
  const fx = await fixture(t);
  const attempt = await record(fx);
  const { digest } = await assess(fx, attempt.id);
  await assert.rejects(
    inspectOrPruneSigning(
      fx.root,
      attempt.id,
      { planDigest: digest },
      {
        now: () => oldEnough,
        active: async () => {
          throw new Error("inventory inaccessible");
        },
      },
    ),
    /inventory inaccessible/,
  );
  await fs.access(attempt.app);
  let scans = 0;
  await assert.rejects(
    inspectOrPruneSigning(
      fx.root,
      attempt.id,
      { planDigest: digest },
      {
        now: () => oldEnough,
        active: async () => ++scans === 2,
      },
    ),
    /attempt became active/,
  );
  const tombstone = path.join(attempt.dir, "reclaimed-bundle.pending");
  assert.equal(
    await fs.readFile(path.join(tombstone, "Contents/MacOS/Neko Agent"), "utf8"),
    "fixture, not executable",
  );
  assert.equal(
    await fs.readFile(path.join(attempt.dir, "builder.log"), "utf8"),
    "diagnostic sample",
  );
  await assert.rejects(assess(fx, attempt.id), /interrupted prune/);
});

test("managed build does not create a store through an alias, even within the same lab", async (t) => {
  const fx = await fixture(t);
  const other = path.join(fx.root, "another-task");
  await fs.mkdir(other, { mode: 0o700 });
  await fs.symlink(other, path.join(fx.root, ".lab"));
  await assert.rejects(record(fx), /physical lab state/);
  assert.deepEqual(await fs.readdir(other), []);
});

test("a preallocated producer attempt keeps signing outputs and temp inside the one owned root", async (t) => {
  const f = await fixture(t);
  const ownedAttempt = await createManagedSigningAttempt(f.root, {
    approvalToken: "a".repeat(32),
    request: { nextRevision: "b".repeat(40) },
  });
  const marker = JSON.parse(
    await fs.readFile(path.join(ownedAttempt.attempt, "producer-ownership.json"), "utf8"),
  );
  assert.deepEqual(marker, ownedAttempt);
  await fs.mkdir(path.join(ownedAttempt.attempt, "production"), { mode: 0o700 });
  await fs.writeFile(path.join(ownedAttempt.attempt, "production", "daemon.log"), "fixture");
  let calls = 0;
  const run = async ({ output, env }) => {
    calls++;
    assert.equal(output, path.join(ownedAttempt.attempt, "output"));
    assert.equal(env.TMPDIR, path.join(ownedAttempt.attempt, "signing-tmp"));
    return { status: 0, signal: null, interrupted: false };
  };
  const result = await runManagedSigning(f.root, "20261120.3.0", { ownedAttempt, run });
  assert.equal(result.id, ownedAttempt.id);
  assert.equal(result.state, "build-complete");
  assert.deepEqual(await fs.readdir(f.state), [ownedAttempt.id]);
  await assert.rejects(runManagedSigning(f.root, "20261120.3.0", { ownedAttempt, run }), {
    code: "EEXIST",
  });
  assert.equal(calls, 1);
});

test("a replaced preallocated attempt never inherits ownership", async (t) => {
  const f = await fixture(t);
  const ownedAttempt = await createManagedSigningAttempt(f.root);
  await fs.rename(ownedAttempt.attempt, ownedAttempt.attempt + "-old");
  await fs.mkdir(ownedAttempt.attempt, { mode: 0o700 });
  await fs.writeFile(
    path.join(ownedAttempt.attempt, "producer-ownership.json"),
    JSON.stringify(ownedAttempt),
    { mode: 0o600 },
  );
  await assert.rejects(
    runManagedSigning(f.root, "20261120.3.0", {
      ownedAttempt,
      run: async () => assert.fail("must not start builder"),
    }),
    /attempt identity changed/,
  );
});

test("new descendant mutation after claim prevents removal and leaves diagnostics and tombstone", async (t) => {
  const fx = await fixture(t);
  const draft = await record(fx);
  const { digest } = await assess(fx, draft.id);
  const tombstone = path.join(draft.dir, "reclaimed-bundle.pending");
  let scans = 0;
  await assert.rejects(
    inspectOrPruneSigning(
      fx.root,
      draft.id,
      { planDigest: digest },
      {
        now: () => oldEnough,
        active: async () => {
          if (++scans === 2)
            await fs.writeFile(
              path.join(tombstone, "Contents/MacOS/Neko Agent"),
              "new owned test bytes",
            );
          return false;
        },
      },
    ),
    /Detached failed bundle or receipt changed/,
  );
  assert.equal(
    await fs.readFile(path.join(tombstone, "Contents/MacOS/Neko Agent"), "utf8"),
    "new owned test bytes",
  );
  await fs.access(path.join(draft.dir, "builder.log"));
  await assert.rejects(fs.access(path.join(draft.dir, "failed-signing-reclaim.json")), {
    code: "ENOENT",
  });
});

test("archive and managed proof evidence fence both dry run and a previously permitted commit", async (t) => {
  const fx = await fixture(t);
  for (const file of ["candidate.zip", "managed-release-proof.json"]) {
    const draft = await record(fx);
    const { digest } = await assess(fx, draft.id);
    await fs.writeFile(path.join(draft.dir, file), "not the failure cleanup's to remove");
    await assert.rejects(assess(fx, draft.id), /release evidence/);
    await assert.rejects(assess(fx, draft.id, { planDigest: digest }), /release evidence/);
    await fs.access(draft.app);
    assert.equal(
      await fs.readFile(path.join(draft.dir, file), "utf8"),
      "not the failure cleanup's to remove",
    );
  }
});

test("exact older failure record remains compatible and prune durably records disposal", async (t) => {
  const fx = await fixture(t);
  const draft = await record(fx);
  const proof = path.join(draft.dir, "failed-signing.json");
  const legacy = JSON.parse(await fs.readFile(proof, "utf8"));
  delete legacy.bundle.detachedFingerprint;
  delete legacy.exitStatus;
  await fs.writeFile(proof, JSON.stringify(legacy));
  const { digest } = await assess(fx, draft.id);
  assert.equal((await assess(fx, draft.id, { planDigest: digest })).state, "pruned");
  const result = JSON.parse(
    await fs.readFile(path.join(draft.dir, "failed-signing-reclaim.json"), "utf8"),
  );
  assert.equal(result.planDigest, digest);
  assert.equal(result.terminal, "unsigned-signing-failure");
  assert.equal(result.state, "pruned");
  await fs.access(proof);
  await fs.access(path.join(draft.dir, "builder.log"));
});

test("prune does not accept replaced producer ownership", async (t) => {
  const fx = await fixture(t);
  const draft = await record(fx);
  const { digest } = await assess(fx, draft.id);
  const marker = path.join(draft.dir, "producer-ownership.json");
  const owner = JSON.parse(await fs.readFile(marker, "utf8"));
  owner.attemptIdentity.ino = "0";
  await fs.writeFile(marker, JSON.stringify(owner));
  await assert.rejects(assess(fx, draft.id, { planDigest: digest }), /attempt identity changed/);
  await fs.access(draft.app);
});

test("previous review digest does not authorize modified producer binding", async (t) => {
  const fx = await fixture(t);
  const draft = await record(fx);
  const { digest } = await assess(fx, draft.id);
  const marker = path.join(draft.dir, "producer-ownership.json");
  const owner = JSON.parse(await fs.readFile(marker, "utf8"));
  owner.binding = { approvalToken: "a".repeat(32) };
  await fs.writeFile(marker, JSON.stringify(owner));
  await assert.rejects(assess(fx, draft.id, { planDigest: digest }), /digest changed/);
  await fs.access(draft.app);
});

test("terminal receipt is never created if the executable changes during unsigned proof", async (t) => {
  const fx = await fixture(t);
  const draft = await record(fx, {
    autoReclaim: true,
    unsigned: async (executable) => {
      await fs.writeFile(executable, "replacement while signature was being checked");
      return true;
    },
  });
  assert.equal(draft.state, "failure-retained");
  assert.equal((await assess(fx, draft.id)).reason, "no-owned-unsigned-failure");
  await fs.access(draft.app);
});

test("reclaims only stopped private pre-sign scratch and safely resumes the exact quarantine", async (t) => {
  const f = await fixture(t),
    owned = await createManagedSigningAttempt(f.root);
  const temp = path.join(owned.attempt, "tmp");
  await fs.mkdir(temp);
  await fs.writeFile(path.join(temp, "generated-only"), "fixture");
  const sibling = await createManagedSigningAttempt(f.root);
  const assertHeld = async () => {};
  const ports = { active: async () => false, rootInUse: async () => false };
  await assert.rejects(
    reclaimManagedPreSignAttempt(f.root, owned, assertHeld, { ...ports, active: async () => true }),
    /still in use/,
  );
  await fs.access(temp);
  await reclaimManagedPreSignAttempt(f.root, owned, assertHeld, ports);
  await assert.rejects(fs.access(temp), { code: "ENOENT" });
  const detached = path.join(f.state, `reclaimed-pre-sign-${owned.id}`);
  await assert.rejects(fs.access(detached), { code: "ENOENT" });
  const receipt = JSON.parse(await fs.readFile(detached + ".json", "utf8"));
  assert.deepEqual(receipt, { schema: 1, purpose: "retired-pre-sign-attempt", owned });
  await reclaimManagedPreSignAttempt(f.root, owned, assertHeld, ports);
  await fs.access(sibling.attempt);
  assert.equal(await fs.readFile(path.join(f.live, "retained"), "utf8"), "not ours");
});

test("pre-sign reclamation refuses when any signer output may exist", async (t) => {
  const f = await fixture(t),
    owned = await createManagedSigningAttempt(f.root);
  const output = path.join(owned.attempt, "output");
  await fs.mkdir(output);
  await assert.rejects(
    reclaimManagedPreSignAttempt(f.root, owned, async () => {}, {
      active: async () => false,
      rootInUse: async () => false,
    }),
    /possible signing or foreign output/,
  );
  await fs.access(output);
});

test("terminal signing failure retires only its claimed partial output", async (t) => {
  const f = await fixture(t);
  const owned = await createManagedSigningAttempt(f.root, { approvalToken: "a".repeat(32) });
  const active = async () => false;
  await runManagedSigning(f.root, "20261128.6.0", {
    ownedAttempt: owned,
    active,
    unsigned: async () => false,
    run: async ({ output }) => {
      await fs.writeFile(path.join(output, "partial"), "partially signed fixture");
      return { status: 1, signal: null, interrupted: false };
    },
  });
  const opts = { userHome: f.live, active };
  const retire = () =>
    retireTerminalManagedAttempt(f.root, owned, "failed-signing", async () => {}, opts);
  assert.equal((await retire()).state, "retired");
  await assert.rejects(fs.stat(owned.attempt), { code: "ENOENT" });
  assert.equal((await retire()).state, "retired");
  assert.equal(await fs.readFile(path.join(f.live, "retained"), "utf8"), "not ours");
});

test("a superseded attempt is retained if approved, running, or not proven terminal", async (t) => {
  const f = await fixture(t);
  const token = "b".repeat(32);
  const request = { nextRevision: "c".repeat(40), buildVersion: "20261128.1.0" };
  const owned = await createManagedSigningAttempt(f.root, { approvalToken: token, request });
  const installed = path.join(f.live, ".paseo-installed");
  await fs.mkdir(installed, { mode: 0o700 });
  const offer = path.join(installed, "approved-update.json");
  await fs.writeFile(offer, JSON.stringify({ capability: { token } }), { mode: 0o600 });
  const retire = (reason, active = async () => false) =>
    retireTerminalManagedAttempt(f.root, owned, reason, async () => {}, {
      userHome: f.live,
      active,
    });
  await assert.rejects(retire("discarded-unoffered"), /current or approved/);
  await fs.unlink(offer);
  await assert.rejects(
    retire("discarded-unoffered", async () => true),
    /in use/,
  );
  await assert.rejects(retire("failed-signing"), { code: "ENOENT" });
  assert((await fs.stat(owned.attempt)).isDirectory());
  await assert.rejects(retire("discarded-unoffered"), { code: "ENOENT" });
  const zip = path.join(owned.attempt, "candidate.zip");
  await fs.writeFile(zip, "fixture", { mode: 0o600 });
  const st = await fs.lstat(zip, { bigint: true });
  await fs.writeFile(
    path.join(owned.attempt, "managed-release-proof.json"),
    JSON.stringify({
      signed: true,
      artifact: { token, nextRevision: request.nextRevision },
      request,
      archive: { sha256: "d".repeat(64) },
      archiveIdentity: { dev: String(st.dev), ino: String(st.ino) },
    }),
    { mode: 0o600 },
  );
  assert.equal((await retire("discarded-unoffered")).state, "retired");
  await assert.rejects(fs.stat(owned.attempt), { code: "ENOENT" });
});

test("only an exact reclaimed verification failure can retire an unoffered attempt", async (t) => {
  const f = await fixture(t);
  const token = "a".repeat(32);
  const owned = await createManagedSigningAttempt(f.root, {
    approvalToken: token,
    request: { nextRevision: "b".repeat(40), buildVersion: "20261203.2.0" },
  });
  const scratch = path.join(owned.attempt, "verified-extract");
  await fs.mkdir(scratch, { mode: 0o700 });
  const st = await fs.lstat(scratch, { bigint: true });
  const intent = {
    schemaVersion: 1,
    outcome: "verification-failed",
    snapshot: { treeDigest: "c".repeat(64) },
    extraction: { dev: String(st.dev), ino: String(st.ino) },
  };
  const result = path.join(owned.attempt, "verification-extract-cleanup-result.json");
  await fs.writeFile(path.join(owned.attempt, "candidate.zip"), "fixture", { mode: 0o600 });
  await fs.writeFile(
    path.join(owned.attempt, "verification-extract-cleanup-intent.json"),
    JSON.stringify(intent),
    { mode: 0o600 },
  );
  const retire = () =>
    retireTerminalManagedAttempt(f.root, owned, "discarded-verification-failed", async () => {}, {
      userHome: f.live,
      active: async () => false,
    });
  await assert.rejects(retire(), { code: "ENOENT" });
  await fs.writeFile(result, JSON.stringify({ ...intent, state: "retained-uncertain" }), {
    mode: 0o600,
  });
  await assert.rejects(retire(), /not proven terminal/);
  await fs.writeFile(result, JSON.stringify({ ...intent, state: "reclaimed" }), { mode: 0o600 });
  const installed = path.join(f.live, ".paseo-installed");
  await fs.mkdir(installed, { mode: 0o700 });
  const approval = path.join(installed, "approved-update.json");
  await fs.writeFile(approval, JSON.stringify({ capability: { token } }), { mode: 0o600 });
  await assert.rejects(retire(), /current or approved/);
  await fs.unlink(approval);
  await assert.rejects(
    retireTerminalManagedAttempt(f.root, owned, "discarded-verification-failed", async () => {}, {
      userHome: f.live,
      active: async () => true,
    }),
    /in use/,
  );
  // An enrolled private updater root must never be swept by failure cleanup.
  const nestedUpdater = path.join(owned.attempt, ".paseo-installed");
  await fs.mkdir(nestedUpdater, { mode: 0o700 });
  const nestedRecord = path.join(nestedUpdater, "session-proof.json");
  await fs.writeFile(nestedRecord, "session fixture");
  await assert.rejects(retire(), /published retirement path/);
  assert.equal(await fs.readFile(nestedRecord, "utf8"), "session fixture");
  await fs.unlink(nestedRecord);
  await fs.rmdir(nestedUpdater);
  assert.equal((await retire()).reason, "discarded-verification-failed");
  await assert.rejects(fs.stat(owned.attempt), { code: "ENOENT" });
  assert.equal((await retire()).state, "retired");
  assert.equal(await fs.readFile(path.join(f.live, "retained"), "utf8"), "not ours");
});

test("pinned pnpm reaches electron-builder through its workspace-aware launcher", () => {
  const manifest = { packageManager: "pnpm@10.34.9" };
  const args = ["--mac", "dir", "--publish", "never"];
  assert.deepEqual(localBuilderLaunch(manifest, "/node", "/builder.js", args, "10.34.9\n"), {
    program: "pnpm",
    args: ["exec", "/node", "/builder.js", ...args],
  });
  assert.throws(
    () => localBuilderLaunch(manifest, "/node", "/builder.js", args, "9.10.0"),
    /Release requires pnpm 10.34.9/,
  );
  assert.deepEqual(localBuilderLaunch({}, "/node", "/builder.js", args), {
    program: "/node",
    args: ["/builder.js", ...args],
  });
});
