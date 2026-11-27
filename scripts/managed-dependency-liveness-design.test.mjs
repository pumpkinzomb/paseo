import assert from "node:assert/strict";
import { spawnSync, fork } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";

const python = "/usr/bin/python3";
const attempt = `
import errno, fcntl, sys
try:
 fcntl.flock(3, fcntl.LOCK_EX | fcntl.LOCK_NB)
except OSError as e:
 if e.errno not in (errno.EACCES, errno.EAGAIN): raise
 sys.exit(75)
`;
const hold = `
import os, sys, time
fd = os.fstat(3)
with open(sys.argv[1], 'x') as f: f.write(str(fd.st_dev)+':'+str(fd.st_ino))
for _ in range(500):
 if os.path.exists(sys.argv[2]): break
 time.sleep(.02)
else: sys.exit(76)
`;

async function waitFor(predicate, description) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(25);
  }
  assert.fail(description);
}
async function exists(file) {
  try {
    await fs.lstat(file);
    return true;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return false;
  }
}

test(
  "Darwin owned descriptor denies another owner across actual wrapper death until inherited native writer closes",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "paseo-lock-design-"));

    // Physical inode is reserved for this fixture and stays named across the whole test.
    const fence = path.join(dir, "owner-fence");
    const started = path.join(dir, "native.started");
    const release = path.join(dir, "native.release");
    const wrapper = path.join(dir, "disposable-wrapper.cjs");
    const source = path.join(dir, "fixture-copy-source");
    const target = path.join(dir, "fixture-copy-target");
    const cloneModule = new URL("./dev-update-dependencies.mjs", import.meta.url).href;
    await fs.writeFile(source, "only a disposable native CoW payload");
    await fs.writeFile(fence, "synthetic future owner record", { mode: 0o600 });
    const info = await fs.stat(fence);
    await fs.writeFile(
      wrapper,
      `
const fs = require("node:fs");
const cp = require("node:child_process");
const own = fs.openSync(process.argv[2], fs.constants.O_RDWR | fs.constants.O_NOFOLLOW);
const py = ${JSON.stringify(python)};
const lock = cp.spawnSync(py, ["-I", "-c", ${JSON.stringify(attempt)}], {
  stdio: ["ignore", "ignore", "inherit", own],
});
if (lock.status !== 0) throw new Error("Cannot acquire fixture lock");
process.send({type: "wrapper-owns"});
process.once("message", async () => {
 const {runNativeClone}=await import(${JSON.stringify(cloneModule)});
 await runNativeClone({files:[[process.argv[5],process.argv[6]]],destination:process.argv[7],reserve:0},{
  writerFenceFd:own,
  spawnProcess:(command,args,options)=>cp.spawn(command, [args[0],args[1],
     ${JSON.stringify(hold)} + args[2],process.argv[3],process.argv[4]], options),
 });
});
setInterval(() => {}, 1000);
`,
      { mode: 0o600 },
    );
    const child = fork(wrapper, [fence, started, release, source, target, dir], {
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    const done = once(child, "exit");
    const contend = async () => {
      const fd = await fs.open(fence, "r+");
      try {
        const probe = spawnSync(python, ["-I", "-c", attempt], {
          stdio: ["ignore", "ignore", "inherit", fd.fd],
        });
        if (probe.error) throw probe.error;
        return probe.status;
      } finally {
        await fd.close();
      }
    };
    t.after(async () => {
      await fs.writeFile(release, "done");
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await done;
      await waitFor(async () => (await contend()) === 0, "disposable fence did not close");
      await fs.rm(dir, { recursive: true, force: true });
    });
    const [notice] = await once(child, "message", { signal: AbortSignal.timeout(12_000) });
    assert.deepEqual(notice, { type: "wrapper-owns" });
    assert.equal(await contend(), 75, "kernel hold outlives the lock-acquiring helper");
    child.send({ type: "start-disposable-native" });
    await waitFor(() => exists(started), "real inherited native writer did not start");
    assert.equal(await fs.readFile(started, "utf8"), `${info.dev}:${info.ino}`);
    assert.equal(child.kill("SIGKILL"), true);
    assert.deepEqual(await done, [null, "SIGKILL"]);
    assert.equal(await contend(), 75, "native writer still owns the fence after wrapper death");
    await fs.writeFile(release, "done");
    await waitFor(
      async () => (await contend()) === 0,
      "native writer's final close did not release the lock",
    );
    assert.equal(await fs.readFile(target, "utf8"), "only a disposable native CoW payload");
    assert.equal((await fs.stat(fence)).ino, info.ino);
    assert.equal(await fs.readFile(fence, "utf8"), "synthetic future owner record");
  },
);
