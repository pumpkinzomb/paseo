import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { anonymousBuild } from "./docker-build-policy.js";
import { Command } from "commander";

export function publicBuildEnvironment(
  source: NodeJS.ProcessEnv,
  directory: string,
  endpoint: string,
) {
  if (!/^unix:\/\/\/|^npipe:\/\/\/\//.test(endpoint))
    throw Error("Public builds require a local Docker socket");
  const env = { ...source };
  for (const key of Object.keys(env)) {
    if (/^(DOCKER_|BUILDX_|BUILDKIT_|COMPOSE_DOCKER_)/i.test(key)) delete env[key];
  }
  return {
    ...env,
    DOCKER_CONFIG: directory,
    DOCKER_HOST: endpoint,
    BUILDX_CONFIG: join(directory, "buildx"),
    DOCKER_BUILDKIT: "1",
  };
}

async function runDocker(argv: string[], env: NodeJS.ProcessEnv) {
  const child = spawn("docker", argv, {
    env,
    stdio: "inherit",
  });
  const onInterrupt = () => child.kill("SIGINT");
  const onTerminate = () => child.kill("SIGTERM");
  process.on("SIGINT", onInterrupt);
  process.on("SIGTERM", onTerminate);
  try {
    return await new Promise<number>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve(code ?? (signal === "SIGINT" ? 130 : 143)));
    });
  } finally {
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onTerminate);
  }
}

export async function publicBuild(args: string[], compose: boolean, auto = false) {
  const argv = auto ? args : [...(compose ? ["compose"] : []), "build", ...args];
  if (auto && !(await anonymousBuild(argv))) return runDocker(argv, process.env);
  if (
    args.some((arg) => /^--(push|config|context|host|builder|secret|ssh|output)(=|$)|^-o/.test(arg))
  )
    throw Error("Use a regular Docker build for publishing, credentials or custom builders");
  const endpoint =
    process.env.DOCKER_HOST && !process.env.DOCKER_CONTEXT
      ? process.env.DOCKER_HOST
      : (
          await promisify(execFile)(
            "docker",
            ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
            { timeout: 5000 },
          )
        ).stdout.trim();
  if (auto && !endpoint.startsWith("unix:///")) return runDocker(argv, process.env);
  const directory = await mkdtemp(join(tmpdir(), "neko-public-build-"));
  try {
    const env = publicBuildEnvironment(process.env, directory, endpoint);
    // A nonempty map of anonymous entries prevents automatic platform store discovery.
    // No auth value or helper is copied from the user's Docker config.
    const config = {
      auths: { "https://index.docker.io/v1/": {} },
      ...(process.platform === "darwin"
        ? { cliPluginsExtraDirs: ["/Applications/Docker.app/Contents/Resources/cli-plugins"] }
        : {}),
    };
    await writeFile(join(directory, "config.json"), JSON.stringify(config), { mode: 0o600 });
    return await runDocker(argv, env);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
export function createPublicBuildCommand() {
  return new Command("public-build")
    .description("Build a local Docker image with anonymous registry access")
    .option("--auto", "Detect public sources from a full local Docker build command")
    .option("--compose", "Run docker compose build in this project")
    .argument("[args...]", "Docker build arguments after --")
    .addHelpText(
      "after",
      "\nExamples\n  paseo public-build -- -t studio:check .\n  paseo public-build --compose -- web",
    )
    .action(async (args: string[], opts: { compose?: boolean; auto?: boolean }, cmd: Command) => {
      if (cmd.optsWithGlobals().host) throw Error("Run public-build on the local project host");
      process.exitCode = await publicBuild(args, opts.compose === true, opts.auto === true);
    });
}
