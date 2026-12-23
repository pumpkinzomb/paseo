import { DelegatedOperationCustody } from "./delegated-operation-custody.js";
import {
  DelegatedOperationGrants,
  delegatedOperationScopeKey,
  validDelegatedOperationScope,
  workspaceTaskScopes,
  type IssuedDelegatedGrant,
  type DelegatedOperationAction,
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
  readonly captureWorkspaceTarget?: (scope: DelegatedOperationScope) => Promise<string>;
  readonly allowsManagement?: (projectId: string) => boolean;
  readonly registeredLead: (agentId: string) => Promise<boolean>;
}

/**
 * Shared per-daemon control, wired only into authenticated owner transport for issue, adopt and
 * revoke, and authenticated server/agent handlers for execution. It does not bypass destination
 * policy, trust, read/write limits, busy checks, merge evidence or the existing daemon protocol.
 */
export class OwnerDelegatedOperationControl<OwnerSource, AgentBinding> {
  private readonly authority: DelegatedOperationGrants<OwnerSource>;
  private readonly workspacePins = new Map<string, { pin: string; expiresAt: number }>();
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
      scope.action === "workspace.task.observe" ||
      scope.target.destinationServerId !== this.options.serverId ||
      !(await this.options.registeredTarget(scope.target))
    )
      throw Error("Delegation target is not an exact registered destination resource");
    const needsPin =
      scope.action.startsWith("workspace.files.") || scope.action === "workspace.script.start";
    const pin = needsPin ? await this.options.captureWorkspaceTarget?.(scope) : undefined;
    if (needsPin && !pin) throw Error("The selected workspace operation cannot be pinned.");
    const issued = this.authority.issue(owner, scope, durationMs);
    for (const [id, item] of this.workspacePins) {
      if (item.expiresAt <= Date.now()) this.workspacePins.delete(id);
    }
    if (pin)
      this.workspacePins.set(issued.grant.grantId, { pin, expiresAt: issued.grant.expiresAt });
    return issued;
  }

  async issueWorkspaceTask(
    owner: OwnerSource,
    readScope: DelegatedOperationScope,
    scriptName: string | undefined,
    durationMs: number,
    taskObservation = false,
  ) {
    this.assertOwner(owner);
    const scopes = workspaceTaskScopes(readScope, scriptName, taskObservation);
    if (
      readScope.target.destinationServerId !== this.options.serverId ||
      !(await this.options.registeredTarget(readScope.target))
    )
      throw Error("Delegation target is not an exact registered destination resource");
    const capture = this.options.captureWorkspaceTarget;
    if (!capture) throw Error("The selected workspace operation cannot be pinned.");
    const rootPin = await capture(readScope);
    const scriptScope = scopes.find(({ action }) => action === "workspace.script.start");
    const scriptPin = scriptScope ? await capture(scriptScope) : undefined;
    if (
      !rootPin ||
      (scriptScope && (!scriptPin || JSON.parse(scriptPin)[0] !== rootPin)) ||
      (await capture(readScope)) !== rootPin
    )
      throw Error("The selected task workspace changed during approval.");
    const issued = this.authority.issueBatch(owner, scopes, durationMs);
    for (const [id, item] of this.workspacePins) {
      if (item.expiresAt <= Date.now()) this.workspacePins.delete(id);
    }
    for (const { grant } of issued) {
      this.workspacePins.set(grant.grantId, {
        pin: grant.scope.action === "workspace.script.start" ? scriptPin! : rootPin,
        expiresAt: grant.expiresAt,
      });
    }
    return { grants: issued };
  }

  async adoptWorkspaceTask(
    owner: OwnerSource,
    readScope: DelegatedOperationScope,
    scriptName: string | undefined,
    issued: readonly IssuedDelegatedGrant[],
    taskObservation = false,
  ) {
    this.assertOwner(owner);
    const expected = workspaceTaskScopes(readScope, scriptName, taskObservation);
    const expiresAt = issued[0]?.grant.expiresAt;
    if (
      issued.length !== expected.length ||
      new Set(issued.map(({ grant }) => grant.grantId)).size !== issued.length ||
      new Set(issued.map(({ credential }) => credential)).size !== issued.length ||
      !issued.every(
        ({ grant }, index) =>
          delegatedOperationScopeKey(grant.scope) ===
            delegatedOperationScopeKey(expected[index]!) && grant.expiresAt === expiresAt,
      ) ||
      readScope.subject.originServerId !== this.options.serverId ||
      !(await this.options.registeredLead(readScope.subject.originAgentId))
    )
      throw Error("The destination did not confirm the exact task scope.");
    this.custody.adoptBatch(owner, issued);
    return { expiresAt: expiresAt! };
  }

  async adopt(owner: OwnerSource, grant: DelegatedOperationGrant, credential: string) {
    this.assertOwner(owner);
    if (
      !validDelegatedOperationScope(grant.scope) ||
      grant.scope.action === "workspace.task.observe" ||
      grant.scope.subject.originServerId !== this.options.serverId ||
      !(await this.options.registeredLead(grant.scope.subject.originAgentId))
    )
      throw Error("Delegated Lead is not registered on this origin host");
    this.custody.adopt(owner, grant, credential);
    return { grantId: grant.grantId, expiresAt: grant.expiresAt };
  }

  revoke(owner: OwnerSource, grantId: string): boolean {
    const removed = this.authority.revoke(owner, grantId);
    if (removed) this.workspacePins.delete(grantId);
    return removed;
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

  permitsManagement(projectId: string) {
    return this.options.allowsManagement?.(projectId) === true;
  }

  async pinManagedWorkspace(
    scope: DelegatedOperationScope,
    action: "workspace.files.edit" | "workspace.script.start" | "workspace.task.observe",
  ) {
    if (
      scope.action !== action ||
      scope.target.destinationServerId !== this.options.serverId ||
      !validDelegatedOperationScope(scope) ||
      !this.permitsManagement(scope.target.projectId) ||
      !(await this.options.registeredTarget(scope.target))
    )
      throw Error("Managed workspace target is not available on this host.");
    const pin = await this.options.captureWorkspaceTarget?.(scope);
    if (!pin) throw Error("Cannot verify the registered workspace.");
    return pin;
  }

  workspaceGrantPin(
    credential: string,
    scope: DelegatedOperationScope,
    expectedAction: DelegatedOperationAction,
  ): string | null {
    if (
      scope.action !== expectedAction ||
      scope.target.destinationServerId !== this.options.serverId
    )
      return null;
    const grant = this.authority.verify(credential, scope);
    return (grant && this.workspacePins.get(grant.grantId)?.pin) || null;
  }

  /**
   * A task-observation grant proves the exact workspace, never message acceptance.
   * Callers must separately verify the admitted remote relationship and bind actual dispatch.
   */
  async verifyRemoteWorkspaceTask(
    credential: string,
    scope: DelegatedOperationScope,
    assertProtectedRouteCurrent: () => void,
  ): Promise<boolean> {
    assertProtectedRouteCurrent();
    const pin = this.workspaceGrantPin(credential, scope, "workspace.task.observe");
    if (!pin || !(await this.options.registeredTarget(scope.target))) return false;
    const currentPin = await this.options.captureWorkspaceTarget?.({
      ...scope,
      action: "workspace.files.read",
    });
    assertProtectedRouteCurrent();
    return Boolean(
      pin === currentPin &&
      pin === this.workspaceGrantPin(credential, scope, "workspace.task.observe"),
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
