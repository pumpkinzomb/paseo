/** This is an in-process, revocable capability, never an inbound message or saved credential. */
export interface OwnerTaskStorageAdmission {
  readonly workspaceId: string;
  readonly projectId: string;
  assertCurrent(): void;
}

interface AdmissionRequest {
  workspaceId: string;
  projectId: string;
  /** Authoritatively resolves the physical request from the native session. */
  trustedSourceCurrent(): boolean;
  permissionsCurrent(): boolean;
}

const issued = new WeakSet<OwnerTaskStorageAdmission>();

export function issueOwnerTaskStorageAdmission(
  request: AdmissionRequest,
): OwnerTaskStorageAdmission | undefined {
  const { workspaceId, projectId, trustedSourceCurrent, permissionsCurrent } = request;
  if (!workspaceId || !projectId || !trustedSourceCurrent() || !permissionsCurrent()) {
    return undefined;
  }
  const admission = Object.freeze({
    workspaceId,
    projectId,
    assertCurrent() {
      if (!trustedSourceCurrent() || !permissionsCurrent()) {
        throw Error("The authenticated owner task storage admission is no longer current");
      }
    },
  });
  issued.add(admission);
  return admission;
}

export function assertOwnerTaskStorageAdmission(
  admission: OwnerTaskStorageAdmission,
  projectId: string,
  workspaceId: string,
): void {
  if (
    !issued.has(admission) ||
    admission.projectId !== projectId ||
    admission.workspaceId !== workspaceId
  ) {
    throw Error("The task storage admission does not belong to this owner reservation");
  }
  admission.assertCurrent();
}

/** Never infer owner from a renderer/hello client ID or defaulted session source string. */
export function isAuthenticatedOwnerTaskSource(options: {
  principalId: string;
  sessionKind: "reconnectable" | "ephemeral-plugin";
  virtualSource: boolean;
  credentialVerified: boolean;
  attached: boolean;
}): boolean {
  return (
    options.principalId === "owner" &&
    options.sessionKind === "reconnectable" &&
    !options.virtualSource &&
    options.credentialVerified &&
    options.attached
  );
}
