import stripAnsi from "strip-ansi";
import { GitCommandError } from "./run-git-command.js";

const MAX_OUTPUT_CHARS = 32_768;

/** What a Git command printed, ready to show someone. Undefined when it printed nothing. */
export function formatGitOutput(printed: { stdout: string; stderr: string }): string | undefined {
  const text = stripAnsi([printed.stdout, printed.stderr].map((part) => part.trimEnd()).join("\n"))
    .replaceAll("\r\n", "\n")
    .replace(/(https?:\/\/)[^\s/]+@/gi, "$1[redacted]@")
    .replace(/(authorization:\s*(?:bearer|basic)\s+)\S+/gi, "$1[redacted]")
    .trim();
  if (text.length <= MAX_OUTPUT_CHARS) {
    return text || undefined;
  }
  // Git prints the cause last.
  return `…\n${text.slice(-MAX_OUTPUT_CHARS)}`;
}

/** The output of the Git command behind `error`, which may be wrapped in a friendlier error. */
export function gitOutputFromError(error: unknown): string | undefined {
  const seen = new Set<Error>();
  for (
    let current = error;
    current instanceof Error && !seen.has(current);
    current = current.cause
  ) {
    seen.add(current);
    if (current instanceof GitCommandError) {
      return formatGitOutput(current);
    }
  }
  return undefined;
}

export function joinGitOutput(outputs: readonly (string | undefined)[]): string | undefined {
  return formatGitOutput({
    stdout: outputs.filter((output) => output !== undefined).join("\n"),
    stderr: "",
  });
}
