import { lstat, realpath, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { createRealpathAwarePathMatcher } from "../utils/path.js";
import { deriveProjectKey } from "./project-key.js";
import type { WorkspaceRegistry, ProjectRegistry } from "./workspace-registry.js";
import type { AgentStorage } from "./agent/agent-storage.js";

// Serialize reassignments between socket sessions on the same daemon.
const reassignmentLanes = new WeakMap<WorkspaceRegistry, Promise<void>>();

export async function reassignWorkspaceFolder(input: {
  workspaces: WorkspaceRegistry;
  projects: ProjectRegistry;
  agents: Pick<AgentStorage, "listByWorkspace" | "upsert">;
  hasLiveAgent: (id: string) => boolean;
  stillAllowed?: () => boolean;
  hasTerminal: (cwd: string) => Promise<boolean>;
  serverId: string | undefined;
  workspaceId: string;
  expectedCwd: string;
  directory: string;
}): Promise<string> {
  const previous = reassignmentLanes.get(input.workspaces) ?? Promise.resolve();
  const operation = previous.then(() => reassign(input));
  const lane = operation.then(
    () => undefined,
    () => undefined,
  );
  reassignmentLanes.set(input.workspaces, lane);
  try {
    return await operation;
  } finally {
    if (reassignmentLanes.get(input.workspaces) === lane)
      reassignmentLanes.delete(input.workspaces);
  }
}

async function reassign(input: Parameters<typeof reassignWorkspaceFolder>[0]): Promise<string> {
  const { workspaces, projects, agents, workspaceId, expectedCwd, directory } = input;
  const allowed = () => {
    if (input.stillAllowed?.() === false)
      throw new Error("Workspace folder change no longer permitted.");
  };
  allowed();
  async function resolveUnsharedProject() {
    const workspace = await workspaces.get(workspaceId);
    if (!workspace || workspace.archivedAt || workspace.cwd !== expectedCwd) {
      throw new Error("This workspace changed. Reopen Files before choosing a folder.");
    }
    if (
      workspace.kind !== "directory" ||
      workspace.worktreeRoot ||
      workspace.parentWorkspaceId ||
      workspace.workspacePurpose ||
      workspace.managedDependencyPreparation ||
      workspace.externalTaskPlacement ||
      workspace.leadAssociation
    ) {
      throw new Error(
        "This workspace has Git or other path bindings that cannot safely be reassigned.",
      );
    }
    const project = workspace.projectId ? await projects.get(workspace.projectId) : null;
    const allWorkspaces = await workspaces.listAll();
    if (
      !project ||
      project.archivedAt ||
      project.kind !== "non_git" ||
      project.rootPath !== expectedCwd ||
      project.projectStorageLocations ||
      allWorkspaces.some(
        (item) => item.projectId === project.projectId && item.workspaceId !== workspaceId,
      )
    ) {
      throw new Error(
        "This project shares its working folder with other workspaces or storage settings.",
      );
    }
    return { project, allWorkspaces };
  }
  const { project, allWorkspaces } = await resolveUnsharedProject();
  await stat(expectedCwd).then(
    (entry) => {
      if (entry.isDirectory()) {
        throw new Error("The old working folder still exists. Retry opening it instead.");
      }
      return undefined;
    },
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    },
  );
  if (!isAbsolute(directory)) throw new Error("Choose an absolute folder path on this host.");
  const next = await realpath(directory);
  if (!(await stat(next)).isDirectory()) throw new Error("Choose an existing folder on this host.");
  const isSameDirectory = createRealpathAwarePathMatcher(next);
  if (
    (await projects.list()).some((item) => isSameDirectory(item.rootPath)) ||
    allWorkspaces.some((item) => isSameDirectory(item.cwd))
  ) {
    throw new Error("That folder is already registered to another project or workspace.");
  }
  async function checkGitAncestry() {
    // Directory projects must not quietly become Git checkouts (including nested paths).
    let candidate = next;
    while (true) {
      const hasGitMetadata = await lstat(resolve(candidate, ".git")).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return false;
        },
      );
      if (hasGitMetadata) throw new Error("Choose a folder that is not inside a Git checkout.");
      const parent = resolve(candidate, "..");
      if (parent === candidate) break;
      candidate = parent;
    }
  }
  await checkGitAncestry();
  const records = await agents.listByWorkspace(workspaceId);
  if (
    (await input.hasTerminal(expectedCwd)) ||
    records.some(
      (record) =>
        input.hasLiveAgent(record.id) ||
        record.lastStatus === "running" ||
        record.lastStatus === "initializing" ||
        record.resumeOnStartup ||
        record.resumeOnStartupForUpdate ||
        record.resumeOnStartupUpdateDigest,
    )
  ) {
    throw new Error("Close this workspace's sessions and terminals before changing its folder.");
  }
  if (
    records.some(
      (record) =>
        record.persistence ||
        record.owner ||
        record.internal ||
        record.runtimeInfo?.sessionId ||
        record.cwd !== expectedCwd,
    )
  ) {
    throw new Error(
      "This workspace contains provider sessions tied to its old folder. Its history was not changed.",
    );
  }

  const previousProject = { projectKey: project.projectKey, updatedAt: project.updatedAt };
  const written: typeof records = [];
  let projectChanged = false;
  const updatedAt = new Date().toISOString();
  try {
    for (const record of records) {
      allowed();
      const previous = { ...record };
      await agents.upsert({
        ...previous,
        cwd: next,
      });
      written.push(previous);
    }
    const updatedProject = await projects.update(project.projectId, (current) => {
      allowed();
      if (current.rootPath !== expectedCwd || current.archivedAt)
        throw new Error("The project changed. Retry.");
      const projectKey = deriveProjectKey({
        serverId: input.serverId,
        rootPath: next,
        remoteUrl: null,
        worktreeRoot: null,
        mainRepoRoot: null,
      });
      return { ...current, rootPath: next, projectKey, updatedAt };
    });
    if (!updatedProject) throw new Error("The project no longer exists.");
    projectChanged = true;
    const updatedWorkspace = await workspaces.update(workspaceId, (current) => {
      allowed();
      if (current.cwd !== expectedCwd || current.archivedAt)
        throw new Error("The workspace changed. Retry.");
      return { ...current, cwd: next, updatedAt };
    });
    if (!updatedWorkspace) throw new Error("The workspace no longer exists.");
  } catch (error) {
    // Compensation must not be blocked by a permission revocation or one failed write.
    const rollbackErrors: unknown[] = [];
    if (projectChanged) {
      try {
        await projects.update(project.projectId, (current) =>
          current.rootPath === next && current.updatedAt === updatedAt
            ? { ...current, rootPath: expectedCwd, ...previousProject }
            : current,
        );
      } catch (failure) {
        rollbackErrors.push(failure);
      }
    }
    for (const record of written.toReversed()) {
      try {
        await agents.upsert(record);
      } catch (failure) {
        rollbackErrors.push(failure);
      }
    }
    if (rollbackErrors.length) {
      const failures = [error, ...rollbackErrors];
      throw folderRollbackFailure(failures, error);
    }
    throw error;
  }
  return next;
}

function folderRollbackFailure(failures: unknown[], cause: unknown) {
  return new AggregateError(
    failures,
    "Workspace folder change failed and rollback was incomplete.",
    { cause },
  );
}
