import path from "node:path";
import { resolveFirstAgentPromptTitle } from "./agent/create-agent-title.js";
import { repository } from "./development-review.js";
import {
  inspectJournaledExternalEnrollment,
  type ExternalEnrollmentJournalInput,
} from "./external-worktree-enrollment-journal.js";
import { enrollNativeOwnerTask } from "./owner-task-native-enrollment.js";
import {
  completeOwnerExternalCreation,
  type CreatePaseoWorktreeDeps,
  type CreatePaseoWorktreeResult,
} from "./paseo-worktree-service.js";
import type {
  PreferredExternalTaskPlan,
  NewTaskStorageChoice,
} from "./project-new-task-placement.js";
import type {
  NativeWorktreeCandidate,
  WorkspaceProvisioningService,
} from "./session/workspace-provisioning/workspace-provisioning-service.js";
import { prepareExternalBranchOff } from "./worktree-core.js";

type WriterPorts = Parameters<typeof enrollNativeOwnerTask<null>>[1];
type OwnerPlacement = NonNullable<CreatePaseoWorktreeDeps["ownerPlacement"]>;
interface OwnerWorktreeAdapter {
  hostId: string;
  journalRoot: string;
  authority: Omit<
    WriterPorts,
    | "hostId"
    | "prepareBranch"
    | "candidate"
    | "afterGit"
    | "publish"
    | "internal"
    | "ownerAdmission"
  >;
  deps: Pick<
    CreatePaseoWorktreeDeps,
    "workspaceGitService" | "github" | "lifecycle" | "resolveDefaultBranch"
  >;
  provisioning: Pick<
    WorkspaceProvisioningService,
    "prepareOwnerNativeWorktreeCandidate" | "publishOwnerNativeWorktreeCandidate"
  >;
  /** Existing exact project parent, established by native project storage management. This adapter does not mkdir. */
  projectParent(plan: PreferredExternalTaskPlan): Promise<string>;
  /** Read from the scoped native creation intent; never mutate a prior workspace. */
  choice(): NewTaskStorageChoice;
}

/** Real allocator for the common native worktree workflow, intentionally not
 * bound by bootstrap/session until full archival lifecycle passes. */
export function createOwnerWorktreePlacementAdapter(adapter: OwnerWorktreeAdapter): OwnerPlacement {
  return async (input) => {
    const { ownerStorageAdmission: admission } = input;
    if (!input.workspaceId || !input.projectId || !adapter.hostId)
      throw Error("Owner task reservation identity unavailable");
    const primary = await adapter.deps.workspaceGitService.resolveRepoRoot(input.cwd);
    const source = {
      hostId: adapter.hostId,
      projectId: input.projectId,
      repository: primary,
      repositoryIdentity: await repository({ cwd: primary }),
    };
    let candidate: NativeWorktreeCandidate | undefined;
    let branchPlan: CreatePaseoWorktreeResult["intent"] | undefined;
    let journal: ExternalEnrollmentJournalInput | undefined;
    const selected = await enrollNativeOwnerTask(
      {
        admission,
        workspaceId: input.workspaceId,
        source,
        choice: adapter.choice(),
      },
      {
        ...adapter.authority,
        hostId: source.hostId,
        internal: async () => null,
        async prepareBranch(plan) {
          if (input.cwd !== primary)
            throw Error("Native external owner setup requires the exact registered project root");
          const parent = await adapter.projectParent(plan);
          await plan.placement.assertCurrent(parent);
          const { request, baseCommit } = await prepareExternalBranchOff(
            {
              input,
              projectParent: parent,
              expectedProjectRoot: primary,
            },
            adapter.deps,
          );
          if (request.kind !== "branch-off") throw Error("Unexpected native branch plan");
          branchPlan = {
            kind: "branch-off",
            branchName: request.branch,
            baseBranch: request.baseRef,
          };
          return {
            journalRoot: adapter.journalRoot,
            workspaceId: admission.workspaceId,
            projectId: admission.projectId,
            donor: plan.donor,
            enrollment: {
              placement: plan.placement,
              projectParent: parent,
              repository: primary,
              commonGitDir: path.join(primary, ".git"),
              slug: request.slug,
              branch: request.branch,
              baseCommit,
            },
          };
        },
        async candidate(bound) {
          journal = bound;
          if (branchPlan?.kind !== "branch-off") throw Error("Missing exact native branch");
          const root = path.join(bound.enrollment.projectParent, bound.enrollment.slug);
          candidate = await adapter.provisioning.prepareOwnerNativeWorktreeCandidate(
            {
              workspaceId: admission.workspaceId,
              projectId: admission.projectId,
              sourceCwd: input.cwd,
              repoRoot: primary,
              cwd: root,
              worktreeRoot: root,
              branch: branchPlan.branchName,
              baseBranch: branchPlan.baseBranch,
              title: input.title?.trim() || resolveFirstAgentPromptTitle(input.firstAgentContext),
              metadata: input.metadata,
              expectsInitialAgent: Boolean(input.firstAgentContext),
            },
            admission,
          );
          return candidate.workspace;
        },
        async afterGit(record) {
          const dispatch = journal;
          if (
            !dispatch ||
            branchPlan?.kind !== "branch-off" ||
            !record.worktreeRoot ||
            !record.branch
          )
            throw Error("Owner task lost its exact enroll-and-publish context");
          await completeOwnerExternalCreation(
            {
              sourceCwd: input.cwd,
              sourceCheckout: primary,
              worktree: { worktreePath: record.worktreeRoot, branchName: record.branch },
              baseRef: branchPlan.baseBranch,
              baseCommit: dispatch.enrollment.baseCommit,
              async check() {
                admission.assertCurrent();
                const observed = await inspectJournaledExternalEnrollment(
                  dispatch,
                  adapter.authority,
                );
                if (
                  observed.state !== "enrolled" ||
                  observed.binding.worktreeRoot !== record.worktreeRoot
                )
                  throw Error(
                    "Owner task physical enrollment changed before lifecycle publication",
                  );
              },
            },
            adapter.deps.lifecycle,
          );
        },
        async publish() {
          if (!candidate) throw Error("Owner task reservation unavailable for publication");
          await adapter.provisioning.publishOwnerNativeWorktreeCandidate(candidate, admission);
        },
      },
    );
    if (selected.kind === "internal") return { kind: "internal" };
    const { workspace } = selected;
    if (!branchPlan || !workspace.worktreeRoot || !workspace.branch)
      throw Error("Registered owner worktree result lost its exact branch or root");
    adapter.deps.github.invalidate({ cwd: workspace.worktreeRoot });
    return {
      kind: "external",
      result: {
        created: true,
        repoRoot: primary,
        workspace,
        intent: branchPlan,
        worktree: { worktreePath: workspace.worktreeRoot, branchName: workspace.branch },
      },
    };
  };
}
