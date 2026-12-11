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
