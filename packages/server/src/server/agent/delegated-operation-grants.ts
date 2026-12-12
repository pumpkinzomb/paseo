import { createHash, randomBytes, randomUUID } from "node:crypto";

export const DELEGATED_OPERATION_ACTIONS = [
  "workspace.cleanup.inspect",
  "workspace.files.read",
  "workspace.files.edit",
  "workspace.script.start",
  "workspace.task.observe",
  "workspace.conversation.archive",
  "workspace.checkout.archive",
  "agent.model.update",
  "agent.provider.switch",
] as const;
export type DelegatedOperationAction = (typeof DELEGATED_OPERATION_ACTIONS)[number];

export interface DelegatedOperationSubject {
  /** Bound by the origin daemon. Never synthesize it from model tool arguments. */
  readonly originServerId: string;
  readonly originAgentId: string;
}

export interface DelegatedOperationTarget {
  readonly destinationServerId: string;
  readonly projectId: string;
  readonly workspaceId: string;
  /** Required for an archive; identifies the registered root of the task. */
  readonly sourceWorkspaceId?: string;
  /** Required for model/provider operations; absent on workspace operations. */
  readonly agentId?: string;
  /** Only for the exact registered script start operation. */
  readonly scriptName?: string;
}

export interface DelegatedOperationScope {
  readonly subject: DelegatedOperationSubject;
  readonly target: DelegatedOperationTarget;
  readonly action: DelegatedOperationAction;
}

export interface DelegatedOperationGrant {
  readonly grantId: string;
  readonly scope: DelegatedOperationScope;
  readonly expiresAt: number;
}

interface StoredGrant extends DelegatedOperationGrant {
  readonly credentialDigest: string;
}

interface DelegatedOperationGrantOptions<OwnerSource> {
  /** True only while the issuing physical owner's authenticated request is current. */
  isOwnerCurrent: (source: OwnerSource) => boolean;
  now?: () => number;
  maxGrants?: number;
}

const VALID_ATOM = /^[A-Za-z0-9_.:@-]{1,256}$/;
const VALID_CREDENTIAL = /^[A-Za-z0-9_-]{43}$/;
const MAX_DURATION_MS = 8 * 60 * 60 * 1000;

function digest(value: string): string {
  return createHash("sha256").update("neko:delegated-operation:v1\0").update(value).digest("hex");
}

export function delegatedOperationScopeKey(scope: DelegatedOperationScope): string {
  return JSON.stringify([
    scope.subject.originServerId,
    scope.subject.originAgentId,
    scope.target.destinationServerId,
    scope.target.projectId,
    scope.target.workspaceId,
    scope.target.sourceWorkspaceId ?? null,
    scope.target.agentId ?? null,
    scope.target.scriptName ?? null,
    scope.action,
  ]);
}

export function validDelegatedOperationScope(scope: DelegatedOperationScope): boolean {
  const { subject, target, action } = scope;
  return (
    DELEGATED_OPERATION_ACTIONS.includes(action) &&
    (action !== "workspace.task.observe" || subject.originServerId !== target.destinationServerId) &&
    [
      subject.originServerId,
      subject.originAgentId,
      target.destinationServerId,
      target.projectId,
      target.workspaceId,
    ].every((value) => VALID_ATOM.test(value)) &&
    (action === "workspace.conversation.archive" || action === "workspace.checkout.archive"
      ? Boolean(target.sourceWorkspaceId && VALID_ATOM.test(target.sourceWorkspaceId))
      : target.sourceWorkspaceId === undefined) &&
    (action === "workspace.script.start"
      ? Boolean(
          target.scriptName &&
          /^[\p{L}\p{N}._: -]{1,120}$/u.test(target.scriptName) &&
          target.scriptName.trim() === target.scriptName,
        )
      : target.scriptName === undefined) &&
    (action.startsWith("agent.")
      ? Boolean(target.agentId && VALID_ATOM.test(target.agentId))
      : target.agentId === undefined)
  );
}

/** Derive only the fixed project-task actions, never accept an arbitrary action list. */
export function workspaceTaskScopes(
  readScope: DelegatedOperationScope,
  scriptName?: string,
  taskObservation = false,
): DelegatedOperationScope[] {
  if (readScope.action !== "workspace.files.read" || !validDelegatedOperationScope(readScope))
    throw Error("The task must identify one exact workspace.");
  const scopes: DelegatedOperationScope[] = [
    readScope,
    { ...readScope, action: "workspace.files.edit" },
  ];
  if (scriptName !== undefined) {
    const script: DelegatedOperationScope = {
      ...readScope,
      action: "workspace.script.start",
      target: { ...readScope.target, scriptName },
    };
    if (!validDelegatedOperationScope(script)) throw Error("Invalid registered task script.");
    scopes.push(script);
  }
  if (taskObservation) {
    if (readScope.subject.originServerId === readScope.target.destinationServerId)
      throw Error("Task observation requires an exact connected host.");
    scopes.push({ ...readScope, action: "workspace.task.observe" });
  }
  return scopes;
}

export type IssuedDelegatedGrant = { grant: DelegatedOperationGrant; credential: string };

function cloneScope({ subject, target, action }: DelegatedOperationScope): DelegatedOperationScope {
  return { subject: { ...subject }, target: { ...target }, action };
}

function projectGrant(grant: StoredGrant): DelegatedOperationGrant {
  return { grantId: grant.grantId, scope: cloneScope(grant.scope), expiresAt: grant.expiresAt };
}

/**
 * Short-lived grants on the destination daemon, not a replacement for daemon or filesystem
 * authorization. No records survive a restart. The bearer is returned once to an authenticated
 * owner-side transport, never via a model tool, diagnostics view or generic listing.
 */
export class DelegatedOperationGrants<OwnerSource> {
  private readonly grantsById = new Map<string, StoredGrant>();
  private readonly grantIdsByDigest = new Map<string, string>();
  private readonly now: () => number;
  private readonly maxGrants: number;

  constructor(private readonly options: DelegatedOperationGrantOptions<OwnerSource>) {
    this.now = options.now ?? Date.now;
    this.maxGrants = options.maxGrants ?? 128;
    if (!Number.isInteger(this.maxGrants) || this.maxGrants < 1 || this.maxGrants > 4096) {
      throw Error("Invalid delegated-operation grant capacity");
    }
  }

  private remove(grantId: string): boolean {
    const grant = this.grantsById.get(grantId);
    if (!grant) return false;
    this.grantIdsByDigest.delete(grant.credentialDigest);
    return this.grantsById.delete(grantId);
  }

  issue(
    authenticatedOwner: OwnerSource,
    scope: DelegatedOperationScope,
    durationMs: number,
  ): IssuedDelegatedGrant {
    return this.issueBatch(authenticatedOwner, [scope], durationMs)[0]!;
  }

  issueBatch(
    authenticatedOwner: OwnerSource,
    scopes: readonly DelegatedOperationScope[],
    durationMs: number,
  ): IssuedDelegatedGrant[] {
    if (!this.options.isOwnerCurrent(authenticatedOwner))
      throw Error("Current owner approval required");
    if (
      !Number.isInteger(durationMs) ||
      durationMs < 1 ||
      durationMs > MAX_DURATION_MS ||
      !scopes.length ||
      scopes.length > 4 ||
      !scopes.every(validDelegatedOperationScope) ||
      new Set(scopes.map(delegatedOperationScopeKey)).size !== scopes.length
    ) {
      throw Error("Invalid exact delegation scope or duration");
    }
    const now = this.now();
    for (const [id, item] of this.grantsById) {
      if (item.expiresAt <= now) this.remove(id);
    }
    if (this.grantsById.size + scopes.length > this.maxGrants)
      throw Error("Too many active delegated operations");
    const staged = scopes.map((scope) => {
      const credential = randomBytes(32).toString("base64url");
      const grant: StoredGrant = {
        grantId: randomUUID(),
        credentialDigest: digest(credential),
        scope: cloneScope(scope),
        expiresAt: now + durationMs,
      };
      return { grant, credential };
    });
    for (const { grant } of staged) {
      this.grantsById.set(grant.grantId, grant);
      this.grantIdsByDigest.set(grant.credentialDigest, grant.grantId);
    }
    return staged.map(({ grant, credential }) => ({ grant: projectGrant(grant), credential }));
  }

  /** Supply the destination-resolved target and bound subject again just before execution. */
  verify(credential: string, scope: DelegatedOperationScope): DelegatedOperationGrant | null {
    if (
      typeof credential !== "string" ||
      !VALID_CREDENTIAL.test(credential) ||
      !validDelegatedOperationScope(scope)
    )
      return null;
    const id = this.grantIdsByDigest.get(digest(credential));
    const grant = id ? this.grantsById.get(id) : undefined;
    if (!grant) return null;
    if (grant.expiresAt <= this.now()) {
      this.remove(grant.grantId);
      return null;
    }
    return delegatedOperationScopeKey(grant.scope) === delegatedOperationScopeKey(scope)
      ? projectGrant(grant)
      : null;
  }

  revoke(authenticatedOwner: OwnerSource, grantId: string): boolean {
    if (!this.options.isOwnerCurrent(authenticatedOwner))
      throw Error("Current owner approval required");
    return this.remove(grantId);
  }
}
