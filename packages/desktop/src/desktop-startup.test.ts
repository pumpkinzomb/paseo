import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { describe, expect, it, vi } from "vitest";
import { collectStaticImportGraph } from "../../../scripts/test-support/static-import-graph.mts";
import { checkDesktopStartup, runDesktopStartup } from "./desktop-startup";

const desktopSrcDir = path.dirname(fileURLToPath(import.meta.url));

describe("desktop startup", () => {
  it("does not connect to the daemon if update discovery or resume fails", async () => {
    const cause = new Error("Incomplete update handoff");
    const connectServer = vi.fn(async () => {});
    await expect(
      checkDesktopStartup(async () => {
        throw cause;
      }, connectServer),
    ).resolves.toEqual({
      ok: false,
      issue: "installed-update",
      cause,
    });
    expect(connectServer).not.toHaveBeenCalled();
  });

  it("routes offline or mismatched daemon startup to recovery without exposing the update driver", async () => {
    const update = { driver: "verified" };
    const connectServer = vi
      .fn()
      .mockRejectedValueOnce(new Error("Daemon offline"))
      .mockRejectedValueOnce(new Error("Daemon identity mismatch"))
      .mockResolvedValueOnce(undefined);
    for (const message of ["Daemon offline", "Daemon identity mismatch"]) {
      await expect(checkDesktopStartup(async () => update, connectServer)).resolves.toEqual({
        ok: false,
        issue: "registered-server",
        cause: new Error(message),
      });
    }
    await expect(checkDesktopStartup(async () => update, connectServer)).resolves.toEqual({
      ok: true,
      update,
    });
  });

  it("runs CLI passthrough before GUI login-shell env inheritance", async () => {
    const calls: string[] = [];
    await runDesktopStartup({
      hasPendingGuiLaunchRequest: false,
      runCliPassthroughIfRequested: vi.fn(async () => {
        calls.push("cli");
        return true;
      }),
      inheritLoginShellEnv: vi.fn(() => calls.push("env")),
      bootstrapGui: vi.fn(async () => {
        calls.push("gui");
      }),
    });

    expect(calls).toEqual(["cli"]);
  });

  it("keeps login-shell env inheritance on normal GUI startup", async () => {
    const calls: string[] = [];
    await runDesktopStartup({
      hasPendingGuiLaunchRequest: false,
      runCliPassthroughIfRequested: vi.fn(async () => {
        calls.push("cli");
        return false;
      }),
      inheritLoginShellEnv: vi.fn(() => calls.push("env")),
      bootstrapGui: vi.fn(async () => {
        calls.push("gui");
      }),
    });

    expect(calls).toEqual(["cli", "env", "gui"]);
  });

  it("does not route open-project launches through CLI passthrough", async () => {
    const runCliPassthroughIfRequested = vi.fn(async () => true);
    const calls: string[] = [];

    await runDesktopStartup({
      hasPendingGuiLaunchRequest: true,
      runCliPassthroughIfRequested,
      inheritLoginShellEnv: vi.fn(() => calls.push("env")),
      bootstrapGui: vi.fn(async () => {
        calls.push("gui");
      }),
    });

    expect(runCliPassthroughIfRequested).not.toHaveBeenCalled();
    expect(calls).toEqual(["env", "gui"]);
  });

  async function buildMainEntry() {
    const repoRoot = path.resolve(desktopSrcDir, "../../..");
    const result = await build({
      absWorkingDir: repoRoot,
      entryPoints: { main: path.join(desktopSrcDir, "main.ts") },
      outdir: path.join(desktopSrcDir, "../.tmp-startup-boundary"),
      bundle: true,
      splitting: true,
      format: "esm",
      platform: "node",
      target: "node22",
      conditions: ["source"],
      write: false,
      metafile: true,
      external: ["electron", "original-fs", "bufferutil", "utf-8-validate"],
      logLevel: "silent",
    });
    const entryOutputKey = Object.keys(result.metafile.outputs).find((key) =>
      key.replaceAll("\\", "/").endsWith("/main.js"),
    );
    if (!entryOutputKey) throw new Error("main.js output missing");
    return { result, entryOutputKey };
  }

  it("registers the daemon transport when creating a desktop window", async () => {
    const { result } = await buildMainEntry();
    // Catch a missing window registration even when the transport unit tests pass.
    expect(result.outputFiles.find((file) => file.path.endsWith("main.js"))?.text).toContain(
      "registerTransportWindow(mainWindow.webContents)",
    );
  }, 30000);

  it("main entry does not statically pull heavy updater, tunnel, protocol, or zod graphs", async () => {
    const { result, entryOutputKey } = await buildMainEntry();
    const graph = collectStaticImportGraph(result.metafile, entryOutputKey);
    const forbidden = [...graph.inputs, ...graph.externals]
      .map((entry) => entry.replaceAll("\\", "/"))
      .filter((input) =>
        /(?:^zod(?:\/|$)|node_modules\/zod\/|node_modules\/electron-updater\/|persisted-config\.[jt]s$|packages\/server\/(?:dist|src)\/server\/daemon-instance\.[jt]s$|daemon-control\.[jt]s$|@getpaseo\/server\/daemon-control|packages\/client\/|@getpaseo\/client\/|packages\/protocol\/.*\/messages\.[jt]s$|tunnel-transport\.[jt]s$)/.test(
          input,
        ),
      );
    expect(forbidden).toEqual([]);
  }, 30_000);
});
