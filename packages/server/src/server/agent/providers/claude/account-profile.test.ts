import { mkdtemp, mkdir, realpath, rm, symlink } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, test, vi } from "vitest";
import { CLAUDE_ACCOUNT_MARKER, selectClaudeNamedAccount } from "./account-profile.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const paseoHome = await realpath(await mkdtemp(path.join(tmpdir(), "paseo-claude-account-")));
  roots.push(paseoHome);
  let login = {
    loggedIn: true,
    apiProvider: "firstParty",
    authMethod: "claude.ai",
    email: "work@example.test",
    orgId: "workspace-a",
    loginExpiresAt: null as null | string,
  };
  const readStatus = vi.fn(async (env: Record<string, string>, cwd: string) => ({
    ...login,
    configDirectory: env.CLAUDE_CONFIG_DIR ?? cwd,
  }));
  return {
    input: {
      paseoHome,
      readStatus,
      customLaunch: false,
      isResume: false,
      isLead: true,
      env: { PASEO_ACCOUNT_PROFILE: "work" },
    },
    configDir: path.join(paseoHome, "lead-runtime", "claude", "profiles", "work"),
    setLogin: (patch: Partial<typeof login>) => {
      login = { ...login, ...patch };
    },
    readStatus,
  };
}

describe("named Claude account profile", () => {
  test("pins the explicit managed profile and original organization on resume", async () => {
    const f = await fixture();
    const work = await selectClaudeNamedAccount(f.input);
    const personal = await selectClaudeNamedAccount({
      ...f.input,
      env: { PASEO_ACCOUNT_PROFILE: "personal" },
    });
    expect(work?.configDir).toBe(f.configDir);
    expect(personal?.configDir).not.toBe(work?.configDir);
    expect(f.readStatus).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ CLAUDE_CONFIG_DIR: f.configDir }),
      f.configDir,
    );
    expect(JSON.stringify(work)).not.toContain("work@example");
    const resume = {
      ...f.input,
      isResume: true,
      metadata: { [CLAUDE_ACCOUNT_MARKER]: work },
      env: { PASEO_ACCOUNT_PROFILE: "other", CLAUDE_CONFIG_DIR: "/unrelated/alias" },
    };
    await expect(selectClaudeNamedAccount(resume)).resolves.toEqual(work);
    f.setLogin({ orgId: "workspace-b" });
    await expect(selectClaudeNamedAccount(resume)).rejects.toThrow("original login");
  });

  test("no named account on default/legacy resume; missing or expired login never falls back", async () => {
    const f = await fixture();
    await expect(selectClaudeNamedAccount({ ...f.input, env: {} })).resolves.toBeNull();
    await expect(selectClaudeNamedAccount({ ...f.input, isResume: true })).resolves.toBeNull();
    expect(f.readStatus).not.toHaveBeenCalled();
    f.setLogin({ loggedIn: false });
    await expect(selectClaudeNamedAccount(f.input)).rejects.toThrow("Sign in");
    f.setLogin({ loggedIn: true, loginExpiresAt: "2024-03-01T00:00:00Z" });
    await expect(selectClaudeNamedAccount(f.input)).rejects.toThrow("expired");
    f.setLogin({ loginExpiresAt: null, orgId: "" });
    await expect(selectClaudeNamedAccount(f.input)).rejects.toThrow("Sign in");
  });

  test("rejects custom billing, ordinary workers, and a shared credential file before reading status", async () => {
    const f = await fixture();
    for (const alternateStore of ["", "/Users/test/.claude"]) {
      await expect(
        selectClaudeNamedAccount({
          ...f.input,
          env: { ...f.input.env, CLAUDE_SECURESTORAGE_CONFIG_DIR: alternateStore },
        }),
      ).rejects.toThrow("native Claude subscription");
    }
    await expect(
      selectClaudeNamedAccount({
        ...f.input,
        env: { ...f.input.env, ANTHROPIC_API_KEY: "fixture" },
      }),
    ).rejects.toThrow("native Claude subscription");
    await expect(selectClaudeNamedAccount({ ...f.input, isLead: false })).rejects.toThrow(
      "new Paseo Leads",
    );
    await mkdir(f.configDir, { recursive: true });
    await symlink("does-not-exist", path.join(f.configDir, ".credentials.json"));
    await expect(selectClaudeNamedAccount(f.input)).rejects.toThrow("shared credentials");
    expect(f.readStatus).not.toHaveBeenCalled();
  });
});
