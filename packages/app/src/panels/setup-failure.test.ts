import { describe, expect, it } from "vitest";
import type { WorkspaceSetupSnapshot } from "@/stores/workspace-setup-store";
import { describeSetupFailure } from "./setup-failure";

function snapshot(
  status: WorkspaceSetupSnapshot["status"],
  error: string | null,
  commands: WorkspaceSetupSnapshot["detail"]["commands"] = [],
) {
  return {
    status,
    error,
    detail: {
      type: "worktree_setup" as const,
      worktreePath: "/task",
      branchName: "task",
      log: "",
      commands,
    },
  };
}

function failed(index: number, command: string) {
  return {
    index,
    command,
    cwd: "/task",
    status: "failed" as const,
    log: "",
    exitCode: 1,
    durationMs: 42,
  };
}

describe("setup failure summary", () => {
  it("keeps the exact dependency diagnostic and does not invent a command", () => {
    const error = "Task dependency preparation: donor not found.\nRetry with a verified donor.";
    expect(describeSetupFailure(snapshot("failed", error))).toEqual({
      stage: "dependencies",
      error,
    });
  });

  it("keeps the first failed command visible even if another command appears later", () => {
    const error = "Compiler process exited with code 1";
    expect(
      describeSetupFailure(
        snapshot("failed", error, [failed(8, "second-command"), failed(2, "first-command")]),
      ),
    ).toEqual({ stage: "command", command: "first-command", index: 2, error });
  });

  it("does not guess a cause on an older host without an explicit stage", () => {
    const error = "Workspace checkout is unavailable";
    expect(describeSetupFailure(snapshot("failed", error))).toEqual({
      stage: "beforeCommands",
      error,
    });
    expect(describeSetupFailure(snapshot("failed", null))).toEqual({
      stage: "beforeCommands",
      error: null,
    });
  });

  it("retains a blocked diagnostic and clears failures for running or completed setup", () => {
    expect(describeSetupFailure(snapshot("blocked", "Setup interrupted"))).toEqual({
      stage: "setup",
      error: "Setup interrupted",
    });
    expect(describeSetupFailure(snapshot("running", null))).toBeNull();
    expect(describeSetupFailure(snapshot("completed", null))).toBeNull();
  });
});
