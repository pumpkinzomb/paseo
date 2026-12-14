import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

// Exported source trees have no checkout to install hooks into. Keep all
// other pnpm lifecycle scripts running, including native dependency setup.
if (process.env.LEFTHOOK !== "0" && existsSync(new URL("../.git", import.meta.url))) {
  const result = spawnSync("lefthook", ["install", "--force"], {
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
