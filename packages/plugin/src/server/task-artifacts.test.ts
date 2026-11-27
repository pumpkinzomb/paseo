import {
  mkdtemp,
  realpath,
  rm,
  writeFile,
  readFile,
  symlink,
  link,
  mkdir,
  readdir,
} from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import {
  prepareTaskArtifactDirectory,
  inspectTaskArtifacts,
  removeTaskArtifacts,
} from "./task-artifacts.js";
const durability = vi.hoisted(() => ({ events: [] as string[], failSync: "" }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    mkdir: async (...args: Parameters<typeof actual.mkdir>) => {
      durability.events.push(`mkdir:${String(args[0])}`);
      return actual.mkdir(...args);
    },
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      return new Proxy(handle, {
        get(target, key) {
          if (key === "sync")
            return async () => {
              const name = String(args[0]);
              durability.events.push(`sync:${name}`);
              if (durability.failSync === name)
                throw new Error("Injected parent sync interruption");
              await target.sync();
            };
          const value = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
  };
});
const roots: string[] = [];
async function fixture() {
  const cwd = await realpath(await mkdtemp(path.join(tmpdir(), "paseo-task-output-")));
  roots.push(cwd);
  return { cwd, workspaceId: "first" };
}
afterEach(async () => {
  durability.failSync = "";
  durability.events.length = 0;
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
it("separates workspace ownership even when their cwd is shared and removes only the selected scope", async () => {
  const a = await fixture(),
    b = { ...a, workspaceId: "second" };
  const first = await prepareTaskArtifactDirectory(a),
    second = await prepareTaskArtifactDirectory(b);
  expect(first).not.toBe(second);
  expect(await prepareTaskArtifactDirectory(a)).toBe(first);
  await writeFile(path.join(first, "patch.diff"), "a");
  await writeFile(path.join(second, "report.md"), "b");
  await mkdir(path.join(a.cwd, "artifacts"));
  await writeFile(path.join(a.cwd, "artifacts", "legacy.patch"), "legacy");
  for (const name of ["source.ts", "auth.json", "Paseo.app"])
    await writeFile(path.join(a.cwd, name), "protected");
  await removeTaskArtifacts(a);
  expect(await inspectTaskArtifacts(a)).toBeNull();
  expect(await readFile(path.join(second, "report.md"), "utf8")).toBe("b");
  expect(await readFile(path.join(a.cwd, "artifacts", "legacy.patch"), "utf8")).toBe("legacy");
  for (const name of ["source.ts", "auth.json", "Paseo.app"])
    expect(await readFile(path.join(a.cwd, name), "utf8")).toBe("protected");
});
it("never adopts or removes an unmarked or changed owner directory", async () => {
  const owner = await fixture(),
    d = await prepareTaskArtifactDirectory(owner);
  await writeFile(
    path.join(d, ".paseo-owner.json"),
    JSON.stringify({ version: 1, workspaceId: "another", root: owner.cwd }),
  );
  await expect(removeTaskArtifacts(owner)).rejects.toThrow("ownership");
  await rm(path.join(d, ".paseo-owner.json"));
  await expect(prepareTaskArtifactDirectory(owner)).rejects.toThrow();
  expect(await readdir(d)).toEqual([]);
});
it("refuses a symlinked shared parent without touching its target", async () => {
  const owner = await fixture(),
    target = await fixture();
  await symlink(target.cwd, path.join(owner.cwd, ".paseo-task-artifacts"));
  await expect(prepareTaskArtifactDirectory(owner)).rejects.toThrow("redirect");
  await expect(removeTaskArtifacts(owner)).rejects.toThrow("redirect");
  expect(await readdir(target.cwd)).toEqual([]);
});
it.each(["symlink", "hardlink"])(
  "rejects a %s inside owned output and preserves all files",
  async (kind) => {
    const owner = await fixture(),
      d = await prepareTaskArtifactDirectory(owner),
      source = path.join(owner.cwd, "source.ts");
    await writeFile(source, "keep");
    if (kind === "symlink") await symlink(source, path.join(d, "unsafe"));
    else await link(source, path.join(d, "unsafe"));
    await expect(removeTaskArtifacts(owner)).rejects.toThrow("linked");
    expect(await readFile(source, "utf8")).toBe("keep");
    expect(await readFile(path.join(d, ".paseo-owner.json"), "utf8")).toContain(owner.workspaceId);
  },
);
it("inspection of absent output never creates directories, and missing old workspaces do not block removal", async () => {
  const owner = await fixture();
  expect(await inspectTaskArtifacts(owner)).toBeNull();
  expect(await readdir(owner.cwd)).toEqual([]);
  await removeTaskArtifacts({ ...owner, cwd: path.join(owner.cwd, "missing") });
  expect(await readdir(owner.cwd)).toEqual([]);
});

it.skipIf(process.platform === "win32")(
  "syncs every newly created ancestor and marker before returning owned output",
  async () => {
    const owner = await fixture();
    durability.events.length = 0;
    const directory = await prepareTaskArtifactDirectory(owner);
    const parent = path.dirname(directory);
    expect(durability.events).toEqual([
      `mkdir:${parent}`,
      `sync:${owner.cwd}`,
      `mkdir:${directory}`,
      `sync:${parent}`,
      `sync:${path.join(directory, ".paseo-owner.json")}`,
      `sync:${directory}`,
    ]);
  },
);

it.skipIf(process.platform === "win32")(
  "does not return on a parent-sync interruption and resyncs the existing parent on retry",
  async () => {
    const owner = await fixture();
    durability.failSync = owner.cwd;
    await expect(prepareTaskArtifactDirectory(owner)).rejects.toThrow("Injected parent sync");
    expect(await readdir(path.join(owner.cwd, ".paseo-task-artifacts"))).toEqual([]);
    durability.failSync = "";
    durability.events.length = 0;
    const directory = await prepareTaskArtifactDirectory(owner);
    expect(durability.events.indexOf(`sync:${owner.cwd}`)).toBeLessThan(
      durability.events.indexOf(`mkdir:${directory}`),
    );
    expect(await inspectTaskArtifacts(owner)).toBe(directory);
    // This is an injected fsync-order/failure regression, not an OS power-loss test.
  },
);

it.skipIf(process.platform === "win32")(
  "retry syncs a verified marker left by an interrupted first marker flush",
  async () => {
    const owner = await fixture();
    const parent = path.join(owner.cwd, ".paseo-task-artifacts");
    const { createHash } = await import("node:crypto");
    const directory = path.join(
      parent,
      createHash("sha256").update(owner.workspaceId).digest("hex"),
    );
    const marker = path.join(directory, ".paseo-owner.json");
    durability.failSync = marker;
    await expect(prepareTaskArtifactDirectory(owner)).rejects.toThrow("Injected parent sync");
    durability.failSync = "";
    durability.events.length = 0;
    expect(await prepareTaskArtifactDirectory(owner)).toBe(directory);
    expect(durability.events).toContain(`sync:${marker}`);
    expect(durability.events.at(-1)).toBe(`sync:${directory}`);
  },
);
