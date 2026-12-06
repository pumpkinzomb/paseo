import type { spawn } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { armMacFinalQuitWatchdog } from "./macos-final-quit";

const executable = "/Applications/Paseo.app/Contents/MacOS/Paseo";
function harness() {
  const child = { once: vi.fn(), unref: vi.fn() };
  const start = vi.fn().mockReturnValue(child);
  const onError = vi.fn();
  return {
    child,
    start,
    onError,
    options: {
      executable,
      pid: 1234,
      graceMs: 500,
      start: start as unknown as typeof spawn,
      onError,
    },
  };
}

describe("macOS final quit watchdog", () => {
  it("detaches from native cleanup and identifies only the exact direct parent and bundle", () => {
    const f = harness();
    armMacFinalQuitWatchdog({ ...f.options, platform: "darwin" });
    expect(f.start).toHaveBeenCalledWith(
      "/bin/sh",
      [
        "-c",
        expect.stringContaining('[ "$parent" = "$owner" ]'),
        "paseo-final-quit",
        "1234",
        executable,
        "3",
      ],
      { detached: true, shell: false, stdio: "ignore" },
    );
    expect(f.child.once).toHaveBeenCalledWith("error", f.onError);
    expect(f.child.unref).toHaveBeenCalledOnce();
  });

  it("does not launch a helper outside the macOS main app bundle or for an invalid parent", () => {
    const f = harness();
    armMacFinalQuitWatchdog({ ...f.options, platform: "linux" });
    armMacFinalQuitWatchdog({ ...f.options, platform: "darwin", executable: "/opt/node" });
    armMacFinalQuitWatchdog({ ...f.options, platform: "darwin", pid: 1 });
    expect(f.start).not.toHaveBeenCalled();
  });

  it("reports a launch failure without preventing exit", () => {
    const f = harness();
    const error = new Error("fixture launch failure");
    f.start.mockImplementationOnce(() => {
      throw error;
    });
    expect(() => armMacFinalQuitWatchdog({ ...f.options, platform: "darwin" })).not.toThrow();
    expect(f.onError).toHaveBeenCalledWith(error);
  });
});
