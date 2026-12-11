import { DelegatedOperationCustody } from "./delegated-operation-custody.js";
import {
  DelegatedOperationGrants,
  validDelegatedOperationScope,
  type DelegatedOperationGrant,
  type DelegatedOperationScope,
  type DelegatedOperationTarget,
} from "./delegated-operation-grants.js";

interface OwnerDelegatedOperationControlOptions<OwnerSource, AgentBinding> {
  readonly serverId: string;
  /** A currently attached, credential-verified native owner, not an "owner" default role. */
  readonly verifiedOwner: (source: OwnerSource) => boolean;
  readonly boundAgentId: (caller: AgentBinding) => string | null;
  /** Destination resolves the exact registered handle itself, never an input filesystem path. */
  readonly registeredTarget: (target: DelegatedOperationTarget) => Promise<boolean>;
  readonly registeredLead: (agentId: string) => Promise<boolean>;
}

/**
 * Shared per-daemon control, wired only into authenticated owner transport for issue, adopt and
 * revoke, and authenticated server/agent handlers for execution. It does not bypass destination
 * policy, trust, read/write limits, busy checks, merge evidence or the existing daemon protocol.
 */
export class OwnerDelegatedOperationControl<OwnerSource, AgentBinding> {
  private readonly authority: DelegatedOperationGrants<OwnerSource>;
  private readonly custody: DelegatedOperationCustody<OwnerSource, AgentBinding>;

  constructor(
    private readonly options: OwnerDelegatedOperationControlOptions<OwnerSource, AgentBinding>,
  ) {
    this.authority = new DelegatedOperationGrants({ isOwnerCurrent: options.verifiedOwner });
    this.custody = new DelegatedOperationCustody(options);
  }

  private assertOwner(owner: OwnerSource) {
    if (!this.options.verifiedOwner(owner)) throw Error("Current authenticated owner required");
  }

  async issue(owner: OwnerSource, scope: DelegatedOperationScope, durationMs: number) {
    this.assertOwner(owner);
    if (
      !validDelegatedOperationScope(scope) ||
      scope.target.destinationServerId !== this.options.serverId ||
      !(await this.options.registeredTarget(scope.target))
    )
      throw Error("Delegation target is not an exact registered destination resource");
    return this.authority.issue(owner, scope, durationMs);
  }

  async adopt(owner: OwnerSource, grant: DelegatedOperationGrant, credential: string) {
    this.assertOwner(owner);
    if (
      !validDelegatedOperationScope(grant.scope) ||
      grant.scope.subject.originServerId !== this.options.serverId ||
      !(await this.options.registeredLead(grant.scope.subject.originAgentId))
    )
      throw Error("Delegated Lead is not registered on this origin host");
    this.custody.adopt(owner, grant, credential);
    return { grantId: grant.grantId, expiresAt: grant.expiresAt };
  }

  revoke(owner: OwnerSource, grantId: string): boolean {
    return this.authority.revoke(owner, grantId);
  }

  forget(owner: OwnerSource, grantId: string): boolean {
    return this.custody.forget(owner, grantId);
  }

  permits(credential: string, resolvedScope: DelegatedOperationScope): boolean {
    return (
      resolvedScope.target.destinationServerId === this.options.serverId &&
      !!this.authority.verify(credential, resolvedScope)
    );
  }

  runForBoundAgent<T>(
    caller: AgentBinding,
    operation: Pick<DelegatedOperationScope, "action" | "target">,
    sendToAuthorizedDestination: (credential: string, scope: DelegatedOperationScope) => Promise<T>,
  ) {
    return this.custody.runWithCredential(caller, operation, sendToAuthorizedDestination);
  }
}
