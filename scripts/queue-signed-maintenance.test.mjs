import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  refreshInstalledRegistration,
  runSubmittedOnce,
  assertPublishedMain,
  finishQueuedMaintenance,
  waitForQueuedResult,
  updateBlocker,
} from "./queue-signed-maintenance.mjs";

const idle = { agents: [{ id: "lead", status: "idle" }], permits: [], terminals: [] };
const ready = { state: "complete", revision: "exact" };

function fixture(snapshots) {
  const calls = [];
  const events = [];
  let i = 0;
  return {
    calls,
    events,
    port: {
      preflight: async () => calls.push("preflight"),
      assertCurrentPlan: async () => calls.push("assert"),
      inventory: async () => snapshots[i++],
      report: (event) => events.push(event),
      waitForChange: async () => true,
      requestNormalQuit: async () => calls.push("quit"),
      daemonRunning: async () => true,
      stopNormally: async () => calls.push("stop"),
      applyExactlyOnce: async () => {
        calls.push("apply");
        return ready;
      },
      open: async () => calls.push("open"),
      verify: async (result, ids) => {
        assert.equal(result, ready);
        assert.deepEqual(ids, ["lead"]);
        calls.push("verify");
      },
    },
  };
}

test("does not shut down its requesting agent; quits then applies exactly once after it returns", async () => {
  const f = fixture([{ ...idle, agents: [{ id: "lead", status: "running" }] }, idle, idle]);
  assert.equal(await finishQueuedMaintenance(f.port), ready);
  assert.deepEqual(f.events, [{ state: "waiting", kind: "active sessions", count: 1 }]);
  assert.deepEqual(f.calls, [
    "preflight",
    "assert",
    "assert",
    "quit",
    "stop",
    "apply",
    "open",
    "verify",
  ]);
});

test("retained terminal blocks before GUI quit without trying to close it", async () => {
  const f = fixture([{ ...idle, terminals: [{ id: "terminal" }] }]);
  f.port.waitForChange = async () => false;
  await assert.rejects(
    () => finishQueuedMaintenance(f.port),
    /Deferred before shutdown: terminals/,
  );
  assert.deepEqual(f.calls, ["preflight", "assert"]);
});

test("new work after GUI quit leaves the existing daemon running and reopens the old app", async () => {
  const f = fixture([idle, { ...idle, permits: [{}] }]);
  await assert.rejects(() => finishQueuedMaintenance(f.port), /Work changed before shutdown/);
  assert.deepEqual(f.calls, ["preflight", "assert", "quit", "open"]);
});

test("unavailable inventory and pending review fail closed", () => {
  assert.throws(
    () => updateBlocker({ ...idle, terminals: null }),
    /Unconfirmed terminal inventory/,
  );
  assert.deepEqual(updateBlocker({ ...idle, permits: [{}] }), {
    kind: "pending approval",
    count: 1,
  });
});

test("an ambiguous native result is not retried, reopened, or reported as completion", async () => {
  const f = fixture([idle, idle]);
  f.port.applyExactlyOnce = async () => {
    f.calls.push("apply");
    throw Error("Inspect journal");
  };
  await assert.rejects(() => finishQueuedMaintenance(f.port), /Inspect journal/);
  assert.deepEqual(f.calls, ["preflight", "assert", "quit", "stop", "apply"]);
});

test("require the verified candidate on canonical local and remote main before queueing", async () => {
  const sha = "a".repeat(40);
  const other = "b".repeat(40);
  const check = (local, remote, url = "https://github.com/pumpkinzomb/paseo.git") =>
    assertPublishedMain(sha, "/repo", async (_, args) => {
      if (args[2] === "remote") return { stdout: url };
      if (args[2] === "rev-parse") return { stdout: local };
      return { stdout: remote + "\trefs/heads/main\n" };
    });
  await check(sha, sha);
  await assert.rejects(check(sha, other), /Publish/);
  await assert.rejects(check(other, sha), /Publish/);
  await assert.rejects(check(sha, sha, "/tmp/lab"), /canonical/);
});

test("a failed or concurrent launchd restart cannot recheck bundles or repeat Apply", async (t) => {
  const job = await fs.mkdtemp(path.join(os.tmpdir(), "maintenance-once-"));
  t.after(() => fs.rm(job, { recursive: true, force: true }));
  let calls = 0;
  const execute = async () => {
    calls++;
    throw Error("interrupted after shutdown");
  };
  const attempts = await Promise.allSettled([
    runSubmittedOnce(job, execute),
    runSubmittedOnce(job, execute),
  ]);
  assert.equal(attempts.filter((a) => a.status === "rejected").length, 1);
  await runSubmittedOnce(job, execute);
  assert.equal(calls, 1);
});

test("refreshes the installed app last even when the candidate was already unregistered", async () => {
  const app = "/local/Paseo.app";
  const candidate = "/local/candidates/current/Neko Agent.app";
  for (const fail of ["", "-u", "-f"]) {
    const calls = [];
    const warnings = await refreshInstalledRegistration(app, candidate, async (tool, args) => {
      assert.ok(tool.endsWith("/lsregister"));
      calls.push(args);
      if (args[0] === fail) throw Error("Registration unavailable");
    });
    assert.deepEqual(calls, [
      ["-u", candidate],
      ["-f", app],
    ]);
    assert.deepEqual(
      warnings,
      fail === "" ? [] : [fail === "-u" ? "unregister-candidate" : "register-installed"],
    );
  }
});

test("observe a job without invoking the installed CLI during exchange", async () => {
  const frame = JSON.stringify(ready);
  const snapshots = ["", '{"state":"waiting"}\n', frame, frame + "\n"];
  const result = await waitForQueuedResult(
    async () => snapshots.shift(),
    "exact",
    async () => {},
  );
  assert.deepEqual(result, ready);
  assert.equal(snapshots.length, 0);
  await assert.rejects(
    waitForQueuedResult(async () => frame + "\n", "other"),
    /revision/,
  );
  await assert.rejects(
    waitForQueuedResult(async () => '{"state":"failed"}\n', "exact"),
    /failed/,
  );
  await assert.rejects(
    waitForQueuedResult(async () => "", "exact", undefined, 0),
    /unconfirmed/,
  );
});

test("dependency failure leaves both daemon and application running", async () => {
  const f = fixture([idle]);
  f.port.preflight = async () => {
    throw Error("missing dependency");
  };
  await assert.rejects(() => finishQueuedMaintenance(f.port), /missing dependency/);
  assert.deepEqual(f.calls, []);
});

test("book migration preserves the signed directory, repeats safely and refuses collisions", async () => {
  const { bookInstallation } = await import("./queue-signed-maintenance.mjs");
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "neko migration-")));
  try {
    const old = path.join(home, "Documents/Paseo/Paseo.app");
    await fs.mkdir(old, { recursive: true });
    const before = await fs.lstat(old);
    const plan = await bookInstallation(home);
    assert.equal(plan.source, old);
    await fs.mkdir(plan.app);
    await assert.rejects(bookInstallation(home), /exactly one/);
    await assert.rejects(plan.migrateAfterQuit(), /already exists/);
    await fs.rmdir(plan.app);
    await plan.migrateAfterQuit();
    const next = await bookInstallation(home);
    assert.equal(next.source, path.join(home, "Documents/Paseo/Neko Agent.app"));
    await next.migrateAfterQuit();
    assert.equal((await fs.lstat(next.app)).ino, before.ino);
    await fs.symlink(next.app, old);
    await assert.rejects(bookInstallation(home), /Unexpected installation/);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});
