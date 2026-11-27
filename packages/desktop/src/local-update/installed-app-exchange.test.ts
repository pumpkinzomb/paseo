import { afterEach, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInstalledAppExchange } from "./installed-app-exchange.js";

const fixturePaths: string[] = [];
afterEach(async () => {
  await Promise.all(fixturePaths.splice(0).map((p) => rm(p, { recursive: true, force: true })));
});
const digest = "a".repeat(64);
const absent = async (file: string) => {
  await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
};

async function fixture() {
  const home = await realpath(await mkdtemp(path.join(tmpdir(), "paseo-forward-exchange-")));
  fixturePaths.push(home);
  const control = path.join(home, "control");
  const installed = path.join(home, "Paseo.app");
  const staged = path.join(home, ".next.app");
  const backup = path.join(home, ".previous.app");
  const candidate = path.join(home, "signed-source.app");
  const other = path.join(home, "test-only-exchange");
  const app = (dir: string) => path.join(dir, "version");
  await Promise.all([mkdir(control), mkdir(installed), mkdir(staged), mkdir(candidate)]);
  await writeFile(app(installed), "old");
  await writeFile(app(staged), "new");
  await writeFile(app(candidate), "new");
  const commitRecord = path.join(control, "app-exchange-committed.json");
  const fault = vi.fn(async (_point: string) => {});
  const swap = vi.fn(async (_intent: string) => {
    // Model one atomic state transition; this injected port is not used by Mac production.
    await rename(installed, other);
    await rename(staged, installed);
    await rename(other, staged);
  });
  const verifyOriginal = vi.fn(async (p: string) => {
    if ((await readFile(app(p), "utf8")) !== "old") throw Error("old signature changed");
  });
  const verifyCandidate = vi.fn(async (p: string) => {
    if ((await readFile(app(p), "utf8")) !== "new") throw Error("new signature changed");
  });
  const exchange = () =>
    createInstalledAppExchange({ control, installed, staged, backup, candidate }, digest, {
      assertOffline: async () => {},
      record: async (p) => ({ bytes: await readFile(p, "utf8"), dev: 1, ino: 1 }),
      publish: async (p, contents) => {
        await writeFile(p, contents, { flag: "wx" });
      },
      verifyOriginal,
      verifyCandidate,
      swap,
      checkpoint: fault,
    });
  return {
    home,
    staged,
    installed,
    backup,
    candidate,
    commitRecord,
    app,
    swap,
    verifyCandidate,
    fault,
    exchange,
  };
}

it("prepares exact candidate before one commit and never creates a prior app", async () => {
  const f = await fixture();
  await f.exchange().prepare();
  expect(await readFile(f.app(f.installed), "utf8")).toBe("old");
  expect(f.swap).not.toHaveBeenCalled();
  await f.exchange().commit();
  expect(await readFile(f.app(f.installed), "utf8")).toBe("new");
  expect(f.swap).toHaveBeenCalledOnce();
  expect(JSON.parse(await readFile(f.commitRecord, "utf8"))).toMatchObject({ digest });
  await absent(f.app(f.backup));
  await absent(f.app(f.staged));
  await f.exchange().commit();
  expect(f.swap).toHaveBeenCalledOnce();
});

it("invalid staged signature refuses before affecting the old bundle", async () => {
  const f = await fixture();
  f.verifyCandidate.mockRejectedValueOnce(Error("invalid staging signature"));
  await expect(f.exchange().prepare()).rejects.toThrow("invalid staging signature");
  expect(await readFile(f.app(f.installed), "utf8")).toBe("old");
  expect(f.swap).not.toHaveBeenCalled();
  await absent(f.commitRecord);
});

it.each(["app-exchanged", "app-exchange-committed", "app-old-retired"])(
  "reopens forward after interruption at %s, and never exchanges back",
  async (step) => {
    const f = await fixture();
    await f.exchange().prepare();
    f.fault.mockImplementationOnce(async (point) => {
      if (point === step) throw Error("interrupted");
    });
    if (step !== "app-exchanged") {
      f.fault.mockImplementation(async (point) => {
        if (point === step) throw Error("interrupted");
      });
    }
    await expect(f.exchange().commit()).rejects.toThrow("interrupted");
    expect(await readFile(f.app(f.installed), "utf8")).toBe("new");
    f.fault.mockResolvedValue(undefined);
    await f.exchange().commit();
    expect(f.swap).toHaveBeenCalledOnce();
    await absent(f.app(f.staged));
    await absent(f.app(f.backup));
  },
);

it("post-swap verification failure retains the located new candidate and cannot authorize downgrade", async () => {
  const f = await fixture();
  await f.exchange().prepare();
  f.verifyCandidate
    .mockImplementationOnce(async () => {})
    .mockRejectedValueOnce(Error("cannot verify placed candidate"));
  await expect(f.exchange().commit()).rejects.toThrow("cannot verify placed candidate");
  expect(await readFile(f.app(f.installed), "utf8")).toBe("new");
  expect(f.swap).toHaveBeenCalledOnce();
  await absent(f.commitRecord);
  await f.exchange().commit();
  expect(f.swap).toHaveBeenCalledOnce();
});

it("does not remove a foreign replacement at the displaced path", async () => {
  const f = await fixture();
  await f.exchange().prepare();
  f.fault.mockImplementation(async (point) => {
    if (point === "app-exchange-committed") throw Error("interrupted");
  });
  await expect(f.exchange().commit()).rejects.toThrow("interrupted");
  // Keep the displaced inode used so the next folder cannot reuse its identity.
  await rename(f.staged, path.join(f.home, "fixture-keep-old"));
  await mkdir(f.staged);
  await writeFile(f.app(f.staged), "unrelated");
  f.fault.mockResolvedValue(undefined);
  await expect(f.exchange().commit()).rejects.toThrow("placement is uncertain");
  expect(await readFile(f.app(f.staged), "utf8")).toBe("unrelated");
  expect(await readFile(f.app(f.installed), "utf8")).toBe("new");
  expect(f.swap).toHaveBeenCalledOnce();
});

it("a changed staged bundle after preparation is refused before swapping", async () => {
  const f = await fixture();
  await f.exchange().prepare();
  await writeFile(f.app(f.staged), "foreign bytes at same inode");
  await expect(f.exchange().commit()).rejects.toThrow("new signature changed");
  expect(await readFile(f.app(f.installed), "utf8")).toBe("old");
  expect(f.swap).not.toHaveBeenCalled();
});

it("a missing independent signed source after the swap retains the fenced old inode without reversing", async () => {
  const f = await fixture();
  await f.exchange().prepare();
  f.fault.mockImplementation(async (point) => {
    if (point === "app-exchanged") await rename(f.candidate, path.join(f.home, "repair-fixture"));
  });
  await expect(f.exchange().commit()).rejects.toThrow("Independent forward repair source");
  expect(await readFile(f.app(f.installed), "utf8")).toBe("new");
  expect(await readFile(f.app(f.staged), "utf8")).toBe("old");
  await absent(f.commitRecord);
  f.fault.mockResolvedValue(undefined);
  await rename(path.join(f.home, "repair-fixture"), f.candidate);
  await f.exchange().commit();
  await absent(f.app(f.staged));
  expect(f.swap).toHaveBeenCalledOnce();
});
