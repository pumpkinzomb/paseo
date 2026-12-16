import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { withPinnedReleasePnpm } from "./release-pnpm.mjs";
import { configuredTaskPnpm, selectPinnedPnpm } from "./task-pnpm.mjs";

test("release child scripts use the pinned pnpm even if an older global binary is first in PATH", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-pnpm-quote'-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const older = path.join(root, "pnpm");
  const corepack = path.join(root, "corepack");
  await fs.writeFile(older, "#!/bin/sh\nprintf '9.10.0\\n'\n", { mode: 0o700 });
  await fs.writeFile(
    corepack,
    '#!/bin/sh\ntest "$1" = pnpm@10.34.9 || exit 17\nshift\ncase "$1" in --version) printf "10.34.9\\n";; *) printf "%s\\n" "$*";; esac\n',
    { mode: 0o700 },
  );
  const env = { ...process.env, PATH: root + path.delimiter + "/usr/bin:/bin" };
  const exec = (command, args, childEnv) =>
    execFileSync(command, args, { encoding: "utf8", env: childEnv, cwd: root }).trim();
  assert.equal(exec("/bin/sh", ["-c", "pnpm --version"], env), "9.10.0");
  const checked = selectPinnedPnpm("10.34.9", (command, args) => {
    if (path.isAbsolute(command)) return undefined;
    return exec(command, args, env);
  });
  assert.deepEqual(checked, { command: "corepack", prefix: ["pnpm@10.34.9"] });
  let shim;
  await withPinnedReleasePnpm(
    { root, tempDirectory: root, env },
    async (childEnv) => {
      shim = childEnv.PATH.split(path.delimiter)[0];
      assert.equal(exec("/bin/sh", ["-c", "sh -c 'pnpm --version'"], childEnv), "10.34.9");
      assert.equal(exec("/bin/sh", ["-c", "pnpm exec builder"], childEnv), "exec builder");
    },
    async () => ({ ...checked, env }),
  );
  await assert.rejects(fs.stat(shim), { code: "ENOENT" });
  assert.equal(exec("/bin/sh", ["-c", "pnpm --version"], env), "9.10.0");
});

test("release does not start a child if no exact pinned manager can be resolved", async () => {
  let ran = false;
  await assert.rejects(
    withPinnedReleasePnpm(
      { root: "/unused", tempDirectory: "/unused", env: {} },
      async () => {
        ran = true;
      },
      async () => {
        throw new Error("Exact pin unavailable");
      },
    ),
    /Exact pin unavailable/,
  );
  assert.equal(ran, false);
});

test(
  "task runner pins nested pnpm calls and cleans up after a failed script",
  { skip: process.platform === "win32" },
  async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "neko-task-pin-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await fs.writeFile(path.join(root, "pnpm"), "#!/bin/sh\\necho 9.10.0\\n", { mode: 0o700 });
    await fs.writeFile(
      path.join(root, "corepack"),
      `#!/bin/sh
test "$1" = pnpm@10.34.9 || exit 11
case "$2" in
--version) echo 10.34.9 ;;
run) command -v pnpm > resolved; pnpm --version > version; exit 17 ;;
esac
`,
      { mode: 0o700 },
    );
    const env = { ...process.env, PATH: root + path.delimiter + "/usr/bin:/bin" };
    const run = await configuredTaskPnpm(root, root, env, async () => ({
      command: "corepack",
      prefix: ["pnpm@10.34.9"],
      env,
    }));
    await assert.rejects(run(["run", "nested"]), /exit 17/);
    assert.equal((await fs.readFile(path.join(root, "version"), "utf8")).trim(), "10.34.9");
    const shim = (await fs.readFile(path.join(root, "resolved"), "utf8")).trim();
    await assert.rejects(fs.stat(shim), { code: "ENOENT" });
  },
);
