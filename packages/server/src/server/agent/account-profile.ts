import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

/** Non-secret opt-in on a provider alias; credentials remain owned by the native CLI. */
export const ACCOUNT_PROFILE_ENV = "PASEO_ACCOUNT_PROFILE";
export const AccountProfileSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
export const AccountFingerprintSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const ACCOUNT_PROFILE_PROVIDERS = new Set(["codex", "claude"]);

export async function canonicalFuturePath(file: string): Promise<string> {
  try {
    return await realpath(file);
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
    // realpath can also fail for a dangling symlink; don't accept that as a missing path.
    try {
      const stat = await lstat(file);
      if (stat.isSymbolicLink())
        throw new Error("Account profile path contains a dangling symlink.");
    } catch (statError) {
      if (!(statError instanceof Error) || !("code" in statError) || statError.code !== "ENOENT")
        throw statError;
    }
    const parent = path.dirname(file);
    if (parent === file) throw error;
    return path.join(await canonicalFuturePath(parent), path.basename(file));
  }
}
