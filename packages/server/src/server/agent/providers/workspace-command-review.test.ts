import {
  workspaceDuration,
  workspaceCommand,
  workspaceLimits,
} from "@getpaseo/protocol/workspace-limits";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { lstat, mkdir, readFile, realpath, rename, symlink, writeFile } from "node:fs/promises";
import { createTempDir, removeTempDir } from "../../../test-utils/temp-dir.js";
import { join } from "node:path";
import { createServer } from "node:net";
import { expect, test } from "vitest";
import {
  macLoginAgentSocket,
  macWorkspaceCommandProfile,
  buildReviewedMacWorkspaceCommand,
  resolveProjectCommandBoundary,
  runReviewedMacWorkspaceCommand,
} from "./workspace-command-review.js";

test.skipIf(process.platform !== "darwin")(
  "project commands write inside but cannot read/write sibling files or escape via symlink",
  async () => {
    const home = await createTempDir("neko-review-fixture-");
    const root = join(home, "project");
    const outside = join(home, "outside");
    try {
      await Promise.all([mkdir(root), mkdir(outside)]);
      await writeFile(join(outside, "check"), "unchanged");
      await symlink(outside, join(root, "linked"));
      expect(
        await resolveProjectCommandBoundary({
          workspaceRoot: root,
          cwd: join(root, "linked"),
          ownerAuthorizedWorkspace: () => true,
        }),
      ).toBeNull();
      expect(
        await resolveProjectCommandBoundary({
          workspaceRoot: root,
          cwd: root,
          ownerAuthorizedWorkspace: () => false,
        }),
      ).toBeNull();
      const boundary = await resolveProjectCommandBoundary({
        workspaceRoot: root,
        cwd: root,
        ownerAuthorizedWorkspace: () => true,
      });
      expect(boundary).not.toBeNull();
      const run = (command: string) => {
        const [program, ...args] = buildReviewedMacWorkspaceCommand({
          workspaceRoot: boundary!.workspaceRoot,
          program: "/bin/sh",
          args: ["-c", command],
        });
        return spawnSync(program, args, { cwd: boundary!.cwd, stdio: "pipe", timeout: 4000 })
          .status;
      };
      expect(run("printf ok > inside")).toBe(0);
      expect(run("/bin/cat ../outside/check")).toBe(1);
      expect(run("printf denied > linked/check")).toBe(1);
      expect(await readFile(join(root, "inside"), "utf8")).toBe("ok");
      expect(await readFile(join(outside, "check"), "utf8")).toBe("unchanged");
    } finally {
      await removeTempDir(home);
    }
  },
);

test.skipIf(process.platform !== "darwin")(
  "non-manager project commands cannot reach a local service",
  async () => {
    const home = await createTempDir("neko-review-network-");
    const project = join(home, "project");
    await mkdir(project);
    const server = createServer((socket) => socket.end());
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      const addr = server.address();
      if (!addr || typeof addr === "string") throw Error("No test service");
      const args = ["-z", "-w", "1", "127.0.0.1", String(addr.port)];
      const outside = spawnSync("/usr/bin/nc", args, { timeout: 3000 });
      expect(outside.status).toBe(0);
      const boundary = (await resolveProjectCommandBoundary({
        workspaceRoot: project,
        cwd: project,
        ownerAuthorizedWorkspace: () => true,
      }))!;
      const [program, ...protectedArgs] = buildReviewedMacWorkspaceCommand({
        workspaceRoot: boundary.workspaceRoot,
        program: "/usr/bin/nc",
        args,
      });
      const guarded = spawnSync(program, protectedArgs, { cwd: boundary.cwd, timeout: 3000 });
      expect(guarded.status).toBe(1);
    } finally {
      server.close();
      await removeTempDir(home);
    }
  },
);

test.skipIf(process.platform !== "darwin")(
  "a selected project replaced since the owner request is not modified",
  async () => {
    const home = await realpath(await createTempDir("neko-project-identity-"));
    const root = join(home, "target");
    try {
      await mkdir(root);
      const { dev, ino } = await lstat(root);
      await rename(root, join(home, "prior"));
      await mkdir(root);
      await expect(
        runReviewedMacWorkspaceCommand({
          canManage: async () => false,
          workspaceRoot: root,
          cwd: root,
          expectedProjectIdentity: { dev, ino },
          ownerAuthorizedWorkspace: () => true,
          command: "printf unexpected > harmless-fixture",
        }),
      ).rejects.toThrow("directory changed");
      await expect(readFile(join(root, "harmless-fixture"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await removeTempDir(home);
    }
  },
);

test.skipIf(process.platform !== "darwin")(
  "reviewed workspace execution runs an ordinary Bash script without a command-name exception",
  async () => {
    const temp = await createTempDir("paseo-reviewed-bash-");
    try {
      const project = join(await realpath(temp), "docs");
      await mkdir(project);
      await writeFile(join(project, "check.sh"), "printf '%s\n' 'docs checked' > check.txt\n");
      const result = await runReviewedMacWorkspaceCommand({
        canManage: async () => false,
        workspaceRoot: project,
        cwd: project,
        command: "/bin/bash ./check.sh",
        ownerAuthorizedWorkspace: () => true,
      });
      expect(result).toMatchObject({ exitCode: 0, boundary: "workspace" });
      expect(await readFile(join(project, "check.txt"), "utf8")).toBe("docs checked\n");
    } finally {
      await removeTempDir(temp);
    }
  },
);

test.skipIf(process.platform !== "darwin")(
  "live management follows role changes for real Git writes without opening hooks or config",
  async () => {
    const root = await realpath(await createTempDir("neko-reviewed-git-"));
    try {
      const init = spawnSync("git", ["init", "-q", root]);
      expect(init.status).toBe(0);
      await writeFile(join(root, "change"), "first");
      let managed = false;
      const run = (command: string) =>
        runReviewedMacWorkspaceCommand({
          workspaceRoot: root,
          cwd: root,
          command,
          ownerAuthorizedWorkspace: () => true,
          canManage: async () => managed,
        });
      expect((await run("git add change")).exitCode).not.toBe(0);
      managed = true;
      const result = await run(
        "git add change && git diff --cached --check && git -c user.name=Test -c user.email=test@example.invalid commit -m first && git show HEAD:change",
      );
      expect(result.exitCode, result.output).toBe(0);
      expect(result.output).toContain("first");
      expect((await run("git config --local core.hooksPath unsafe")).exitCode).not.toBe(0);
      expect((await run("touch .git/hooks/pre-commit")).exitCode).not.toBe(0);
      managed = false;
      await writeFile(join(root, "change"), "second");
      expect((await run("git add change")).exitCode).not.toBe(0);
    } finally {
      await removeTempDir(root);
    }
  },
  30000,
);

test("managers have normal network access without exposing SSH key files", () => {
  const profile = macWorkspaceCommandProfile("/tmp/project", true);
  expect(profile).not.toMatch(/deny network|localhost:/);
  expect(profile).toContain("/.ssh/known_hosts");
  expect(profile).not.toMatch(/allow file-read-data .*\/.ssh"/);
  expect(macWorkspaceCommandProfile("/tmp/project", false)).toContain("(deny network*)");
});

test.skipIf(process.platform !== "darwin")(
  "live management controls SSH agent socket access across role changes",
  async () => {
    const root = await realpath(await createTempDir("neko-managed-socket-"));
    const socketPath = join(root, "agent.sock");
    const server = createServer((socket) => socket.end("connected"));
    const previous = process.env.SSH_AUTH_SOCK;
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(socketPath, resolve);
      });
      expect(await macLoginAgentSocket("", async () => socketPath)).toBe(socketPath);
      expect(await macLoginAgentSocket("/missing", async () => root)).toBeUndefined();
      expect(
        await macLoginAgentSocket("", async () => {
          throw Error("no login");
        }),
      ).toBeUndefined();
      process.env.SSH_AUTH_SOCK = socketPath;
      for (const managed of [false, true, false]) {
        const result = await runReviewedMacWorkspaceCommand({
          workspaceRoot: root,
          cwd: root,
          canManage: async () => managed,
          ownerAuthorizedWorkspace: () => true,
          command: 'test -n "$SSH_AUTH_SOCK" && /usr/bin/nc -w 2 -U "$SSH_AUTH_SOCK"',
        });
        expect(result.output.includes("connected"), JSON.stringify(result)).toBe(managed);
      }
    } finally {
      if (previous === undefined) delete process.env.SSH_AUTH_SOCK;
      else process.env.SSH_AUTH_SOCK = previous;
      server.close();
      await removeTempDir(root);
    }
  },
);

test.skipIf(process.platform !== "darwin")(
  "restores only the enrolled identity in an isolated empty SSH agent",
  async () => {
    const { enrolledIdentity, restoreEmptyAgent } = await import("./mac-login-identity.js");
    const home = await realpath(await createTempDir("nk-ssh-"));
    const dir = join(home, ".ssh");
    const name = "id_test";
    const file = join(dir, name);
    const pin = join(dir, "neko-agent-identity.json");
    const uid = process.getuid!();
    const socket = join(home, "s");
    const env = { PATH: "/usr/bin:/bin", HOME: home, SSH_AUTH_SOCK: socket };
    const exec = (bin: string, args: string[]) =>
      spawnSync("/usr/bin/" + bin, args, { env, encoding: "utf8", timeout: 5000 });
    let pid = 0;
    try {
      await mkdir(dir, { mode: 0o700 });
      expect(exec("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", file]).status).toBe(0);
      const { dev, ino, mtimeMs, size } = await lstat(file);
      await writeFile(pin, JSON.stringify({ name, dev, ino, mtimeMs, size }), { mode: 0o600 });
      expect(await enrolledIdentity(home, uid)).toBe(file);
      const start = exec("ssh-agent", ["-s", "-a", socket]);
      pid = Number(start.stdout.match(/SSH_AGENT_PID=(\d+)/)?.[1]);
      expect(pid, start.stderr).toBeGreaterThan(1);
      expect(exec("ssh-add", ["-l"]).status).toBe(1);
      await restoreEmptyAgent(socket, file);
      expect(exec("ssh-add", ["-l"]).status).toBe(0);
      await restoreEmptyAgent(socket, join(dir, "does-not-exist"));
      await rename(file, file + ".old");
      await writeFile(file, "replacement", { mode: 0o600 });
      expect(await enrolledIdentity(home, uid)).toBeUndefined();
      await writeFile(pin, JSON.stringify({ name: "../other", dev, ino, mtimeMs, size }));
      expect(await enrolledIdentity(home, uid)).toBeUndefined();
    } finally {
      if (pid > 1) process.kill(pid, "SIGTERM");
      await removeTempDir(home);
    }
  },
  20000,
);

test("fresh installs respect the global SSH auto-load setting and avoid guessing keys", async () => {
  const { automaticIdentity } = await import("./mac-login-identity.js");
  const global = "Host *\n AddKeysToAgent yes\n IdentityFile ~/.ssh/id_work";
  expect(automaticIdentity(global)).toBe("id_work");
  for (const value of [
    "",
    global.replace("yes", "no"),
    global.replace("*", "work"),
    global + "\n IdentityFile ~/.ssh/id_other",
    global + "\nMatch exec something",
    global + "\n Include file",
    global.replace("id_work", "../foreign"),
  ])
    expect(automaticIdentity(value)).toBeUndefined();
});

test.skipIf(process.platform !== "darwin")(
  "keeps temporary output outside the worktree and removes it even on failure",
  async () => {
    const dir = await createTempDir("neko-scratch-");
    try {
      const root = await realpath(dir);
      const result = await runReviewedMacWorkspaceCommand({
        workspaceRoot: root,
        cwd: root,
        ownerAuthorizedWorkspace: () => true,
        canManage: async () => false,
        command:
          'mkdir "$TMPDIR/node-compile-cache" && echo "$TMPDIR" && echo kept > result && exit 7',
      });
      expect(result.exitCode).toBe(7);
      const scratch = result.output.trim();
      expect(scratch).toContain("/neko-command-");
      expect(scratch.startsWith(root)).toBe(false);
      await expect(lstat(scratch)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(join(root, "result"), "utf8")).toBe("kept\n");
    } finally {
      await removeTempDir(dir);
    }
  },
);

test.skipIf(process.platform !== "darwin")(
  "only heavy reviewed commands inherit the host job budget",
  async () => {
    const temp = await createTempDir("neko-resource-");
    try {
      const root = await realpath(temp);
      const run = (command: string) =>
        runReviewedMacWorkspaceCommand({
          workspaceRoot: root,
          cwd: root,
          command,
          canManage: async () => false,
          ownerAuthorizedWorkspace: () => true,
        });
      const read = 'printf "%s/%s" "$CARGO_BUILD_JOBS" "$RAYON_NUM_THREADS"';
      expect((await run(read)).output.trim()).toBe("/");
      expect((await run("cargo() { " + read + "; }; cargo build")).output.trim()).toMatch(
        /^([1-6])\/\1$/,
      );
    } finally {
      await removeTempDir(temp);
    }
  },
);

test.skipIf(process.platform !== "darwin")(
  "the terminal route follows the live role for processes, temporary files and files outside the project",
  async () => {
    const root = await createTempDir("neko-shell-");
    const other = await createTempDir("neko-other-");
    const folder = join("/private/tmp", "neko-terminal-" + randomUUID());
    await mkdir(folder, { mode: 0o700 });
    try {
      const log = join(folder, "build log");
      const alias = log.replace("/private/tmp/", "/tmp/");
      const sibling = join(other, "output");
      await writeFile(log, "build ok\n");
      await writeFile(sibling, "ready\n");
      let managed = false;
      const run = (command: string) =>
        runReviewedMacWorkspaceCommand({
          workspaceRoot: root,
          cwd: root,
          execution: "terminal",
          command,
          ownerAuthorizedWorkspace: () => true,
          canManage: async () => managed,
        });
      for (managed of [false, true, false]) {
        const read = await run('tail -n 1 "' + alias + '" && cat "' + sibling + '"');
        expect(read.exitCode === 0).toBe(managed);
        if (managed) {
          expect(read.output).toBe("build ok\nready\n");
          expect((await run("ps -p $$ -o pid=")).output.trim()).toMatch(/^\d+$/);
          expect((await run('echo ok > "' + sibling + '"')).exitCode).toBe(0);
          expect(await readFile(sibling, "utf8")).toBe("ok\n");
        } else expect((await run('echo no > "' + sibling + '"')).exitCode).not.toBe(0);
      }
    } finally {
      await removeTempDir(folder);
    }
  },
);
test.skipIf(process.platform !== "darwin")(
  "revocation stops an active manager terminal command",
  async () => {
    const root = await createTempDir("neko-role-");
    let managed = true;
    const pending = runReviewedMacWorkspaceCommand({
      workspaceRoot: root,
      cwd: root,
      execution: "terminal",
      command: "touch ready && sleep 5 && touch stale",
      ownerAuthorizedWorkspace: () => true,
      canManage: async () => managed,
    });
    for (let n = 0; n < 100 && !(await lstat(join(root, "ready")).catch(() => null)); n++)
      await new Promise((r) => setTimeout(r, 25));
    await lstat(join(root, "ready"));
    managed = false;
    expect((await pending).exitCode).not.toBe(0);
    await expect(lstat(join(root, "stale"))).rejects.toMatchObject({ code: "ENOENT" });
  },
);

test("checks UTF-8 limits and separates heavy work from ordinary commands", () => {
  expect(workspaceCommand.safeParse("x".repeat(128 * 1024)).success).toBe(true);
  for (const s of ["x".repeat(128 * 1024 + 1), "가".repeat(44000), " ", "x\0y", "\ud800"])
    expect(workspaceCommand.safeParse(s).success).toBe(false);
  expect(workspaceDuration(false)).toBe(60000);
  expect(workspaceDuration(true)).toBe(300000);
  expect(workspaceDuration(false, 600000)).toBe(600000);
  expect(() => workspaceDuration(true, workspaceLimits.maximumMs + 1)).toThrow();
});
test.skipIf(process.platform !== "darwin")(
  "reports a timed out process and truncated output",
  async () => {
    const temp = await createTempDir("neko-limit-");
    try {
      const root = await realpath(temp);
      const run = (command: string, timeoutMs: number) =>
        runReviewedMacWorkspaceCommand({
          cwd: root,
          workspaceRoot: root,
          command,
          timeoutMs,
          ownerAuthorizedWorkspace: () => true,
          canManage: async () => false,
        });
      expect(await run("sleep 3", 150)).toMatchObject({ timedOut: true, exitCode: null });
      expect(await run("printf '%040000d' 0", 3000)).toMatchObject({
        truncated: true,
        exitCode: 0,
      });
    } finally {
      await removeTempDir(temp);
    }
  },
);
