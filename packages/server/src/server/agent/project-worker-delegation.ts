/** Owner grant for a new bounded Codex worker; never a grant to change an existing agent. */
export const PROJECT_WORKER_MODE = "project-write";

export function requestsProjectWorkerMode(input: {
  provider: string;
  modeId?: string;
  providerOptions?: object;
}): boolean {
  return (
    input.provider === "codex" &&
    (input.modeId === undefined ||
      input.modeId === "auto" ||
      input.modeId === PROJECT_WORKER_MODE) &&
    Object.keys(input.providerOptions ?? {}).length === 0
  );
}

export function allowsProjectWorker(
  roles: Readonly<Record<string, boolean>> | undefined,
  projectId: string,
): boolean {
  return Boolean(roles && Object.hasOwn(roles, projectId) && roles[projectId] === true);
}

export function inheritsProjectReview(
  parent?: {
    provider: string;
    currentModeId?: string | null;
    labels?: Record<string, string>;
  } | null,
) {
  if (parent?.provider === "claude") return parent.currentModeId === "auto";
  return (
    parent?.provider === "codex" &&
    (parent.currentModeId === "auto-review" ||
      (parent.currentModeId === PROJECT_WORKER_MODE &&
        parent.labels?.["paseo.project-auto-review"] === "true"))
  );
}

/** A trusted management session inherits host access unless the project opted out. */
export function permitsWorkspaceWrite(
  grants: Readonly<Record<string, boolean>> | undefined,
  projectId: string,
  managedSession: boolean,
) {
  return managedSession ? grants?.[projectId] !== false : allowsProjectWorker(grants, projectId);
}
