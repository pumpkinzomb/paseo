import { createHash } from "node:crypto";
import { mkdir, lstat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { AgentSessionConfig } from "../../agent-sdk-types.js";
import { resolvePaseoHome } from "../../../paseo-home.js";
import {
  ACCOUNT_PROFILE_ENV,
  AccountProfileSchema,
  AccountFingerprintSchema,
  canonicalFuturePath,
} from "../../account-profile.js";

const CODEX_WORKSPACE_ENV = "PASEO_CODEX_ACCOUNT_WORKSPACE_ID";
const WorkspaceIdSchema = z.uuid().transform((id) => id.toLowerCase());
export const CodexLeadRuntimeSchema = z.object({
  version: z.literal(1),
  home: z.string(),
  codexHome: z.string(),
  cwd: z.string(),
  projectCwd: z.string(),
  accountProfile: AccountProfileSchema.optional(),
  workspaceId: WorkspaceIdSchema.optional(),
  accountFingerprint: AccountFingerprintSchema.optional(),
});
export type CodexLeadRuntime = z.infer<typeof CodexLeadRuntimeSchema>;

export async function codexLeadRuntimePaths(
  paseoHome = resolvePaseoHome(),
  accountProfile?: string,
) {
  const canonicalHome = await canonicalFuturePath(path.resolve(paseoHome));
  // Development PASEO_HOME often lives inside the source checkout. Use one
  // stable sibling outside the outermost repo rather than loading its config.
  let outermostRepository: string | undefined;
  for (let parent = canonicalHome; ; parent = path.dirname(parent)) {
    try {
      await lstat(path.join(parent, ".git"));
      outermostRepository = parent;
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
    }
    if (path.dirname(parent) === parent) break;
  }
  const identity = createHash("sha256").update(canonicalHome).digest("hex").slice(0, 24);
  const root = outermostRepository
    ? path.join(path.dirname(outermostRepository), ".paseo-lead-runtimes", identity, "codex")
    : path.join(canonicalHome, "lead-runtime", "codex");
  const scope =
    accountProfile === undefined
      ? root
      : path.join(root, "profiles", AccountProfileSchema.parse(accountProfile));
  const home = path.join(scope, "home");
  return { home, codexHome: path.join(home, ".codex"), cwd: path.join(scope, "workspace") };
}

/** Reopen legacy threads in place: do not relocate the provider's HOME or transcript. */
export async function detachedCodexLeadDirectory(
  paseoHome: string,
  agentId: string,
): Promise<string> {
  if (!/^[a-f0-9-]{36}$/i.test(agentId)) throw new Error("Invalid detached lead identity");
  const paths = await codexLeadRuntimePaths(paseoHome);
  const cwd = path.join(paths.cwd, "detached", agentId);
  // Validate the managed base and the exact candidate, before and after creation.
  const verify = async () => {
    await verifyCodexLeadRuntime({ version: 1, ...paths, projectCwd: cwd }, paseoHome);
    if ((await canonicalFuturePath(cwd)) !== cwd)
      throw new Error("The detached lead directory cannot be redirected.");
    for (const candidate of [path.dirname(cwd), cwd]) {
      try {
        await lstat(path.join(candidate, ".git"));
        throw new Error("Detached lead directories must not contain a Git checkout.");
      } catch (error) {
        if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
      }
    }
  };
  await verify();
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  await verify();
  return cwd;
}

export async function verifyCodexLeadRuntime(
  runtime: CodexLeadRuntime,
  paseoHome = resolvePaseoHome(),
): Promise<void> {
  const expected = await codexLeadRuntimePaths(paseoHome, runtime.accountProfile);
  for (const key of ["home", "codexHome", "cwd"] as const) {
    if (runtime[key] !== expected[key]) {
      throw new Error(
        "The Paseo lead runtime home changed. Restore its original PASEO_HOME or create a new lead session.",
      );
    }
    if ((await canonicalFuturePath(runtime[key])) !== expected[key]) {
      throw new Error(
        "Paseo lead runtime paths must not redirect outside their managed directories.",
      );
    }
  }
  if (runtime.accountProfile !== undefined) {
    const auth = path.join(runtime.codexHome, "auth.json");
    try {
      const stat = await lstat(auth);
      if (!stat.isFile() || stat.nlink !== 1) {
        throw new Error("A named Codex lead account cannot use redirected or shared credentials.");
      }
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
    }
  }
  // A managed HOME does not prevent Codex from discovering project config at cwd.
  // Refuse a managed scratch root nested in a repository rather than loading it.
  for (let parent = await canonicalFuturePath(runtime.cwd); ; parent = path.dirname(parent)) {
    try {
      await lstat(path.join(parent, ".git"));
      throw new Error(
        "Paseo lead runtime must be outside Git repositories; the managed fallback directory is inside a repository.",
      );
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
    }
    if (path.dirname(parent) === parent) break;
  }
}

export class ManagedLeadLoginRequired extends Error {}

export async function verifyDefaultCodexLeadAccount(
  runtime: CodexLeadRuntime | undefined,
  client: {
    request(method: string, params: Record<string, unknown>, timeout: number): Promise<unknown>;
  },
) {
  if (!runtime || runtime.accountProfile !== undefined) return;
  const result = z
    .object({ account: z.object({ type: z.enum(["chatgpt", "apiKey"]) }).nullable() })
    .safeParse(await client.request("account/read", { refreshToken: false }, 5_000));
  if (!result.success)
    throw new Error("Could not verify Codex authentication for this host's Paseo leads.");
  if (!result.data.account) {
    throw new ManagedLeadLoginRequired(
      "Sign in to Codex in this host's Paseo lead environment. The regular Codex login on this host is separate.",
    );
  }
}

export async function verifyNamedCodexLeadAccount(
  runtime: CodexLeadRuntime | undefined,
  client: {
    request(method: string, params: Record<string, unknown>, timeout: number): Promise<unknown>;
  },
  bindNewSession = false,
) {
  if (runtime?.accountProfile === undefined) return;
  const account = z
    .object({
      account: z.object({ type: z.literal("chatgpt"), email: z.string().trim().min(1) }),
    })
    .safeParse(await client.request("account/read", { refreshToken: false }, 5_000));
  if (!account.success) {
    throw new Error(
      `Sign in to Codex account profile "${runtime.accountProfile}" before using this lead.`,
    );
  }
  const fingerprint = createHash("sha256")
    .update(
      "paseo-codex-account:" +
        runtime.accountProfile +
        ":" +
        account.data.account.email.toLowerCase(),
    )
    .digest("hex");
  if (bindNewSession && runtime.accountFingerprint === undefined) {
    runtime.accountFingerprint = fingerprint;
  } else if (fingerprint !== runtime.accountFingerprint) {
    throw new Error(
      `Codex account profile "${runtime.accountProfile}" no longer matches this lead's original login.`,
    );
  }
}

export function codexLeadEnvironment(
  environment: Record<string, string>,
  runtime: CodexLeadRuntime,
) {
  return {
    ...environment,
    HOME: runtime.home,
    USERPROFILE: runtime.home,
    CODEX_HOME: runtime.codexHome,
    XDG_CONFIG_HOME: path.join(runtime.home, ".config"),
    XDG_DATA_HOME: path.join(runtime.home, ".local", "share"),
    XDG_CACHE_HOME: path.join(runtime.home, ".cache"),
    XDG_STATE_HOME: path.join(runtime.home, ".local", "state"),
  };
}

export async function resolveCodexLeadRuntime(input: {
  config: AgentSessionConfig;
  environment: Record<string, string>;
  resumeMetadata?: Record<string, unknown>;
  isResume: boolean;
  paseoHome?: string;
}): Promise<{
  config: AgentSessionConfig;
  environment: Record<string, string>;
  runtime?: CodexLeadRuntime;
  status?: "isolated" | "legacy-unisolated";
}> {
  const marker = input.resumeMetadata?.paseoLeadRuntime;
  if (input.config.instructionProfile !== "paseo-lead" && marker === undefined) {
    if (!input.isResume && input.environment[ACCOUNT_PROFILE_ENV] !== undefined) {
      throw new Error("Named Codex account profiles can only start new Paseo Leads.");
    }
    return { config: input.config, environment: input.environment };
  }
  if (input.isResume && marker === undefined) {
    // Never move native histories or credentials merely to reopen an existing session.
    return { config: input.config, environment: input.environment, status: "legacy-unisolated" };
  }
  const accountProfile = input.isResume ? undefined : input.environment[ACCOUNT_PROFILE_ENV];
  const workspaceId =
    accountProfile !== undefined && input.environment[CODEX_WORKSPACE_ENV] !== undefined
      ? WorkspaceIdSchema.parse(input.environment[CODEX_WORKSPACE_ENV])
      : undefined;
  const runtime: CodexLeadRuntime = input.isResume
    ? CodexLeadRuntimeSchema.parse(marker)
    : {
        version: 1,
        ...(await codexLeadRuntimePaths(input.paseoHome, accountProfile)),
        projectCwd: input.config.cwd,
        ...(accountProfile !== undefined ? { accountProfile } : {}),
        ...(workspaceId !== undefined ? { workspaceId } : {}),
      };
  await verifyCodexLeadRuntime(runtime, input.paseoHome);
  await mkdir(runtime.codexHome, { recursive: true });
  await mkdir(runtime.cwd, { recursive: true });
  return {
    config: { ...input.config, cwd: runtime.cwd, instructionProfile: "paseo-lead" },
    environment: codexLeadEnvironment(input.environment, runtime),
    runtime,
    status: "isolated",
  };
}
