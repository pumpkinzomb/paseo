import { expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { createTempDirSync, removeTempDirSync } from "../../test-utils/temp-dir.js";
import { join } from "node:path";
import { agentDockerPath } from "./agent-docker-path.js";

it("adds the packaged Docker shim once for macOS agents only", async () => {
  const dir = createTempDirSync("neko-path-");
  try {
    const bin = join(dir, "Neko Agent.app/Contents/Resources/bin");
    vi.stubEnv("PASEO_CLI", join(bin, "paseo"));
    const env = { PATH: "/custom/bin:/bin" };
    expect(await agentDockerPath(env, "darwin")).toEqual({});
    mkdirSync(join(bin, "agent"), { recursive: true });
    writeFileSync(join(bin, "agent/docker"), "", { mode: 0o755 });
    expect(await agentDockerPath(env, "linux")).toEqual({});
    const updated = await agentDockerPath(env, "darwin");
    expect(updated.PATH).toBe(join(bin, "agent") + ":" + env.PATH);
    expect(await agentDockerPath({ ...env, ...updated }, "darwin")).toEqual({});
  } finally {
    vi.unstubAllEnvs();
    removeTempDirSync(dir);
  }
});
