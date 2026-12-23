import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, join } from "node:path";

// Only change the launched agent's PATH, never the user's shell or daemon.
export async function agentDockerPath(
  env?: Record<string, string>,
  platform = process.platform,
): Promise<Record<string, string>> {
  const cli = process.env.PASEO_CLI;
  const path = env?.PATH ?? process.env.PATH;
  if (platform !== "darwin" || !path || !cli?.endsWith(".app/Contents/Resources/bin/paseo"))
    return {};
  const dir = join(dirname(cli), "agent");
  if (path.split(":").includes(dir)) return {};
  try {
    await access(join(dir, "docker"), constants.X_OK);
  } catch {
    return {};
  }
  return { PATH: dir + ":" + path };
}
