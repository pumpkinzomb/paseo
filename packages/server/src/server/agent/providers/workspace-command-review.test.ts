import { spawnSync } from "node:child_process";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { expect, test } from "vitest";
import {
  buildReviewedMacWorkspaceCommand,
  resolveProjectCommandBoundary,
  runReviewedMacWorkspaceCommand,
} from "./workspace-command-review.js";

test.skipIf(process.platform !== "darwin")(
  "project commands write inside but cannot read/write sibling files or escape via symlink",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "neko-review-fixture-"));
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
      await rm(home, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "darwin")(
  "project commands cannot reach a service without separate network permission",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "neko-review-network-"));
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
      await rm(home, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "darwin")(
  "a selected project replaced since the owner request is not modified",
  async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "neko-project-identity-")));
    const root = join(home, "target");
    try {
      await mkdir(root);
      const { dev, ino } = await lstat(root);
      await rename(root, join(home, "prior"));
      await mkdir(root);
      await expect(
        runReviewedMacWorkspaceCommand({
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
      await rm(home, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "darwin")(
  "reviewed workspace execution runs an ordinary Bash script without a command-name exception",
  async () => {
    const temp = await mkdtemp(join(tmpdir(), "paseo-reviewed-bash-"));
    try {
      const project = join(await realpath(temp), "docs");
      await mkdir(project);
      await writeFile(join(project, "check.sh"), "printf '%s\n' 'docs checked' > check.txt\n");
      const result = await runReviewedMacWorkspaceCommand({
        workspaceRoot: project,
        cwd: project,
        command: "/bin/bash ./check.sh",
        ownerAuthorizedWorkspace: () => true,
      });
      expect(result).toMatchObject({ exitCode: 0, boundary: "workspace" });
      expect(await readFile(join(project, "check.txt"), "utf8")).toBe("docs checked\n");
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  },
);
