import { fileURLToPath } from "node:url";
import path from "node:path";
import { lstat } from "node:fs/promises";
import type { ProjectDependencyRecipe } from "@getpaseo/protocol/messages";
import { type PersistedWorkspaceRecord, type ProjectRegistry } from "./workspace-registry.js";
import {
  taskDependencyIdentity,
  TaskDependencySetupError,
} from "./workspace-managed-dependencies.js";
import { repository } from "./development-review.js";

type Result = Pick<ProjectDependencyRecipe, "releases" | "donor">;

export async function buildAutomaticProjectDependencyRecipe(
  record: PersistedWorkspaceRecord,
  options: {
    serverId: string;
    home: string;
    projects: Pick<ProjectRegistry, "get">;
    signal: AbortSignal;
  },
): Promise<ProjectDependencyRecipe> {
  const { serverId, projects, home, signal } = options;
  signal.throwIfAborted();
  if (
    record.externalOwnerTaskOrigin ||
    record.externalTaskPlacement ||
    !record.projectId ||
    !/^prj_[A-Za-z0-9_-]{1,128}$/.test(record.projectId)
  ) {
    throw new TaskDependencySetupError(
      "recipe_unavailable",
      "This workspace needs a manually verified donor for its registered storage.",
    );
  }
  const identity = await taskDependencyIdentity(record, serverId);
  const project = await projects.get(record.projectId);
  if (
    !project ||
    project.archivedAt ||
    project.kind !== "git" ||
    project.rootPath !== identity.sourceRoot ||
    (await repository({ cwd: identity.sourceRoot })) !== identity.repository
  )
    throw new TaskDependencySetupError(
      "project_mismatch",
      "The task is not bound to its active registered Git project.",
    );
  // Retrying an already bound generation must use its original receipt and tree.
  if (
    !record.managedDependencyPreparation &&
    (await lstat(path.join(record.cwd, "node_modules")).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return false;
        throw error;
      },
    ))
  )
    throw new TaskDependencySetupError(
      "prior_tree",
      "Existing node_modules was preserved. Automatic preparation requires a clean task workspace.",
    );
  const { automaticProjectDependencyDonor } = (await import(
    fileURLToPath(
      new URL(
        import.meta.url.endsWith(".ts")
          ? "../../../../scripts/automatic-project-dependency-donor.mjs"
          : "../../scripts/managed-dependencies/automatic-project-dependency-donor.mjs",
        import.meta.url,
      ),
    )
  )) as {
    automaticProjectDependencyDonor(input: {
      source: string;
      releases: string;
      repository: string;
      signal: AbortSignal;
    }): Promise<Result>;
  };
  let result: Result;
  try {
    result = await automaticProjectDependencyDonor({
      source: identity.root,
      releases: path.join(home, "automatic-project-donors", record.projectId),
      repository: identity.repository,
      signal,
    });
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "nested_project")
      throw new TaskDependencySetupError("nested_project", (cause as Error).message, { cause });
    if ((cause as NodeJS.ErrnoException).code === "unsupported_dependency_manager")
      throw new TaskDependencySetupError("recipe_unavailable", (cause as Error).message, { cause });
    if ((cause as NodeJS.ErrnoException).code === "pnpm_offline_cache_miss")
      throw new TaskDependencySetupError("donor_invalid", (cause as Error).message, { cause });
    throw new TaskDependencySetupError(
      "donor_invalid",
      "Automatic donor preparation failed. Use a clean task and verify that the pinned workspace dependencies are available in the host cache on compatible storage.",
      { cause },
    );
  }
  return {
    serverId,
    projectId: record.projectId,
    sourceWorkspaceId: record.parentWorkspaceId ?? record.workspaceId,
    sourceRoot: identity.sourceRoot,
    repository: identity.repository,
    ...result,
  };
}
