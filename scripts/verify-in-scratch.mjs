import { execFileSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { withBuildScratch } from "./build-scratch.mjs";

export async function verifyInScratch(repo, command, args, options) {
  if (!command) throw new Error("Expected a disposable verification command");
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
  const commit = execFileSync("git", ["rev-parse", "--verify", "HEAD^{commit}"], {
    cwd: repo,
    env,
    encoding: "utf8",
  }).trim();
  return withBuildScratch(
    "validation",
    async (dir) => {
      const cwd = path.join(dir, "source");
      Object.assign(env, { TMPDIR: dir, TMP: dir, TEMP: dir });
      execFileSync("git", ["init", "-q", cwd], { cwd: dir, env });
      execFileSync("git", ["fetch", "--quiet", "--depth=1", "--no-tags", repo, commit], {
        cwd,
        env,
      });
      execFileSync("git", ["checkout", "--quiet", "--detach", commit], { cwd, env });
      console.error("Disposable verification checkout (removed on exit):", commit, cwd);
      execFileSync(command, args, { cwd, env, stdio: "inherit" });
    },
    options,
  );
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await verifyInScratch(process.cwd(), process.argv[2], process.argv.slice(3));
}
