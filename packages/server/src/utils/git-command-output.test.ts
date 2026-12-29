import { expect, test } from "vitest";
import { formatGitOutput, gitOutputFromError } from "./git-command-output.js";
test("redacts URL credentials and authorization before display and copying", () => {
  expect(
    formatGitOutput({
      stdout: "https://user:password@host/repo",
      stderr: "Authorization: Bearer example",
    }),
  ).toBe("https://[redacted]@host/repo\nAuthorization: Bearer [redacted]");
});
test("stops at cyclic error causes", () => {
  const error = new Error("wrapped");
  error.cause = error;
  expect(gitOutputFromError(error)).toBeUndefined();
});
