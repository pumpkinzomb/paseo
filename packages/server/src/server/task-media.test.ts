import { execFileSync } from "node:child_process";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { shareTaskMedia } from "./task-media.js";

it.runIf(process.platform === "darwin")(
  "shares matching tracked media without sharing edits or copying a dirty source",
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "neko-task-media-")));
    try {
      const source = join(root, "source"),
        task = join(root, "task");
      const dir = "projects/demo/docs/a b";
      await mkdir(join(source, dir), { recursive: true });
      const git = (...args: string[]) =>
        execFileSync("git", ["-C", source, ...args], { stdio: "pipe" });
      git("init", "-q", "-b", "main");
      const bytes = Buffer.alloc(256 * 1024, 42);
      for (const name of ["match.png", "dirty.mp4", "link.png", "notes.txt"])
        await writeFile(join(source, dir, name), bytes);
      git("add", ".");
      git(
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@localhost",
        "commit",
        "-qm",
        "media",
      );
      git("worktree", "add", "--detach", task);
      await writeFile(join(source, dir, "dirty.mp4"), Buffer.alloc(bytes.length, 31));
      await rm(join(source, dir, "link.png"));
      await symlink(join(source, dir, "match.png"), join(source, dir, "link.png"));
      expect(await shareTaskMedia(source, task)).toBe(bytes.length);
      const file = join(task, dir, "match.png");
      expect((await lstat(file)).ino).not.toBe((await lstat(join(source, dir, "match.png"))).ino);
      expect((await readdir(task)).some((p) => p.startsWith(".neko-media-"))).toBe(false);
      expect(execFileSync("git", ["-C", task, "status", "--porcelain"], { encoding: "utf8" })).toBe(
        "",
      );
      await writeFile(file, "changed");
      expect((await readFile(join(source, dir, "match.png"))).equals(bytes)).toBe(true);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  },
);
