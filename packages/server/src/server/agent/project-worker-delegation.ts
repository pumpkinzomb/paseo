import { usesAutomaticReview } from "@getpaseo/protocol/session-automation";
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

interface ReviewParent {
  provider: string;
  currentModeId?: string | null;
  labels?: Record<string, string>;
  effectiveOptions?: Record<string, unknown>;
  config?: { providerOptions?: Record<string, unknown> };
}
export function inheritsProjectReview(parent?: ReviewParent | null) {
  return (
    !!parent &&
    usesAutomaticReview(
      parent.provider,
      parent.currentModeId,
      parent.effectiveOptions ?? parent.config?.providerOptions,
      parent.labels?.["paseo.project-auto-review"] === "true",
    )
  );
}
export function projectReviewLabels(
  parent: ReviewParent | null | undefined,
  mode?: string,
  requested?: string,
  bound = true,
): Record<string, string> {
  return bound &&
    mode === PROJECT_WORKER_MODE &&
    (!requested || requested === PROJECT_WORKER_MODE) &&
    inheritsProjectReview(parent)
    ? { "paseo.project-auto-review": "true" }
    : {};
}

/** The project worker grant controls workers only. Host permissions still apply. */
export function permitsWorkspaceWrite(
  grants: Readonly<Record<string, boolean>> | undefined,
  projectId: string,
  managedSession: boolean,
) {
  return managedSession || allowsProjectWorker(grants, projectId);
}
