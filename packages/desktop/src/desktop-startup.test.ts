import { describe, expect, it, vi } from "vitest";
import { checkDesktopStartup, runDesktopStartup } from "./desktop-startup";

describe("desktop startup", () => {
  it("does not connect to the daemon if update discovery or resume fails", async () => {
    const cause = new Error("Incomplete update handoff");
    const connectServer = vi.fn(async () => {});
    await expect(checkDesktopStartup(async () => { throw cause; }, connectServer)).resolves.toEqual({
      ok: false, issue: "installed-update", cause,
    });
    expect(connectServer).not.toHaveBeenCalled();
  });

  it("routes offline or mismatched daemon startup to recovery without exposing the update driver", async () => {
    const update = { driver: "verified" };
    const connectServer = vi.fn()
      .mockRejectedValueOnce(new Error("Daemon offline"))
      .mockRejectedValueOnce(new Error("Daemon identity mismatch"))
      .mockResolvedValueOnce(undefined);
    for (const message of ["Daemon offline", "Daemon identity mismatch"]) {
      await expect(checkDesktopStartup(async () => update, connectServer)).resolves.toEqual({
        ok: false, issue: "registered-server", cause: new Error(message),
      });
    }
    await expect(checkDesktopStartup(async () => update, connectServer)).resolves.toEqual({
      ok: true, update,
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
});
