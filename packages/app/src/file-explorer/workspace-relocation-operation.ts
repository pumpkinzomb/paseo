import {
  planWorkspaceRecovery,
  type WorkspaceRecoveryDestination,
  type WorkspaceRecoveryPlan,
  type WorkspaceRecoverySource,
} from "./workspace-relocation-preflight";

interface WorkspaceRecoveryRuntime {
  /**
   * Calls the already-connected daemon on serverId. Return null if the host
   * or its selected path has become unavailable.
   */
  inspect(serverId: string, folder: string): Promise<WorkspaceRecoveryDestination | null>;
  readSource(): WorkspaceRecoverySource | null;
  openTarget(plan: WorkspaceRecoveryPlan): Promise<{ workspaceId: string }>;
}

export async function previewWorkspaceRecovery(input: {
  source: WorkspaceRecoverySource;
  target: { serverId: string; directory: string };
  action: WorkspaceRecoveryPlan["action"];
  runtime: WorkspaceRecoveryRuntime;
}) {
  const { action, runtime } = input;
  const source = { ...input.source };
  const target = { ...input.target };
  const toPreview = async () => {
    const destination = await runtime.inspect(target.serverId, target.directory);
    if (!destination || destination.serverId !== target.serverId) {
      return { ok: false, reason: "folder-missing" } as const;
    }
    return planWorkspaceRecovery({ source, destination, action });
  };
  const reviewed = await toPreview();
  if (!reviewed.ok) return reviewed;
  let inFlight: Promise<{ workspaceId: string }> | null = null;
  return {
    ...reviewed,
    async confirmFiles() {
      const { serverId, directory } = await revalidateReviewedRecovery({
        runtime,
        source,
        plan: reviewed.plan,
        inspectAgain: toPreview,
      });
      // Bind only the panel's reads to an already-connected host and directory.
      // Do not create, select or mutate any workspace to browse its files.
      return { serverId, directory };
    },
    openWorkspace() {
      inFlight ??= revalidateReviewedRecovery({
        runtime,
        source,
        plan: reviewed.plan,
        inspectAgain: toPreview,
      })
        .then((plan) => runtime.openTarget(plan))
        .catch((error: unknown) => {
          inFlight = null;
          throw error;
        });
      return inFlight;
    },
  };
}

async function revalidateReviewedRecovery(input: {
  runtime: WorkspaceRecoveryRuntime;
  source: WorkspaceRecoverySource;
  plan: WorkspaceRecoveryPlan;
  inspectAgain(): Promise<ReturnType<typeof planWorkspaceRecovery>>;
}) {
  const { runtime, source, plan, inspectAgain } = input;
  const assertSourceCurrent = () => {
    const current = runtime.readSource();
    if (
      !current ||
      current.serverId !== source.serverId ||
      current.workspaceId !== source.workspaceId ||
      current.projectKey !== source.projectKey ||
      current.directory !== source.directory ||
      current.branch !== source.branch
    ) {
      throw new Error("workspace-recovery-source-changed");
    }
  };
  assertSourceCurrent();
  const next = await inspectAgain();
  assertSourceCurrent();
  if (!next.ok || JSON.stringify(next.plan) !== JSON.stringify(plan)) {
    throw new Error("workspace-recovery-destination-changed");
  }
  return next.plan;
}
