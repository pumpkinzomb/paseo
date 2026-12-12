import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import {
  MAX_PASEO_CONFIG_BYTES,
  readPaseoConfig,
  resolvePaseoConfigPath,
} from "../../../utils/paseo-config-file.js";
import { getScriptConfigs } from "../../../utils/worktree.js";
import type { WorkspaceScriptsService } from "../../session/workspace-scripts/workspace-scripts-service.js";
import {
  captureDelegatedWorkspaceReadPin,
  resolveRegisteredReadRoot,
} from "./delegated-workspace-files.js";

type Registries = Parameters<typeof resolveRegisteredReadRoot>[0];
type Target = { projectId: string; workspaceId: string; scriptName: string };
type Configuration = Extract<Awaited<ReturnType<typeof readPaseoConfig>>, { ok: true }>["config"];

const fingerprint = (config: Configuration) =>
  createHash("sha256").update(JSON.stringify(config)).digest("hex");
const serializePin = (rootPin: string, configDigest: string, scriptName: string) =>
  JSON.stringify([rootPin, configDigest, scriptName]);

async function capture(deps: Registries, target: Target) {
  const cwd = await resolveRegisteredReadRoot(deps, target);
  const rootPin = await captureDelegatedWorkspaceReadPin(deps, target);
  const file = resolvePaseoConfigPath(cwd);
  const before = await lstat(file).catch(() => null);
  if (!before?.isFile() || before.nlink !== 1 || before.size > MAX_PASEO_CONFIG_BYTES)
    throw Error("Only a registered script in the workspace's physical paseo.json is allowed.");
  const result = await readPaseoConfig(cwd);
  const after = await lstat(file).catch(() => null);
  if (!result.ok || !getScriptConfigs(result.config).has(target.scriptName))
    throw Error("The exact script is not configured in this workspace.");
  if (
    !after?.isFile() ||
    after.dev !== before.dev ||
    after.ino !== before.ino ||
    after.nlink !== 1 ||
    after.size !== before.size ||
    after.mtimeMs !== before.mtimeMs ||
    after.ctimeMs !== before.ctimeMs ||
    (await resolveRegisteredReadRoot(deps, target)) !== cwd ||
    (await captureDelegatedWorkspaceReadPin(deps, target)) !== rootPin
  )
    throw Error("The selected script configuration changed during review.");
  return {
    cwd,
    rootPin,
    pin: serializePin(rootPin, fingerprint(result.config), target.scriptName),
  };
}

export async function captureDelegatedWorkspaceScriptPin(deps: Registries, target: Target) {
  return (await capture(deps, target)).pin;
}

const inFlight = new WeakMap<object, Set<string>>();

export async function startPinnedDelegatedWorkspaceScript(
  deps: Registries & {
    assertGrant: () => string;
    scripts: Pick<WorkspaceScriptsService, "launch">;
  },
  target: Target,
) {
  deps.assertGrant();
  const key = JSON.stringify([target.workspaceId, target.scriptName]);
  const busy = inFlight.get(deps.workspaceRegistry) ?? new Set<string>();
  inFlight.set(deps.workspaceRegistry, busy);
  if (busy.has(key)) throw Error("This delegated script is already starting.");
  busy.add(key);
  try {
    const verify = async (cwd: string, configuration: Configuration) => {
      const current = await capture(deps, target);
      const granted = deps.assertGrant();
      if (
        cwd !== current.cwd ||
        granted !== current.pin ||
        granted !== serializePin(current.rootPin, fingerprint(configuration), target.scriptName)
      )
        throw Error("The script or its workspace changed; ask for a new owner execution grant.");
    };
    const admitted = await capture(deps, target);
    if (admitted.pin !== deps.assertGrant())
      throw Error("The script or its workspace changed; ask for a new owner execution grant.");
    const { scriptName, lifecycle, terminalId } = await deps.scripts.launch({
      workspaceId: target.workspaceId,
      scriptName: target.scriptName,
      assertApprovedDefinition: verify,
    });
    return { scriptName, lifecycle, terminalId };
  } finally {
    busy.delete(key);
  }
}
