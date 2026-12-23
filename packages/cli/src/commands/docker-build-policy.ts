import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

// Deliberately conservative. Only the official library namespace is public by
// construction. Never infer access to a user/organization image from its tag.
export function officialSources(source: string): boolean {
  const stages = new Set<string>();
  let found = false;
  for (const raw of source.replace(/\\\r?\n/g, " ").split(/\r?\n/)) {
    const line = raw.trim();
    if (/^#\s*(syntax|escape)\s*=/i.test(line) || /\\$|<<|--mount=.*\bfrom=/i.test(line))
      return false;
    if (/^COPY\s+.*--from/i.test(line)) {
      const from = line.match(/^COPY\s+--from=([\w.-]+)\s/i)?.[1];
      if (!from || !stages.has(from.toLowerCase())) return false;
    }
    if (!/^FROM\b/i.test(line)) continue;
    const match = line.match(/^FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+([\w.-]+))?$/i);
    if (!match) return false;
    const image = match[1]!;
    if (
      !stages.has(image.toLowerCase()) &&
      !/^(?:(?:docker\.io\/)?library\/|docker\.io\/)?[a-z0-9][a-z0-9_.-]*(?::[\w.-]+)?(?:@sha256:[\da-f]{64})?$/.test(
        image,
      )
    )
      return false;
    if (match[2]) stages.add(match[2].toLowerCase());
    found = true;
  }
  return found;
}

async function localFile(file: string) {
  const info = await stat(file);
  return info.isFile() && info.size <= 1024 * 1024 && officialSources(await readFile(file, "utf8"));
}

export async function anonymousBuild(argv: string[], env = process.env) {
  if (env.NEKO_DOCKER_AUTH && env.NEKO_DOCKER_AUTH !== "auto") return false;
  if (
    Object.keys(env).some((key) =>
      /^(DOCKER_(CONFIG|AUTH_CONFIG|HOST|CONTEXT|TLS.*|CERT_PATH|BUILDKIT)|BUILDX_.*|BUILDKIT_.*|COMPOSE_DOCKER_.*)$/.test(
        key,
      ),
    )
  )
    return false;
  const request = buildInputs(argv);
  if (!request) return false;
  const { compose, prefix, positional, file } = request;
  try {
    if (!compose) {
      if (positional.length !== 1 || !(await stat(positional[0]!)).isDirectory()) return false;
      return await localFile(file ?? join(positional[0]!, "Dockerfile"));
    }
    if (file || env.COMPOSE_FILE === "-") return false;
    return await publicCompose(prefix, positional, env);
  } catch {
    return false;
  }
}

function buildInputs(argv: string[]) {
  const compose = argv[0] === "compose";
  let i = compose ? 1 : 0;
  if (compose)
    while (
      [
        "-f",
        "--file",
        "-p",
        "--project-name",
        "--profile",
        "--project-directory",
        "--env-file",
      ].includes(argv[i] ?? "")
    ) {
      if (!argv[i + 1] || argv[i + 1]!.startsWith("-")) return false;
      i += 2;
    }
  if (argv[i] !== "build") return false;
  const prefix = argv.slice(0, i);
  const positional: string[] = [];
  let file: string | undefined;
  for (i++; i < argv.length; i++) {
    const arg = argv[i]!;
    if (["--no-cache", "--pull", "--quiet", "-q", "--load"].includes(arg)) continue;
    if (!arg.startsWith("-")) {
      positional.push(arg);
      continue;
    }
    const flag = arg.split("=")[0]!;
    if (
      ![
        "--progress",
        "--build-arg",
        "--platform",
        "--target",
        "--label",
        "-t",
        "--tag",
        "-f",
        "--file",
      ].includes(flag)
    )
      return false;
    const value = arg.includes("=") ? arg.slice(flag.length + 1) : argv[++i];
    if (!value || value.startsWith("-")) return false;
    if (flag === "-f" || flag === "--file") file = value;
  }
  return { prefix, positional, compose, file };
}

async function publicCompose(prefix: string[], positional: string[], env: NodeJS.ProcessEnv) {
  // Let Compose resolve project-relative paths, overrides and selected services.
  // The result may contain expanded env values. Never log it or write it to disk.
  const { stdout } = await promisify(execFile)(
    "docker",
    [...prefix, "config", "--format", "json", ...positional],
    { env, timeout: 5000 },
  );
  const services = JSON.parse(stdout).services;
  const names = positional.length
    ? positional
    : Object.keys(services).filter((name) => services[name]?.build);
  if (!names.length) return false;
  for (const name of names) {
    const build = services[name]?.build;
    if (
      !build ||
      Object.keys(build).some(
        (k) =>
          ![
            "context",
            "dockerfile",
            "args",
            "target",
            "labels",
            "platforms",
            "pull",
            "no_cache",
            "shm_size",
            "network",
          ].includes(k),
      )
    )
      return false;
    if (!(await stat(build.context)).isDirectory()) return false;
    const dockerfile = build.dockerfile || "Dockerfile";
    if (
      !(await localFile(dockerfile.startsWith("/") ? dockerfile : join(build.context, dockerfile)))
    )
      return false;
  }
  return true;
}
