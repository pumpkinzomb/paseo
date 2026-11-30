import { createHash } from "node:crypto";
import { lstat, mkdir } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  ACCOUNT_PROFILE_ENV,
  AccountFingerprintSchema,
  AccountProfileSchema,
  canonicalFuturePath,
} from "../../account-profile.js";
import { resolvePaseoHome } from "../../../paseo-home.js";

const MetadataSchema = z.object({
  version: z.literal(1),
  accountProfile: AccountProfileSchema,
  configDir: z.string(),
  accountFingerprint: AccountFingerprintSchema,
});

export type ClaudeNamedAccount = z.infer<typeof MetadataSchema>;
export const CLAUDE_ACCOUNT_MARKER = "paseoClaudeNamedAccount";

const incompatibleEnv = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
  "CLAUDE_SECURESTORAGE_CONFIG_DIR",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
] as const;

export async function selectClaudeNamedAccount(input: {
  env: Record<string, string>;
  metadata?: Record<string, unknown>;
  isResume: boolean;
  isLead: boolean;
  customLaunch: boolean;
  /** A read-only official CLI auth status probe. */
  readStatus: (env: Record<string, string>, cwd: string) => Promise<unknown>;
  paseoHome?: string;
}): Promise<ClaudeNamedAccount | null> {
  const persisted = input.metadata?.[CLAUDE_ACCOUNT_MARKER];
  const selected = input.env[ACCOUNT_PROFILE_ENV];
  if (input.isResume ? persisted === undefined : selected === undefined) return null;
  if (!input.isResume && !input.isLead)
    throw new Error("Named Claude account profiles can only start new Paseo Leads.");
  if (input.customLaunch || incompatibleEnv.some((key) => input.env[key] !== undefined))
    throw new Error("Named Claude account profiles require the native Claude subscription launch.");

  const saved = input.isResume ? MetadataSchema.parse(persisted) : undefined;
  const accountProfile = saved?.accountProfile ?? AccountProfileSchema.parse(selected);
  const paseoHome = await canonicalFuturePath(input.paseoHome ?? resolvePaseoHome());
  const configDir = path.join(paseoHome, "lead-runtime", "claude", "profiles", accountProfile);
  if (
    (saved && saved.configDir !== configDir) ||
    (await canonicalFuturePath(configDir)) !== configDir
  )
    throw new Error("The named Claude account directory changed. Restore its original PASEO_HOME.");
  const auth = path.join(configDir, ".credentials.json");
  try {
    const stat = await lstat(auth);
    if (!stat.isFile() || stat.nlink !== 1)
      throw new Error("A named Claude account cannot use redirected or shared credentials.");
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
  }
  await mkdir(configDir, { recursive: true, mode: 0o700 });
  const env = { ...input.env, CLAUDE_CONFIG_DIR: configDir };
  const status = z
    .object({
      loggedIn: z.literal(true),
      apiProvider: z.literal("firstParty"),
      authMethod: z.literal("claude.ai"),
      email: z.string().trim().min(1),
      orgId: z.string().trim().min(1),
      configDirectory: z.string(),
      loginExpiresAt: z.union([z.string(), z.number()]).nullish(),
    })
    .safeParse(await input.readStatus(env, configDir));
  if (!status.success || status.data.configDirectory !== configDir)
    throw new Error(
      `Sign in to Claude account profile "${accountProfile}" before using this lead.`,
    );

  const expires = status.data.loginExpiresAt;
  if (expires !== undefined && expires !== null) {
    const timestamp =
      typeof expires === "string"
        ? Date.parse(expires)
        : expires < 100_000_000_000
          ? expires * 1000
          : expires;
    if (!Number.isFinite(timestamp) || timestamp <= Date.now())
      throw new Error(
        `Claude account profile "${accountProfile}" has expired. Sign in to that profile again.`,
      );
  }

  const accountFingerprint = createHash("sha256")
    .update(
      JSON.stringify([
        "paseo-claude-account",
        accountProfile,
        status.data.email.toLowerCase(),
        status.data.orgId ?? null,
      ]),
    )
    .digest("hex");
  if (saved && saved.accountFingerprint !== accountFingerprint)
    throw new Error(
      `Claude account profile "${accountProfile}" no longer matches this lead's original login.`,
    );
  return { version: 1, accountProfile, configDir, accountFingerprint };
}
