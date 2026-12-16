import os from "node:os";
import { withPinnedPnpmPath } from "./pinned-pnpm-path.mjs";
import { readFile } from "node:fs/promises";
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
const execute = promisify(execFile);
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export function selectPinnedPnpm(version, probe) {
  if (!/^\d+\.\d+\.\d+$/u.test(version)) throw new Error("Invalid pinned pnpm version");
  const candidates = [
    { command: "pnpm", prefix: [] },
    { command: "/opt/homebrew/bin/corepack", prefix: [`pnpm@${version}`] },
    { command: "corepack", prefix: [`pnpm@${version}`] },
  ];
  for (const candidate of candidates)
    if (probe(candidate.command, [...candidate.prefix, "--version"]) === version) return candidate;
  throw new Error(
    `This checkout requires pnpm ${version}. Set up that exact version or its Corepack cache.`,
  );
}

export async function resolveTaskPnpmConfig(root, env = process.env) {
  const manifest = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
  const match = /^pnpm@(\d+\.\d+\.\d+)$/u.exec(manifest.packageManager ?? "");
  if (!match) throw new Error("The task checkout must pin a pnpm version.");
  const trustedEnv = { ...env, COREPACK_ENABLE_DOWNLOAD_PROMPT: "0" };
  // A probe is not permission to download a package-manager shim. Use only
  // a matching local binary or the exact version already in Corepack's cache.
  const { command, prefix } = selectPinnedPnpm(match[1], (bin, args) => {
    const result = spawnSync(bin, args, {
      cwd: root,
      env: {
        ...trustedEnv,
        COREPACK_ENABLE_NETWORK: "0",
        npm_config_manage_package_manager_versions: "false",
      },
      encoding: "utf8",
      timeout: 10_000,
    });
    return result.status === 0 ? result.stdout.trim() : undefined;
  });
  return {
    command,
    prefix,
    env: {
      ...trustedEnv,
      COREPACK_ENABLE_NETWORK: "0",
      npm_config_manage_package_manager_versions: "false",
    },
  };
}

export async function configuredTaskPnpm(
  root,
  cwd = root,
  env = process.env,
  resolve = resolveTaskPnpmConfig,
) {
  const pinned = await resolve(root, env);
  const { command, prefix } = pinned;
  return async (args, options) => {
    const invoke = (executionEnv) => {
      if (options)
        return execute(command, [...prefix, ...args], {
          cwd,
          env: executionEnv,
          timeout: 180_000,
          signal: options.signal,
          maxBuffer: 4 * 1024 * 1024,
        });
      const result = spawnSync(command, [...prefix, ...args], {
        cwd,
        env: executionEnv,
        stdio: "inherit",
      });
      if (result.error || result.status !== 0)
        throw new Error(
          `Task pnpm ${args[0] ?? "command"} failed (exit ${result.status ?? "unavailable"}).`,
        );
    };
    if (!prefix.length || process.platform === "win32") return invoke(pinned.env);
    return withPinnedPnpmPath(pinned, os.tmpdir(), invoke);
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const run = await configuredTaskPnpm(root, process.cwd());
  await run(process.argv.slice(2));
}
