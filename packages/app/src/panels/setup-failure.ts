import type { WorkspaceSetupSnapshot } from "@/stores/workspace-setup-store";

type FailureSnapshot = Pick<WorkspaceSetupSnapshot, "status" | "error" | "detail">;

type SetupFailure =
  | { stage: "command"; command: string; index: number; error: string | null }
  | { stage: "dependencies" | "beforeCommands" | "setup"; error: string | null };

export function describeSetupFailure(snapshot: FailureSnapshot | null): SetupFailure | null {
  if (snapshot?.status !== "failed" && snapshot?.status !== "blocked") return null;
  const error = snapshot.error?.trim() ? snapshot.error : null;
  const commands = snapshot.detail.commands;
  const failed = commands
    .filter((command) => command.status === "failed")
    .reduce<(typeof commands)[number] | undefined>(
      (first, command) => (!first || command.index < first.index ? command : first),
      undefined,
    );
  if (failed) return { stage: "command", command: failed.command, index: failed.index, error };
  if (error?.startsWith("Task dependency preparation")) return { stage: "dependencies", error };
  if (commands.length === 0 && snapshot.status === "failed")
    return { stage: "beforeCommands", error };
  return { stage: "setup", error };
}
