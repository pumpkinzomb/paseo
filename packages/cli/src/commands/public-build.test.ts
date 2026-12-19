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
