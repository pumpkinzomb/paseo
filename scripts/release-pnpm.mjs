import { withPinnedPnpmPath } from "./pinned-pnpm-path.mjs";
import { resolveTaskPnpmConfig } from "./task-pnpm.mjs";

/** Pin child shell scripts too: Corepack alone does not change a nested pnpm lookup. */
export async function withPinnedReleasePnpm(
  { root, tempDirectory, env },
  run,
  resolve = resolveTaskPnpmConfig,
) {
  const pinned = await resolve(root, env);
  return withPinnedPnpmPath(pinned, tempDirectory, run);
}
