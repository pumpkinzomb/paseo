export type StandardInstalledMaintenanceMode =
  | { operation: "inspect"; precommit?: true; legacyFinalizedControl?: true }
  | { operation: "apply" | "recover"; digest: string; precommit?: true };
export type InstalledStrandedMode =
  | { operation: "review-stranded"; interruptedToken: string; interruptedDigest: string }
  | {
      operation: "execute-stranded";
      execution: NonNullable<ReturnType<typeof parseStrandedMaintenanceArgument>>;
    };
export type InstalledMaintenanceMode = StandardInstalledMaintenanceMode | InstalledStrandedMode;
export const INSTALLED_MAINTENANCE_FLAG = "--paseo-installed-maintenance=";

/** Parse before interactive main is imported. Reject inherited routing and debug
 * overrides; a helper never attaches a renderer or accepts a filesystem target. */
export function installedMaintenanceMode(
  argv: string[],
  env: NodeJS.ProcessEnv,
): InstalledMaintenanceMode | null {
  const flags = argv.filter((value) => value.startsWith("--paseo-installed-maintenance"));
  if (!flags.length) return null;
  if (
    flags.length !== 1 ||
    !flags[0].startsWith(INSTALLED_MAINTENANCE_FLAG) ||
    argv.slice(1).length !== 1
  )
    throw Error("Installed maintenance accepts exactly one operation");
  for (const [key, value] of Object.entries(env)) {
    if (
      value &&
      (key.startsWith("PASEO_") ||
        key.startsWith("ELECTRON_") ||
        key.startsWith("EXPO_") ||
        key === "NODE_OPTIONS")
    )
      throw Error(`Installed maintenance refuses inherited runtime configuration: ${key}`);
  }
  const operation = flags[0].slice(INSTALLED_MAINTENANCE_FLAG.length);
  const review = /^inspect-stranded:([a-f0-9]{32}):([a-f0-9]{64})$/.exec(operation);
  if (review)
    return {
      operation: "review-stranded",
      interruptedToken: review[1]!,
      interruptedDigest: review[2]!,
    };
  const execution = parseStrandedMaintenanceArgument(flags[0]);
  if (execution) return { operation: "execute-stranded", execution };
  if (operation === "inspect") return { operation };
  if (operation === "inspect-legacy-finalized-control")
    return { operation: "inspect", legacyFinalizedControl: true };
  if (operation === "inspect-precommit") return { operation: "inspect", precommit: true };
  const precommit = /^(apply|recover)-precommit:([a-f0-9]{64})$/.exec(operation);
  if (precommit)
    return {
      operation: precommit[1] as "apply" | "recover",
      digest: precommit[2],
      precommit: true,
    };
  const match = /^(apply|recover):([a-f0-9]{64})$/.exec(operation);
  if (!match) throw Error("Installed maintenance requires an exact reviewed plan digest");
  return { operation: match[1] as "apply" | "recover", digest: match[2] };
}

/** Canonical tuple for the separate signed operator, never ordinary maintenance. */
export function parseStrandedMaintenanceArgument(flag: string) {
  const match =
    /^--paseo-installed-maintenance=(roll-forward-stranded|recover-stranded):([a-f0-9]{32}):([a-f0-9]{64}):([a-f0-9]{64})$/.exec(
      flag,
    );
  if (!match) return null;
  return {
    operation: match[1] === "roll-forward-stranded" ? ("apply" as const) : ("recover" as const),
    scope: {
      interruptedToken: match[2]!,
      interruptedDigest: match[3]!,
      reviewedRecovery: match[4]!,
    },
  };
}
