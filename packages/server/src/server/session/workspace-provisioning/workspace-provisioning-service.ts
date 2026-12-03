import {
  assertOwnerTaskStorageAdmission,
  type OwnerTaskStorageAdmission,
} from "../../owner-task-storage-admission.js";
import { workspaceRoomAncestry } from "../../workspace-lead-association.js";
import type { WorkspaceLeadAssociation, WorkspacePurpose } from "@getpaseo/protocol/messages";
import { DevelopmentReview } from "../../development-review.js";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type { PluginLifecycle } from "../../plugins/lifecycle/index.js";
import { describeHookWorkspace } from "../../plugins/lifecycle/index.js";
import { basename, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ProjectCheckoutLitePayload } from "@getpaseo/protocol/messages";
import type { Logger } from "pino";
import {
  generateWorkspaceId,
  initialWorkspacePlacement,
  reconcileWorkspacePlacement,
} from "../../workspace-registry-model.js";
import {
  createPersistedWorkspaceRecord,
  type PersistedProjectRecord,
  type PersistedWorkspaceRecord,
  type ProjectRegistry,
  type WorkspaceRegistry,
} from "../../workspace-registry.js";
import type { WorkspaceGitService } from "../../workspace-git-service.js";
import type { CreatePaseoWorktreeWorkflowResult } from "../../worktree-session.js";
import { deriveProjectKey } from "../../project-key.js";
import {
  areEquivalentPaths,
  createRealpathAwarePathMatcher,
  getRealpathAwareRelativePath,
} from "../../../utils/path.js";
import type { UntrustedWorkspaceSource } from "../../workspace-automation-gate.js";
import { readPaseoWorktreeMetadata } from "../../../utils/worktree-metadata.js";

export interface ResolveOrCreateWorkspaceIdInput {
  createdWorktree: CreatePaseoWorktreeWorkflowResult | null;
  requestedWorkspaceId?: string;
  cwd: string;
  initialTitle: string | null;
  background?: boolean;
  callerWorkspaceId?: string;
  callerAgentId?: string;
  leadIntent?: { lead: WorkspaceLeadAssociation; purpose: WorkspacePurpose };
  workspacePurpose?: WorkspacePurpose;
}

export interface ImportWorkspaceInput {
  cwd: string;
  requestedWorkspaceId?: string;
}

export interface ImportWorkspaceResult<T> {
  value: T;
  createdWorkspace: PersistedWorkspaceRecord | null;
}

export interface CreateWorktreeWorkspaceInput {
  sourceCwd: string;
  projectId?: string;
  workspaceId?: string;
  repoRoot: string;
  cwd: string;
  worktreeRoot: string;
  branch: string | null;
  baseBranch: string | null;
  title: string | null;
  metadata?: Record<string, JsonValue>;
  expectsInitialAgent?: boolean;
  untrustedSource?: UntrustedWorkspaceSource;
  background?: boolean;
  callerWorkspaceId?: string;
  callerAgentId?: string;
  leadIntent?: { lead: WorkspaceLeadAssociation; purpose: WorkspacePurpose };
  workspacePurpose?: WorkspacePurpose;
}

export interface NativeWorktreeCandidate {
  workspace: PersistedWorkspaceRecord;
  sourceCwd: string;
}

export interface WorkspaceProvisioningService {
  runInImportWorkspace<T>(
    input: ImportWorkspaceInput,
    operation: (workspace: PersistedWorkspaceRecord) => Promise<T>,
  ): Promise<ImportWorkspaceResult<T>>;
  findOrCreateWorkspaceForDirectory(cwd: string): Promise<PersistedWorkspaceRecord>;
  resolveOrCreateWorkspaceIdForCreateAgent(input: ResolveOrCreateWorkspaceIdInput): Promise<string>;
  createWorkspaceForDirectory(
    cwd: string,
    title?: string | null,
    projectId?: string,
    context?: {
      expectsInitialAgent?: boolean;
      workspaceId?: string;
      metadata?: Record<string, JsonValue>;
      background?: boolean;
      callerWorkspaceId?: string;
      callerAgentId?: string;
      leadIntent?: { lead: WorkspaceLeadAssociation; purpose: WorkspacePurpose };
      workspacePurpose?: WorkspacePurpose;
    },
  ): Promise<PersistedWorkspaceRecord>;
  createWorkspaceForWorktree(
    input: CreateWorktreeWorkspaceInput,
  ): Promise<PersistedWorkspaceRecord>;
  prepareOwnerNativeWorktreeCandidate(
    input: CreateWorktreeWorkspaceInput,
    admission: OwnerTaskStorageAdmission,
  ): Promise<NativeWorktreeCandidate>;
  publishOwnerNativeWorktreeCandidate(
    candidate: NativeWorktreeCandidate,
    admission: OwnerTaskStorageAdmission,
  ): Promise<PersistedWorkspaceRecord>;
  prepareOwnedNativeWorktreeCandidate(
    input: CreateWorktreeWorkspaceInput,
  ): Promise<NativeWorktreeCandidate>;
  publishOwnedNativeWorktreeCandidate(
    candidate: NativeWorktreeCandidate,
  ): Promise<PersistedWorkspaceRecord>;
  findOrCreateProjectForDirectory(cwd: string): Promise<PersistedProjectRecord>;
  findRegisteredProjectForWorktree(input: {
    sourceCwd: string;
    projectId?: string;
    repoRoot: string;
  }): Promise<PersistedProjectRecord | null>;
  ensureWorkspaceRecordUnarchived(
    workspace: PersistedWorkspaceRecord,
  ): Promise<PersistedWorkspaceRecord>;
}

export type WorkspaceProvisioningErrorCode = "unknown_project" | "archived_project";

export class WorkspaceProvisioningError extends Error {
  constructor(
    readonly code: WorkspaceProvisioningErrorCode,
    projectId: string,
  ) {
    super(
      code === "unknown_project"
        ? `Unknown project: ${projectId}`
        : `Archived project: ${projectId}`,
    );
    this.name = "WorkspaceProvisioningError";
  }
}

export function createWorkspaceProvisioningService(deps: {
  noteWorkspaceActivity?: (workspaceId: string) => void;
  serverId?: string;
  resolveCallerLead?: (
    agentId: string,
    workspaceId: string,
  ) => Promise<WorkspaceLeadAssociation | undefined>;
  validateLeadIntent?: (
    lead: WorkspaceLeadAssociation,
    purpose: WorkspacePurpose,
  ) => Promise<{ leadAssociation: WorkspaceLeadAssociation; workspacePurpose: WorkspacePurpose }>;
  workspaceRegistry: WorkspaceRegistry;
  projectRegistry: ProjectRegistry;
  workspaceGitService: Pick<WorkspaceGitService, "getCheckout" | "getSnapshot">;
  isDirectory: (path: string) => Promise<boolean>;
  logger: Logger;
  lifecycle?: PluginLifecycle;
  withCheckoutLock?: <T>(root: string, operation: () => Promise<T>) => Promise<T>;
}): WorkspaceProvisioningService {
  const { serverId, workspaceRegistry, projectRegistry, workspaceGitService, logger } = deps;

  /**
   * Placement facts at a workspace directory, or null when there is nothing
   * there to read. A git read answers "not a checkout" for a plain directory
   * and for a directory that is gone, and only the first is evidence that a
   * worktree stopped being one. That answer therefore counts only while the
   * directory is there on both sides of the read, so a worktree removed or
   * unmounted while the read is in flight stays an absence.
   */
  async function observeWorkspaceCheckout(cwd: string): Promise<ProjectCheckoutLitePayload | null> {
    if (!(await deps.isDirectory(cwd))) return null;
    const checkout = await workspaceGitService.getCheckout(cwd);
    if (!checkout.isGit && !(await deps.isDirectory(cwd))) return null;
    return checkout;
  }

  async function runInImportWorkspace<T>(
    input: ImportWorkspaceInput,
    operation: (workspace: PersistedWorkspaceRecord) => Promise<T>,
  ): Promise<ImportWorkspaceResult<T>> {
    if (input.requestedWorkspaceId) {
      const workspace = await workspaceRegistry.get(input.requestedWorkspaceId);
      if (!workspace || workspace.archivedAt) {
        throw new Error(`Workspace not found: ${input.requestedWorkspaceId}`);
      }
      const project = await projectRegistry.get(workspace.projectId);
      if (!project || project.archivedAt) {
        throw new Error(`Project not found: ${workspace.projectId}`);
      }
      if (!createRealpathAwarePathMatcher(workspace.cwd)(input.cwd)) {
        throw new Error(`Import cwd does not match workspace: ${workspace.workspaceId}`);
      }
      return {
        value: await operation(workspace),
        createdWorkspace: null,
      };
    }

    const [projectsBeforeImport, workspacesBeforeImport] = await Promise.all([
      projectRegistry.list(),
      // Import rollback must distinguish restored records from newly allocated workspaces.
      workspaceRegistry.listAll(),
    ]);
    const workspace = await findOrCreateWorkspaceForDirectory(input.cwd);
    const createdWorkspace = workspacesBeforeImport.some(
      (candidate) => candidate.workspaceId === workspace.workspaceId,
    )
      ? null
      : workspace;
    const previousProject =
      projectsBeforeImport.find((project) => project.projectId === workspace.projectId) ?? null;

    try {
      return {
        value: await operation(workspace),
        createdWorkspace,
      };
    } catch (error) {
      if (createdWorkspace) {
        await rollbackFailedImportWorkspace(createdWorkspace, previousProject);
      }
      throw error;
    }
  }

  async function rollbackFailedImportWorkspace(
    workspace: PersistedWorkspaceRecord,
    previousProject: PersistedProjectRecord | null,
  ): Promise<void> {
    try {
      await workspaceRegistry.remove(workspace.workspaceId);
      const projectHasActiveWorkspace = (await workspaceRegistry.listActive()).some(
        (candidate) => candidate.projectId === workspace.projectId && !candidate.archivedAt,
      );
      if (projectHasActiveWorkspace) {
        return;
      }
      if (previousProject?.archivedAt) {
        await projectRegistry.upsert(previousProject);
      } else if (!previousProject) {
        await projectRegistry.remove(workspace.projectId);
      }
    } catch (error) {
      logger.error(
        { err: error, workspaceId: workspace.workspaceId, projectId: workspace.projectId },
        "Failed to restore workspace state after provider import failure",
      );
    }
  }

  async function findOrCreateProjectForDirectory(cwd: string): Promise<PersistedProjectRecord> {
    const rootPath = resolve(cwd);
    const checkout = await workspaceGitService.getCheckout(rootPath);
    const timestamp = new Date().toISOString();
    return projectRegistry.getOrCreateActiveByRoot({
      rootPath,
      kind: checkout.isGit ? "git" : "non_git",
      displayName: basename(rootPath) || rootPath,
      projectKey: deriveProjectKey({
        rootPath,
        remoteUrl: checkout.remoteUrl,
        worktreeRoot: checkout.worktreeRoot,
        mainRepoRoot: checkout.mainRepoRoot,
        serverId,
      }),
      timestamp,
    });
  }

  /**
   * A workspace adopted at a linked Git worktree belongs to the project already registered
   * for its main repository, the same project a Paseo-created worktree of that repository
   * joins. Without a registered main-repo project it falls back to a project at its own root.
   */
  async function findOrCreateProjectForWorkspaceDirectory(
    rootPath: string,
    checkout: ProjectCheckoutLitePayload,
  ): Promise<PersistedProjectRecord> {
    const mainRepoProject = await findActiveMainRepoProject(rootPath, checkout);
    if (mainRepoProject) return refreshProjectKind(mainRepoProject);
    return findOrCreateProjectForDirectory(rootPath);
  }

  async function findActiveMainRepoProject(
    rootPath: string,
    checkout: ProjectCheckoutLitePayload,
  ): Promise<PersistedProjectRecord | null> {
    if (!checkout.isGit || !checkout.mainRepoRoot) return null;
    if (createRealpathAwarePathMatcher(checkout.mainRepoRoot)(checkout.worktreeRoot)) return null;
    const selectedPath = getRealpathAwareRelativePath(checkout.worktreeRoot, rootPath);
    if (selectedPath === null) return null;
    // Git reports the main repository by its real path; registered roots keep their spelling.
    const isMainRepoProjectRoot = createRealpathAwarePathMatcher(
      resolve(checkout.mainRepoRoot, selectedPath),
    );
    const [project] = (await projectRegistry.list())
      .filter((candidate) => !candidate.archivedAt && isMainRepoProjectRoot(candidate.rootPath))
      .sort(
        (left, right) =>
          Date.parse(left.createdAt) - Date.parse(right.createdAt) ||
          left.projectId.localeCompare(right.projectId),
      );
    return project ?? null;
  }

  async function requireActiveProject(projectId: string): Promise<PersistedProjectRecord> {
    const project = await projectRegistry.get(projectId);
    if (!project) throw new WorkspaceProvisioningError("unknown_project", projectId);
    if (project.archivedAt) throw new WorkspaceProvisioningError("archived_project", projectId);
    return project;
  }

  async function resolveCreationMetadata(input?: {
    workspaceId?: string;
    background?: boolean;
    callerWorkspaceId?: string;
    callerAgentId?: string;
    leadIntent?: { lead: WorkspaceLeadAssociation; purpose: WorkspacePurpose };
    workspacePurpose?: WorkspacePurpose;
  }): Promise<{
    background: boolean;
    parentWorkspaceId?: string;
    creatorAgent?: { serverId: string; agentId: string };
    leadAssociation?: WorkspaceLeadAssociation;
    workspacePurpose?: WorkspacePurpose;
  }> {
    if (!input?.callerWorkspaceId)
      return {
        background: input?.background ?? false,
        ...(input?.workspacePurpose ? { workspacePurpose: input.workspacePurpose } : {}),
      };
    if (input.workspaceId === input.callerWorkspaceId) {
      throw new Error("A workspace cannot be its own parent");
    }
    deps.noteWorkspaceActivity?.(input.callerWorkspaceId);
    const callerWorkspace = await workspaceRegistry.get(input.callerWorkspaceId);
    if (!callerWorkspace) throw new Error(`Caller workspace ${input.callerWorkspaceId} not found`);
    const declared = input.leadIntent;
    if (declared && callerWorkspace.workspaceId !== declared.lead.roomWorkspaceId)
      workspaceRoomAncestry(
        new Map((await workspaceRegistry.listAll()).map((r) => [r.workspaceId, r])),
        callerWorkspace.workspaceId,
        declared.lead.roomWorkspaceId,
      );

    let intent: {
      leadAssociation?: WorkspaceLeadAssociation;
      workspacePurpose?: WorkspacePurpose;
    } = {};
    if (declared) {
      if (!deps.validateLeadIntent) throw new Error("Host cannot validate lead intent");
      intent = await deps.validateLeadIntent(declared.lead, declared.purpose);
    } else if (input.callerAgentId && deps.resolveCallerLead) {
      intent = {
        leadAssociation: await deps.resolveCallerLead(
          input.callerAgentId,
          callerWorkspace.workspaceId,
        ),
      };
    }
    return {
      ...intent,
      ...(input.workspacePurpose ? { workspacePurpose: input.workspacePurpose } : {}),
      background: input.background ?? callerWorkspace.background,
      parentWorkspaceId: callerWorkspace.workspaceId,
      ...(input.callerAgentId && deps.serverId
        ? { creatorAgent: { serverId: deps.serverId, agentId: input.callerAgentId } }
        : {}),
    };
  }

  async function createWorkspaceForDirectory(
    cwd: string,
    title?: string | null,
    projectId?: string,
    context?: {
      expectsInitialAgent?: boolean;
      workspaceId?: string;
      metadata?: Record<string, JsonValue>;
      background?: boolean;
      callerWorkspaceId?: string;
      callerAgentId?: string;
      leadIntent?: { lead: WorkspaceLeadAssociation; purpose: WorkspacePurpose };
      workspacePurpose?: WorkspacePurpose;
    },
  ): Promise<PersistedWorkspaceRecord> {
    const normalizedCwd = resolve(cwd);
    const checkout = await workspaceGitService.getCheckout(normalizedCwd);
    const project = projectId
      ? await refreshProjectKind(await requireActiveProject(projectId), normalizedCwd, checkout)
      : // COMPAT(workspaceCreateMissingProjectId): added in v0.1.107, remove after 2027-01-15.
        await findOrCreateProjectForWorkspaceDirectory(normalizedCwd, checkout);
    const create = async () => {
      const baseMetadata =
        checkout.isGit && checkout.isPaseoOwnedWorktree
          ? await readPaseoWorktreeMetadata(checkout.worktreeRoot ?? normalizedCwd)
          : null;
      const timestamp = new Date().toISOString();
      const workspace = createPersistedWorkspaceRecord({
        workspaceId: context?.workspaceId ?? generateWorkspaceId(),
        projectId: project.projectId,
        ...initialWorkspacePlacement({ source: "checkout", cwd: normalizedCwd, checkout }),
        baseBranch: baseMetadata?.baseRef ?? baseMetadata?.baseRefName ?? null,
        title: title?.trim() || null,
        metadata: context?.metadata,
        createdAt: timestamp,
        updatedAt: timestamp,
        ...(await resolveCreationMetadata(context)),
      });
      await workspaceRegistry.upsert(workspace, {
        expectsInitialAgent: context?.expectsInitialAgent,
      });
      if (workspace.isPaseoOwnedWorktree)
        await new DevelopmentReview(workspaceRegistry).recordDelegation(workspace.workspaceId);
      emitWorkspaceCreated(workspace);
      return workspace;
    };
    return deps.withCheckoutLock && checkout.isGit && checkout.isPaseoOwnedWorktree
      ? deps.withCheckoutLock(checkout.worktreeRoot ?? normalizedCwd, create)
      : create();
  }

  async function buildWorktreeCandidate(
    input: CreateWorktreeWorkspaceInput,
    project: PersistedProjectRecord,
  ) {
    const sourceCwd = resolve(input.sourceCwd);
    const repoRoot = resolve(input.repoRoot);
    const cwd = resolve(input.cwd);
    const worktreeRoot = resolve(input.worktreeRoot);
    const timestamp = new Date().toISOString();
    const workspace = createPersistedWorkspaceRecord({
      workspaceId: input.workspaceId ?? generateWorkspaceId(),
      projectId: project.projectId,
      ...initialWorkspacePlacement({
        source: "created_worktree",
        cwd,
        worktreeRoot,
        branch: input.branch,
        baseBranch: input.baseBranch,
        mainRepoRoot: repoRoot,
      }),
      title: input.title,
      metadata: input.metadata,
      createdAt: timestamp,
      updatedAt: timestamp,
      ...(input.untrustedSource ? { untrustedSource: input.untrustedSource } : {}),
      ...(await resolveCreationMetadata(input)),
    });
    return { workspace, sourceCwd };
  }

  async function completeWorktreePublication(
    workspace: PersistedWorkspaceRecord,
    sourceCwd: string,
  ) {
    await new DevelopmentReview(workspaceRegistry).recordDelegation(
      workspace.workspaceId,
      sourceCwd,
    );
    emitWorkspaceCreated(workspace);
    return workspace;
  }

  async function createWorkspaceForWorktree(
    input: CreateWorktreeWorkspaceInput,
  ): Promise<PersistedWorkspaceRecord> {
    const project = await resolveSourceProjectForWorktree({
      sourceCwd: resolve(input.sourceCwd),
      projectId: input.projectId,
      repoRoot: resolve(input.repoRoot),
    });
    const { workspace, sourceCwd } = await buildWorktreeCandidate(input, project);
    await workspaceRegistry.upsert(workspace, { expectsInitialAgent: input.expectsInitialAgent });
    return completeWorktreePublication(workspace, sourceCwd);
  }

  async function assertScopedNativeCaller(callerWorkspaceId: string, projectId: string) {
    const caller = await workspaceRegistry.get(callerWorkspaceId);
    if (!caller || caller.archivedAt || caller.untrustedSource || caller.projectId !== projectId)
      throw Error("The native task’s active caller workspace must belong to the same Git project");
  }

  async function prepareOwnedNativeWorktreeCandidate(
    input: CreateWorktreeWorkspaceInput,
  ): Promise<NativeWorktreeCandidate> {
    if (
      !input.workspaceId ||
      !input.projectId ||
      !input.callerWorkspaceId ||
      !input.callerAgentId ||
      !input.branch ||
      input.branch === "main" ||
      input.workspacePurpose !== "task" ||
      input.untrustedSource ||
      input.cwd !== input.worktreeRoot
    )
      throw Error(
        "Native worktree enrollment requires an explicit owned branch, caller, project and workspace",
      );
    await assertScopedNativeCaller(input.callerWorkspaceId, input.projectId);
    const project = await requireActiveProject(input.projectId);
    if (project.kind !== "git" || project.rootPath !== input.repoRoot)
      throw Error("Native worktree enrollment does not match the exact registered Git project");
    const result = await buildWorktreeCandidate(input, project);
    if (
      result.workspace.creatorAgent?.agentId !== input.callerAgentId ||
      result.workspace.creatorAgent?.serverId !== deps.serverId ||
      result.workspace.parentWorkspaceId !== input.callerWorkspaceId
    )
      throw Error("Native worktree creator/parent identity is unavailable");
    return result;
  }

  async function prepareOwnerNativeWorktreeCandidate(
    input: CreateWorktreeWorkspaceInput,
    admission: OwnerTaskStorageAdmission,
  ): Promise<NativeWorktreeCandidate> {
    const { workspaceId, projectId, repoRoot, cwd, worktreeRoot, branch } = input;
    if (
      !workspaceId ||
      !projectId ||
      !branch ||
      branch === "main" ||
      cwd !== worktreeRoot ||
      input.callerAgentId ||
      input.callerWorkspaceId ||
      input.leadIntent ||
      input.background ||
      input.untrustedSource
    ) {
      throw Error(
        "Owner enrollment requires an exact new foreground worktree without agent provenance",
      );
    }
    const current = () => assertOwnerTaskStorageAdmission(admission, projectId, workspaceId);
    current();
    const project = await requireActiveProject(projectId);
    if (project.kind !== "git" || project.rootPath !== repoRoot)
      throw Error("Owner enrollment does not match the exact registered Git project");
    const candidate = await buildWorktreeCandidate({ ...input, workspacePurpose: "task" }, project);
    current();
    return candidate;
  }

  async function publishOwnerNativeWorktreeCandidate(
    candidate: NativeWorktreeCandidate,
    admission: OwnerTaskStorageAdmission,
  ) {
    const { workspaceId, projectId } = candidate.workspace;
    const current = () => assertOwnerTaskStorageAdmission(admission, projectId, workspaceId);
    current();
    const stored = await workspaceRegistry.get(workspaceId);
    if (
      !stored ||
      stored.externalOwnerTaskOrigin?.hostId !== deps.serverId ||
      stored.externalOwnerTaskOrigin?.kind !== "authenticated-owner" ||
      !stored.externalTaskPlacement ||
      !stored.externalDependencyDonor
    ) {
      throw Error("Verified owner adoption has not committed the exact external workspace");
    }
    const {
      externalOwnerTaskOrigin: _origin,
      externalTaskPlacement,
      externalDependencyDonor: _donor,
      ...identity
    } = stored;
    if (
      !isDeepStrictEqual(identity, candidate.workspace) ||
      externalTaskPlacement.worktreeRoot !== stored.worktreeRoot
    ) {
      throw Error("Committed owner worktree does not match its native reservation");
    }
    current();
    return completeWorktreePublication(stored, candidate.sourceCwd);
  }

  /** Run normal lifecycle publication only after native journal adoption has
   * actually committed the exact candidate. A registry-free or different task
   * must not emit a workspace-created event or record delegation. */
  async function publishOwnedNativeWorktreeCandidate(candidate: NativeWorktreeCandidate) {
    const stored = await workspaceRegistry.get(candidate.workspace.workspaceId);
    if (!stored?.externalTaskPlacement || !stored.externalDependencyDonor)
      throw Error("Verified external adoption has not committed this native workspace");
    const { externalTaskPlacement, externalDependencyDonor: _donor, ...identity } = stored;
    if (
      !isDeepStrictEqual(identity, candidate.workspace) ||
      externalTaskPlacement.worktreeRoot !== stored.worktreeRoot
    )
      throw Error("Committed external workspace does not match the exact native reservation");
    return completeWorktreePublication(stored, candidate.sourceCwd);
  }

  function emitWorkspaceCreated(workspace: PersistedWorkspaceRecord): void {
    deps.lifecycle?.emit("workspace.create.after", {
      workspace: describeHookWorkspace(workspace),
    });
  }

  async function findAssignedProjectForWorktree(input: {
    sourceCwd: string;
    projectId?: string;
    repoRoot: string;
  }): Promise<PersistedProjectRecord | null> {
    if (input.projectId) return requireActiveProject(input.projectId);

    const workspaces = await workspaceRegistry.listActive();
    const sourceWorkspace =
      workspaces.find(
        (workspace) => !workspace.archivedAt && areEquivalentPaths(workspace.cwd, input.sourceCwd),
      ) ??
      workspaces.find(
        (workspace) => !workspace.archivedAt && areEquivalentPaths(workspace.cwd, input.repoRoot),
      );
    if (sourceWorkspace) {
      const project = await projectRegistry.get(sourceWorkspace.projectId);
      if (project) return project;
      // COMPAT(worktreeMissingSourceProject): added in v0.1.107, remove after 2027-01-15.
      // Orphaned legacy workspace FKs fall through to exact-root allocation.
    }

    return null;
  }

  async function findRegisteredProjectForWorktree(
    input: Parameters<typeof findAssignedProjectForWorktree>[0],
  ): Promise<PersistedProjectRecord | null> {
    const assigned = await findAssignedProjectForWorktree(input);
    if (assigned) return assigned;
    // Match getOrCreateActiveByRoot's selection without creating or refreshing a project.
    const [active] = (await projectRegistry.list())
      .filter(
        (project) => !project.archivedAt && areEquivalentPaths(project.rootPath, input.repoRoot),
      )
      .sort(
        (left, right) =>
          Date.parse(left.createdAt) - Date.parse(right.createdAt) ||
          left.projectId.localeCompare(right.projectId),
      );
    return active ?? null;
  }

  async function resolveSourceProjectForWorktree(input: {
    sourceCwd: string;
    projectId?: string;
    repoRoot: string;
  }): Promise<PersistedProjectRecord> {
    const registered = await findAssignedProjectForWorktree(input);
    if (registered) return refreshProjectKind(registered);
    const checkout = await workspaceGitService.getCheckout(input.repoRoot);
    const project = await projectRegistry.getOrCreateActiveByRoot({
      rootPath: input.repoRoot,
      kind: "git",
      displayName: basename(input.repoRoot) || input.repoRoot,
      projectKey: deriveProjectKey({
        rootPath: input.repoRoot,
        remoteUrl: checkout.remoteUrl,
        worktreeRoot: checkout.worktreeRoot,
        mainRepoRoot: checkout.mainRepoRoot,
        serverId,
      }),
      timestamp: new Date().toISOString(),
    });
    return refreshProjectKind(project);
  }

  async function findOrCreateWorkspaceForDirectory(cwd: string): Promise<PersistedWorkspaceRecord> {
    const normalizedCwd = resolve(cwd);
    // Path-based discovery selects public work; explicit-ID recovery bypasses this selector.
    // Opening a directory explicitly recovers an archived workspace at that path.
    const workspaces = (await workspaceRegistry.listAll())
      .filter(
        (workspace) => !workspace.background && areEquivalentPaths(workspace.cwd, normalizedCwd),
      )
      .sort(
        (left, right) =>
          Date.parse(left.createdAt) - Date.parse(right.createdAt) ||
          left.workspaceId.localeCompare(right.workspaceId),
      );
    const active = workspaces.find((workspace) => !workspace.archivedAt);
    if (active) return refreshWorkspaceRecord(active);
    const archived = workspaces.find((workspace) => workspace.archivedAt);
    if (archived) {
      const project = await projectRegistry.get(archived.projectId);
      if (project && !project.archivedAt) return ensureWorkspaceRecordUnarchived(archived);
    }
    return createWorkspaceForDirectory(normalizedCwd);
  }

  async function resolveOrCreateWorkspaceIdForCreateAgent(
    input: ResolveOrCreateWorkspaceIdInput,
  ): Promise<string> {
    if (input.createdWorktree) return input.createdWorktree.workspace.workspaceId;
    if (input.requestedWorkspaceId) return input.requestedWorkspaceId;
    return (
      await createWorkspaceForDirectory(input.cwd, input.initialTitle, undefined, {
        expectsInitialAgent: true,
        workspacePurpose: input.workspacePurpose ?? "task",
        leadIntent: input.leadIntent,
        background: input.background,
        callerWorkspaceId: input.callerWorkspaceId,
        callerAgentId: input.callerAgentId,
      })
    ).workspaceId;
  }

  async function resolveRestoredAutoArchiveChangeRequestUrl(
    workspace: PersistedWorkspaceRecord,
  ): Promise<string | null> {
    if (!workspace.archivedAt) {
      return workspace.autoArchivedChangeRequestUrl;
    }
    const snapshot = await workspaceGitService.getSnapshot(workspace.cwd, {
      force: true,
      includeForge: true,
      reason: "workspace-restore-auto-archive-latch",
    });
    return snapshot.forge.pullRequest?.isMerged
      ? snapshot.forge.pullRequest.url
      : workspace.autoArchivedChangeRequestUrl;
  }

  async function ensureWorkspaceRecordUnarchived(
    workspace: PersistedWorkspaceRecord,
  ): Promise<PersistedWorkspaceRecord> {
    if (workspace.externalOwnerTaskOrigin && workspace.archivedAt)
      throw Error("Unpark this external workspace through its exact Paseo storage action.");
    const project = await projectRegistry.get(workspace.projectId);
    if (!project) throw new Error(`Unknown project: ${workspace.projectId}`);
    const timestamp = new Date().toISOString();
    const checkout =
      workspace.archivedAt || project.archivedAt
        ? await observeWorkspaceCheckout(workspace.cwd)
        : null;
    const autoArchivedChangeRequestUrl =
      await resolveRestoredAutoArchiveChangeRequestUrl(workspace);
    let next: PersistedWorkspaceRecord | null = null;
    if (workspace.archivedAt) {
      const placementUpdate = reconcileWorkspacePlacement({
        workspace,
        checkout,
        updatedAt: timestamp,
      });
      next = {
        ...(placementUpdate?.workspace ?? workspace),
        archivedAt: null,
        autoArchivedChangeRequestUrl,
        updatedAt: timestamp,
      };
    }
    if (project.archivedAt || workspace.archivedAt) {
      const projectCheckout =
        checkout && areEquivalentPaths(project.rootPath, workspace.cwd)
          ? checkout
          : await workspaceGitService.getCheckout(project.rootPath);
      const kind = projectCheckout.isGit ? "git" : "non_git";
      const projectKey = deriveProjectKey({
        rootPath: project.rootPath,
        remoteUrl: projectCheckout.remoteUrl,
        worktreeRoot: projectCheckout.worktreeRoot,
        mainRepoRoot: projectCheckout.mainRepoRoot,
        serverId,
      });
      if (project.archivedAt || project.kind !== kind || project.projectKey !== projectKey) {
        await projectRegistry.upsert({
          ...project,
          kind,
          projectKey,
          archivedAt: null,
          updatedAt: timestamp,
        });
      }
    }
    if (!next) return workspace;
    await workspaceRegistry.upsert(next);
    return next;
  }

  async function refreshWorkspaceRecord(
    workspace: PersistedWorkspaceRecord,
  ): Promise<PersistedWorkspaceRecord> {
    const checkout = await observeWorkspaceCheckout(workspace.cwd);
    const project = await projectRegistry.get(workspace.projectId);
    if (project && !project.archivedAt) {
      await refreshProjectKind(project, workspace.cwd, checkout ?? undefined);
    }
    const update = reconcileWorkspacePlacement({
      workspace,
      checkout,
      updatedAt: new Date().toISOString(),
    });
    if (!update) return workspace;
    await workspaceRegistry.upsert(update.workspace);
    return update.workspace;
  }

  async function refreshProjectKind(
    project: PersistedProjectRecord,
    workspaceCwd?: string,
    workspaceCheckout?: Awaited<ReturnType<WorkspaceGitService["getCheckout"]>>,
  ): Promise<PersistedProjectRecord> {
    const projectCheckout =
      workspaceCwd && workspaceCheckout && areEquivalentPaths(project.rootPath, workspaceCwd)
        ? workspaceCheckout
        : await workspaceGitService.getCheckout(project.rootPath);
    const kind: PersistedProjectRecord["kind"] = projectCheckout.isGit ? "git" : "non_git";
    const projectKey = deriveProjectKey({
      rootPath: project.rootPath,
      remoteUrl: projectCheckout.remoteUrl,
      worktreeRoot: projectCheckout.worktreeRoot,
      mainRepoRoot: projectCheckout.mainRepoRoot,
      serverId,
    });
    if (project.kind === kind && project.projectKey === projectKey) return project;
    const refreshed = {
      ...project,
      kind,
      projectKey,
      updatedAt: new Date().toISOString(),
    };
    await projectRegistry.upsert(refreshed);
    return refreshed;
  }

  return {
    runInImportWorkspace,
    findOrCreateWorkspaceForDirectory,
    resolveOrCreateWorkspaceIdForCreateAgent,
    createWorkspaceForDirectory,
    createWorkspaceForWorktree,
    prepareOwnerNativeWorktreeCandidate,
    publishOwnerNativeWorktreeCandidate,
    prepareOwnedNativeWorktreeCandidate,
    publishOwnedNativeWorktreeCandidate,
    findOrCreateProjectForDirectory,
    findRegisteredProjectForWorktree,
    ensureWorkspaceRecordUnarchived,
  };
}
