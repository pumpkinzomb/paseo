import { anonymousBuild, officialSources } from "./docker-build-policy.js";
import { afterEach, expect, test, vi } from "vitest";
import { chmod, mkdtemp, readFile, writeFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { publicBuildEnvironment, publicBuild } from "./public-build.js";
afterEach(() => vi.unstubAllEnvs());

test("isolates registry and builder settings and refuses remote engines", () => {
  const env = {
    DOCKER_CONFIG: "private",
    DOCKER_AUTH_CONFIG: "not-forwarded",
    BUILDKIT_HOST: "private",
    DOCKER_CONTEXT: "desktop-linux",
    PATH: "cli",
  };
  expect(publicBuildEnvironment(env, "test", "unix:///tmp/docker.sock")).toEqual({
    DOCKER_CONFIG: "test",
    DOCKER_HOST: "unix:///tmp/docker.sock",
    DOCKER_BUILDKIT: "1",
    BUILDX_CONFIG: join("test", "buildx"),
    PATH: "cli",
  });
  expect(env.DOCKER_CONFIG).toBe("private");
  expect(() => publicBuildEnvironment(env, "test", "ssh://remote")).toThrow("local Docker socket");
});
test.each(["--push", "--secret=id=x", "--config", "--builder", "--ssh", "--output=type=registry"])(
  "rejects %s before invoking Docker",
  async (flag) => {
    await expect(publicBuild([flag], false)).rejects.toThrow("regular Docker build");
  },
);
test.skipIf(process.platform === "win32").each([false, true])(
  "runs a fixed build and cleans anonymous settings after failure (compose %s)",
  async (compose) => {
    const dir = await mkdtemp(join(tmpdir(), "public-build-test-"));
    try {
      const bin = join(dir, "docker");
      await writeFile(
        bin,
        `#!/bin/sh
printf '%s\\n' "$DOCKER_CONFIG" "$@" >"$RESULT"
cat "$DOCKER_CONFIG/config.json" >"$RESULT.json"
exit 17
`,
      );
      await chmod(bin, 0o700);
      const result = join(dir, "result");
      vi.stubEnv("RESULT", result);
      vi.stubEnv("DOCKER_HOST", "unix:///tmp/local.sock");
      vi.stubEnv("DOCKER_CONTEXT", "");
      vi.stubEnv("PATH", dir + ":/usr/bin:/bin");
      expect(await publicBuild(["example with spaces"], compose)).toBe(17);
      const [config, ...args] = (await readFile(result, "utf8")).trim().split("\n");
      expect(args).toEqual([...(compose ? ["compose"] : []), "build", "example with spaces"]);
      const settings = JSON.parse(await readFile(result + ".json", "utf8"));
      expect(settings.auths).toEqual({ "https://index.docker.io/v1/": {} });
      expect(settings.credsStore).toBeUndefined();
      await expect(stat(config!)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test.each([
  ["FROM node:22 AS build\nFROM nginx:alpine\nCOPY --from=build /out /app", true],
  ["FROM docker.io/library/alpine:3.21", true],
  ["FROM alpine\nFROM internal.example/team/private", false],
  ["FROM team/private", false],
  ["ARG IMAGE\nFROM $IMAGE", false],
  ["FROM node\nCOPY --from=team/private /out /app", false],
  ["# syntax=private/dockerfile\nFROM alpine", false],
  ["FROM scratch\nRUN --mount=from=private/build echo hi", false],
])("checks every image source in %s", (source, expected) => {
  expect(officialSources(source)).toBe(expected);
});

test("routes only ordinary local builds without explicit registry settings", async () => {
  const dir = await mkdtemp(join(tmpdir(), "neko-build-"));
  try {
    await writeFile(join(dir, "Dockerfile"), "FROM alpine");
    expect(await anonymousBuild(["build", "-t", "test:latest", dir], {})).toBe(true);
    for (const flag of [
      "--push",
      "--secret=id=key",
      "--ssh",
      "--output=type=registry",
      "--cache-from=private/image",
      "--builder=x",
    ]) {
      expect(await anonymousBuild(["build", flag, dir], {})).toBe(false);
    }
    for (const key of [
      "NEKO_DOCKER_AUTH",
      "DOCKER_CONTEXT",
      "DOCKER_CONFIG",
      "DOCKER_HOST",
      "BUILDX_BUILDER",
    ]) {
      expect(await anonymousBuild(["build", dir], { [key]: "original" })).toBe(false);
    }
    expect(await anonymousBuild(["compose", "up", "--build"], {})).toBe(false);
    expect(await anonymousBuild(["push", dir], {})).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")(
  "uses Compose's resolved build context and preserves the original arguments and authentication on fallback",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "neko compose "));
    try {
      const docker = join(dir, "docker");
      const file = join(dir, "Dockerfile");
      const log = join(dir, "calls");
      await writeFile(
        docker,
        `#!/bin/sh
if [ "$1" = context ]; then echo unix:///tmp/docker.sock; exit 0; fi
if [ "$4" = config ]; then printf '%s' "$FIXTURE"; exit 0; fi
printf '%s|%s\\n' "$DOCKER_CONFIG" "$*" >> "$RESULT"
`,
        { mode: 0o700 },
      );
      for (const key of Object.keys(process.env))
        if (/^(DOCKER_|BUILDX_|BUILDKIT_|COMPOSE_|NEKO_DOCKER_)/.test(key))
          vi.stubEnv(key, undefined);
      vi.stubEnv("PATH", dir + ":/usr/bin:/bin");
      vi.stubEnv("RESULT", log);
      vi.stubEnv(
        "FIXTURE",
        JSON.stringify({
          services: { web: { build: { context: dir } }, db: { image: "team/private" } },
        }),
      );
      const args = ["compose", "-f", "test.yaml", "build", "web"];
      await writeFile(file, "FROM node:22");
      expect(await publicBuild(args, false, true)).toBe(0);
      await writeFile(file, "FROM team/private");
      expect(await publicBuild(args, false, true)).toBe(0);
      vi.stubEnv("DOCKER_CONFIG", "original");
      expect(await publicBuild(["build", "--push", "."], false, true)).toBe(0);
      const calls = (await readFile(log, "utf8")).trim().split("\n");
      expect(calls).toEqual([
        expect.stringMatching(/neko-public-build-.*\|compose -f test.yaml build web$/),
        "|compose -f test.yaml build web",
        "original|build --push .",
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);
