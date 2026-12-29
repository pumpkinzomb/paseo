import { isWrapperLaunch } from "@getpaseo/plugin/server/usage";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";

function hasNonEmpty(value: string | undefined): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

function isEnabledFlag(value: string | undefined): boolean {
  return value === "1" || value?.toLowerCase() === "true" || value?.toLowerCase() === "yes";
}

export const CLAUDE_ISOLATING_FLAGS = ["--settings", "--setting-sources", "--bare"] as const;

export const CODEX_ISOLATING_FLAGS = [
  "-c",
  "--config",
  "-p",
  "--profile",
  "--oss",
  "--local-provider",
  "--remote",
  "--remote-auth-token-env",
  "--startup-sign-out",
] as const;

/**
 * Whether a provider's effective launch environment or command routes requests away from its
 * base provider's first-party local disk/Keychain login store (for example Bedrock, Vertex,
 * Foundry, a custom proxy base URL, an explicit login token env override, or a wrapper command).
 * Evaluated daemon-side so neither endpoint URLs nor auth secrets cross into usage plugins.
 */
export function targetsForeignUsageEndpoint(
  baseProvider: string,
  effectiveEnv: Readonly<Record<string, string | undefined>>,
  launch?: Pick<ProviderLaunch, "command" | "args">,
): boolean {
  if (baseProvider === "claude") {
    if (
      isWrapperLaunch({
        launch,
        expectedBinary: "claude",
        isolatingFlags: CLAUDE_ISOLATING_FLAGS,
      })
    )
      return true;
    if (
      hasNonEmpty(effectiveEnv.CLAUDE_CODE_OAUTH_TOKEN) ||
      hasNonEmpty(effectiveEnv.ANTHROPIC_API_KEY) ||
      hasNonEmpty(effectiveEnv.ANTHROPIC_AUTH_TOKEN)
    ) {
      return true;
    }
    const baseUrl = effectiveEnv.ANTHROPIC_BASE_URL?.trim();
    const foreignUrl =
      Boolean(baseUrl) &&
      baseUrl!.replace(/\/+$/, "").toLowerCase() !== "https://api.anthropic.com";
    return (
      isEnabledFlag(effectiveEnv.CLAUDE_CODE_USE_BEDROCK) ||
      isEnabledFlag(effectiveEnv.CLAUDE_CODE_USE_VERTEX) ||
      isEnabledFlag(effectiveEnv.CLAUDE_CODE_USE_FOUNDRY) ||
      foreignUrl
    );
  }
  if (baseProvider === "codex") {
    if (
      isWrapperLaunch({
        launch,
        expectedBinary: "codex",
        isolatingFlags: CODEX_ISOLATING_FLAGS,
      })
    )
      return true;
    return (
      hasNonEmpty(effectiveEnv.CODEX_API_KEY) ||
      hasNonEmpty(effectiveEnv.CODEX_ACCESS_TOKEN) ||
      hasNonEmpty(effectiveEnv.OPENAI_BASE_URL)
    );
  }
  if (baseProvider === "cursor") {
    return Boolean(effectiveEnv.CURSOR_API_KEY || effectiveEnv.CURSOR_AUTH_TOKEN);
  }
  return false;
}

/**
 * Standard non-secret OS and XDG directory locator environment variables read by usage
 * sources during host discovery. Source-specific locator variables are declared via
 * `UsageSourceRegistration.locatorEnvKeys`.
 *
 * Only these base locator keys plus each source's explicitly declared `locatorEnvKeys`
 * are forwarded into `scope.env`; undeclared provider env entries (such as auth tokens,
 * API keys, and arbitrary custom variables) are excluded by default.
 */
export const BASE_USAGE_DISCOVERY_LOCATOR_ENV_KEYS = [
  "HOME",
  "USERPROFILE",
  "USER",
  "APPDATA",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
] as const;

export interface SelectProviderUsageEnvInput {
  env: Readonly<Record<string, string | undefined>>;
  configuredEnvKeys?: readonly string[];
  locatorEnvKeys?: readonly string[];
}

/**
 * Resolve the sanitized locator environment for configured-provider host discovery
 * against `BASE_USAGE_DISCOVERY_LOCATOR_ENV_KEYS` plus the source's declared `locatorEnvKeys`,
 * or `null` when the provider configures none of those locator variables.
 */
export function selectProviderUsageEnv({
  env,
  configuredEnvKeys,
  locatorEnvKeys,
}: SelectProviderUsageEnvInput): Record<string, string> | null {
  const allowedKeys = locatorEnvKeys?.length
    ? [...BASE_USAGE_DISCOVERY_LOCATOR_ENV_KEYS, ...locatorEnvKeys]
    : BASE_USAGE_DISCOVERY_LOCATOR_ENV_KEYS;
  const allowedSet: ReadonlySet<string> = new Set(allowedKeys);
  if (
    configuredEnvKeys !== undefined &&
    !configuredEnvKeys.some((key) => env[key] !== undefined && allowedSet.has(key))
  ) {
    return null;
  }
  const filtered: Record<string, string> = {};
  for (const key of allowedSet) {
    const value = env[key];
    if (value !== undefined) filtered[key] = value;
  }
  return Object.keys(filtered).length > 0 ? filtered : null;
}

// Checking whether a named account is active must use the same routing rules
// as discovery, even while the provider's default profile is disabled.
export function localAccountEnv(
  input: SelectProviderUsageEnvInput & {
    provider: string;
    launch?: Pick<ProviderLaunch, "command" | "args">;
  },
) {
  if (input.provider !== "claude" && input.provider !== "codex") return null;
  if (targetsForeignUsageEndpoint(input.provider, input.env, input.launch)) return null;
  return selectProviderUsageEnv({
    ...input,
    locatorEnvKeys: input.provider === "claude" ? ["CLAUDE_CONFIG_DIR"] : ["CODEX_HOME"],
  });
}
