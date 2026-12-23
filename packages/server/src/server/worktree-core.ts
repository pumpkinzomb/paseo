import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  resolveBaseRefInput,
  resolveRemoteBranchBaseRef,
  resolveDevelopmentWorktreeBaseRef,
  resolveRepositoryDefaultBaseRef,
  resolveRepositoryDefaultBranch,
} from "../utils/worktree-base-ref.js";
import type {
  PluginWorktreeCreateInput,
  PluginWorktreeCreateRequest,
} from "@getpaseo/plugin/server";
import type { PluginLifecycle } from "./plugins/lifecycle/index.js";
import type { PluginWorktreeManagerRuntime } from "./plugins/runtime.js";
import { createNameId } from "mnemonic-id";

import type { ForgeService } from "../services/forge-service.js";
import {
  createWorktree,
  fetchFirstAvailableRef,
  prepareWorktreeBranchOff,
  type PreparedWorktreeBranchOff,
  resolveDefaultWorktreePath,
  resolveGitRefUntrustedSource,
  runPluginWorktreeManagerCheckout,
  setBranchUntrustedSource,
  slugify,
  validateBranchSlug,
  type CreatedWorktree,
} from "../utils/worktree.js";
import {
  resolveWorktreeCreationIntent,
  type ResolveWorktreeCreationIntentInput,
  UnsupportedForgeCheckoutTargetError,
  type WorktreeCreationIntent,
} from "./resolve-worktree-creation-intent.js";
import type { ChangeRequestCheckoutSource, FirstAgentContext } from "@getpaseo/protocol/messages";
import type { WorkspaceGitService } from "./workspace-git-service.js";
import { runWithRepositoryRoot } from "../utils/git-repository-discovery.js";
import { runGitCommand, runWithGitCommandPriority } from "../utils/run-git-command.js";
import { setPaseoWorktreeUntrustedSource } from "../utils/worktree-metadata.js";

import type { TaskWorktreeVolume } from "./task-worktree-volume.js";
import type { UntrustedWorkspaceSource } from "./workspace-automation-gate.js";

export interface CreateWorktreeCoreInput {
  workspacePurpose?: import("@getpaseo/protocol/messages").WorkspacePurpose;
  /** Internal agent entry point. Explicit remote refs and change requests stay exact. */
  preferLocalBase?: boolean;
  cwd: string;
  worktreeSlug?: string;
  branchName?: string;
  refName?: string;
  /**
   * Where a new branch starts when the request names no `refName`. Only a branch-off without a
   * change request reads it: a checkout or a change request names its own target.
   */
  baseBranch?: string;
  action?: "branch-off" | "checkout";
  checkoutSource?: ChangeRequestCheckoutSource;
  githubPrNumber?: number;
  firstAgentContext?: FirstAgentContext;
  paseoHome?: string;
  worktreesRoot?: string;
  taskWorktreeVolume?: TaskWorktreeVolume;
}

export interface CreateWorktreeCoreDeps {
  lifecycle?: Pick<PluginLifecycle, "before">;
  worktreeManagers?: Pick<
    PluginWorktreeManagerRuntime,
    "hasWorktreeManager" | "createWorktree" | "removeWorktree"
  >;
  github: ForgeService;
  workspaceGitService?: Pick<WorkspaceGitService, "resolveRepoRoot" | "resolveForge">;
}

export interface CreateWorktreeCoreResult {
  worktree: CreatedWorktree;
  intent: WorktreeCreationIntent;
  untrustedSource?: UntrustedWorkspaceSource;
  repoRoot: string;
  created: boolean;
}

export async function createWorktreeCore(
  input: CreateWorktreeCoreInput,
  deps: CreateWorktreeCoreDeps,
): Promise<CreateWorktreeCoreResult> {
  return runWithGitCommandPriority("high", () => createWorktreeCoreWithPriority(input, deps));
}

async function createWorktreeCoreWithPriority(
  input: CreateWorktreeCoreInput,
  deps: CreateWorktreeCoreDeps,
): Promise<CreateWorktreeCoreResult> {
  const repoRoot = await resolveWorktreeRepoRoot(input, deps.workspaceGitService);
  return runWithRepositoryRoot(repoRoot, () =>
    createWorktreeAtRepositoryRoot(input, deps, repoRoot),
  );
}

async function createWorktreeAtRepositoryRoot(
  input: CreateWorktreeCoreInput,
  deps: CreateWorktreeCoreDeps,
  repoRoot: string,
): Promise<CreateWorktreeCoreResult> {
  const requestedWorktreeSlug = input.worktreeSlug
    ? normalizeWorktreeSlug(input.worktreeSlug)
    : undefined;
  const requestedBranchName = input.branchName?.trim();

  const intentInput = toIntentInput(input, requestedWorktreeSlug, requestedBranchName);

  const forge = await resolveForge(repoRoot, deps, intentInput);
  let intent = await resolveWorktreeCreationIntent(intentInput, repoRoot, {
    forge: forge.forge,
    forgeService: forge.service,
    resolveDefaultBaseRef: branchDefaultResolver(input, intentInput),
    resolveDefaultBranch: resolveRepositoryDefaultBranch,
    fetchRef: ({ repoRoot: cwd, sources, destination }) =>
      fetchFirstAvailableRef({ cwd, sources, destination }),
    resolveRemoteBranchBaseRef,
  });
  intent = await normalizeIntentBase(repoRoot, intent, input);
  let normalizedSlug: string;

  switch (intent.kind) {
    case "branch-off": {
      normalizedSlug = requestedWorktreeSlug ?? normalizeWorktreeSlug(intent.branchName);
      break;
    }
    case "checkout-branch": {
      normalizedSlug = requestedWorktreeSlug ?? normalizeWorktreeSlug(intent.branchName);
      break;
    }
    case "checkout-change-request":
    case "checkout-github-pr": {
      normalizedSlug =
        requestedWorktreeSlug ?? normalizeWorktreeSlug(intent.localBranchName ?? intent.headRef);
      break;
    }
  }

  const defaultPath = await resolveDefaultWorktreePath({
    cwd: repoRoot,
    paseoHome: input.paseoHome,
    worktreesRoot: input.worktreesRoot,
    worktreeSlug: normalizedSlug,
  });
  const { stdout: sourceRoot } = await runGitCommand(["rev-parse", "--show-toplevel"], {
    cwd: input.cwd,
  });
  const sourceCheckout = sourceRoot.trim();
  const request = describeCreationRequest(intent, {
    repoRoot,
    sourceCheckout,
    slug: normalizedSlug,
    path: defaultPath,
  });
  // Taken before plugin hooks can rewrite the request: the forge's verdict is not theirs to drop.
  const forgeUntrustedSource = intent.untrustedSource;
  const transformed = deps.lifecycle
    ? await deps.lifecycle.before("worktree.create.before", request)
    : request;
  if (input.taskWorktreeVolume && transformed.path !== defaultPath)
    throw Error("A worktree hook changed the configured SSD location; no worktree was created.");
  normalizedSlug = validateWorktreeSlug(transformed.slug);
  intent = creationIntentFromRequest(transformed, intent);
  const untrustedSource =
    forgeUntrustedSource ?? (await resolveIntentRefUntrustedSource(repoRoot, intent));
  intent = { ...intent, ...(untrustedSource ? { untrustedSource } : {}) };

  const { worktree: managedWorktree, preparedBranchOff } = input.taskWorktreeVolume
    ? { worktree: undefined, preparedBranchOff: undefined }
    : await tryCreateWithWorktreeManager({
        repoRoot,
        transformed,
        intent,
        untrusted: Boolean(untrustedSource),
        input,
        deps,
      });
  const createdWorktree =
    managedWorktree ??
    (await createWorktree({
      cwd: repoRoot,
      worktreeSlug: normalizedSlug,
      worktreePath: transformed.path,
      source: intent,
      preparedBranchOff,
      paseoHome: input.paseoHome,
      worktreesRoot: input.worktreesRoot,
      taskWorktreeVolume: input.taskWorktreeVolume,
    }));
  if (untrustedSource) {
    await setPaseoWorktreeUntrustedSource(createdWorktree.worktreePath, untrustedSource);
    if (createdWorktree.branchName) {
      await setBranchUntrustedSource({
        cwd: repoRoot,
        branchName: createdWorktree.branchName,
        untrustedSource,
      });
    }
  }
  return {
    worktree: createdWorktree,
    intent,
    untrustedSource,
    repoRoot,
    created: true,
  };
}

function toIntentInput(
  input: CreateWorktreeCoreInput,
  requestedWorktreeSlug: string | undefined,
  requestedBranchName: string | undefined,
): ResolveWorktreeCreationIntentInput {
  const changeRequest = input.checkoutSource !== undefined || input.githubPrNumber !== undefined;
  if (input.action === "checkout") {
    return {
      action: "checkout",
      refName: input.refName,
      checkoutSource: input.checkoutSource,
      githubPrNumber: input.githubPrNumber,
      worktreeSlug: requestedWorktreeSlug,
    };
  }
  if (input.action !== "branch-off" && changeRequest) {
    // A change request with no action is checked out, as clients did before `action` existed.
    return {
      checkoutSource: input.checkoutSource,
      githubPrNumber: input.githubPrNumber,
      refName: input.refName,
      worktreeSlug: requestedWorktreeSlug,
    };
  }
  return {
    action: "branch-off",
    refName: input.refName ?? (changeRequest ? undefined : input.baseBranch),
    checkoutSource: input.checkoutSource,
    githubPrNumber: input.githubPrNumber,
    branchName: requestedBranchName,
    worktreeSlug: requestedWorktreeSlug ?? normalizeWorktreeSlug(createNameId()),
  };
}

function branchDefaultResolver(
  input: CreateWorktreeCoreInput,
  intent: ResolveWorktreeCreationIntentInput,
) {
  if (intent.checkoutSource || intent.githubPrNumber !== undefined)
    return resolveRepositoryDefaultBaseRef;
  return (cwd: string) =>
    resolveDevelopmentWorktreeBaseRef(cwd, runGitCommand, preferLocalBase(input));
}

function preferLocalBase(input: CreateWorktreeCoreInput) {
  return (
    !input.checkoutSource &&
    input.githubPrNumber === undefined &&
    (input.workspacePurpose === "task" ||
      input.preferLocalBase === true ||
      input.firstAgentContext !== undefined)
  );
}

async function normalizeIntentBase(
  repoRoot: string,
  intent: WorktreeCreationIntent,
  input: CreateWorktreeCoreInput,
): Promise<WorktreeCreationIntent> {
  return intent.kind === "branch-off"
    ? {
        ...intent,
        baseBranch: await resolveBaseRefInput(
          repoRoot,
          intent.baseBranch,
          runGitCommand,
          preferLocalBase(input),
        ),
      }
    : intent;
}

async function resolveIntentRefUntrustedSource(
  repoRoot: string,
  intent: WorktreeCreationIntent,
): Promise<UntrustedWorkspaceSource | undefined> {
  if (intent.kind === "checkout-branch") {
    return resolveGitRefUntrustedSource({ cwd: repoRoot, ref: intent.branchName });
  }
  if (intent.kind === "branch-off") {
    const existingBranchSource = await resolveGitRefUntrustedSource({
      cwd: repoRoot,
      ref: `refs/heads/${intent.branchName}`,
    });
    return (
      existingBranchSource ??
      resolveGitRefUntrustedSource({ cwd: repoRoot, ref: intent.baseBranch })
    );
  }
  return undefined;
}

async function tryCreateWithWorktreeManager(options: {
  repoRoot: string;
  transformed: PluginWorktreeCreateRequest;
  intent: WorktreeCreationIntent;
  untrusted: boolean;
  input: Pick<CreateWorktreeCoreInput, "paseoHome" | "worktreesRoot">;
  deps: Pick<CreateWorktreeCoreDeps, "worktreeManagers">;
}): Promise<{ worktree: CreatedWorktree | null; preparedBranchOff?: PreparedWorktreeBranchOff }> {
  const { repoRoot, transformed, intent, untrusted, input, deps } = options;
  let preparedBranchOff: PreparedWorktreeBranchOff | undefined;
  const worktree = await runPluginWorktreeManagerCheckout({
    cwd: repoRoot,
    source: intent,
    operation: "create",
    untrusted,
    paseoHome: input.paseoHome,
    worktreesBaseRoot: input.worktreesRoot,
    worktreeManagers: deps.worktreeManagers,
    run: async ({ changeRequestHeadSha }) => {
      let request: PluginWorktreeCreateInput = {
        ...transformed,
        untrusted,
        ...(changeRequestHeadSha ? { headSha: changeRequestHeadSha } : {}),
      };
      if (request.kind === "branch-off" && intent.kind === "branch-off") {
        preparedBranchOff = await prepareWorktreeBranchOff(repoRoot, intent);
        request = { ...request, baseRef: preparedBranchOff.baseRef };
      }
      return deps.worktreeManagers!.createWorktree(request);
    },
  });
  return { worktree, preparedBranchOff };
}

/**
 * Plan a branch-off inside an already-authorized external project parent.
 * The normal before hook sees the actual destination. A hook may veto but
 * cannot substitute the repository, branch, base, checkout, slug or path
 * after the daemon selected this exact enrollment authority.
 */
export async function prepareExternalBranchOff(
  options: {
    input: CreateWorktreeCoreInput;
    projectParent: string;
    expectedProjectRoot: string;
  },
  deps: CreateWorktreeCoreDeps,
): Promise<{ request: PluginWorktreeCreateRequest; baseCommit: string }> {
  const { input, projectParent, expectedProjectRoot } = options;
  const repoRoot = await resolveWorktreeRepoRoot(input, deps.workspaceGitService);
  if (
    repoRoot !== expectedProjectRoot ||
    !path.isAbsolute(projectParent) ||
    path.normalize(projectParent) !== projectParent ||
    input.action === "checkout" ||
    input.checkoutSource !== undefined ||
    input.githubPrNumber !== undefined
  ) {
    throw Error("External storage accepts only a fresh branch-off in the exact registered project");
  }
  const forge = await resolveForge(repoRoot, deps, {
    action: "branch-off",
    worktreeSlug: "external",
  });
  let intent = await resolveWorktreeCreationIntent(
    {
      action: "branch-off",
      refName: input.refName ?? input.baseBranch,
      branchName: input.branchName?.trim(),
      worktreeSlug: input.worktreeSlug
        ? normalizeWorktreeSlug(input.worktreeSlug)
        : normalizeWorktreeSlug(createNameId()),
    },
    repoRoot,
    {
      forge: forge.forge,
      forgeService: forge.service,
      resolveDefaultBaseRef: (cwd) =>
        resolveDevelopmentWorktreeBaseRef(cwd, runGitCommand, preferLocalBase(input)),
      resolveDefaultBranch: resolveRepositoryDefaultBranch,
      resolveRemoteBranchBaseRef,
      fetchRef: ({ repoRoot: cwd, sources, destination }) =>
        fetchFirstAvailableRef({ cwd, sources, destination }),
    },
  );
  intent = await normalizeIntentBase(repoRoot, intent, input);
  if (intent.kind !== "branch-off") throw Error("External worktree must create a fresh branch");
  const slug = normalizeWorktreeSlug(input.worktreeSlug ?? intent.branchName);
  const base = await runGitCommand(
    ["rev-parse", "--verify", "--end-of-options", `${intent.baseBranch}^{commit}`],
    { cwd: repoRoot },
  );
  const baseCommit = base.stdout.trim();
  if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(baseCommit)) {
    throw Error("Invalid external worktree base commit");
  }
  const checkout = await runGitCommand(["rev-parse", "--show-toplevel"], { cwd: input.cwd });
  const expected = describeCreationRequest(intent, {
    repoRoot,
    sourceCheckout: checkout.stdout.trimEnd(),
    slug,
    path: path.join(projectParent, slug),
  });
  const transformed =
    (await deps.lifecycle?.before("worktree.create.before", { ...expected })) ?? expected;
  if (!isDeepStrictEqual(expected, transformed)) {
    throw Error("The worktree creation hook attempted to change the approved external task");
  }
  return { request: expected, baseCommit };
}

function describeCreationRequest(
  intent: WorktreeCreationIntent,
  placement: Pick<PluginWorktreeCreateRequest, "repoRoot" | "sourceCheckout" | "slug" | "path">,
): PluginWorktreeCreateRequest {
  if (intent.kind === "branch-off")
    return {
      ...placement,
      kind: intent.kind,
      branch: intent.branchName,
      baseRef: intent.baseBranch,
      ...(intent.startPoint ? { startPoint: intent.startPoint } : {}),
    };
  if (intent.kind === "checkout-branch")
    return { ...placement, kind: intent.kind, branch: intent.branchName };
  const { localBranchName, baseRefName, untrustedSource: _paseoOwned, ...facts } = intent;
  return {
    ...placement,
    ...facts,
    branch: localBranchName ?? intent.headRef,
    baseRef: baseRefName,
  };
}

function creationIntentFromRequest(
  request: PluginWorktreeCreateRequest,
  original: WorktreeCreationIntent,
): WorktreeCreationIntent {
  if (request.kind === "branch-off") {
    // Plugins see the base; where a branch off a fork's change request starts stays Paseo's.
    const startPoint = original.kind === "branch-off" ? original.startPoint : undefined;
    return {
      kind: request.kind,
      branchName: request.branch,
      baseBranch: request.baseRef,
      ...(startPoint ? { startPoint } : {}),
    };
  }
  if (request.kind === "checkout-branch") {
    return {
      kind: request.kind,
      branchName: request.branch,
    };
  }
  const {
    repoRoot: _repoRoot,
    sourceCheckout: _checkout,
    slug: _slug,
    path: _path,
    branch,
    baseRef,
    ...facts
  } = request;
  const keepLocalBranchName =
    branch !== request.headRef ||
    ((original.kind === "checkout-change-request" || original.kind === "checkout-github-pr") &&
      original.localBranchName !== undefined);
  return {
    ...facts,
    ...(keepLocalBranchName ? { localBranchName: branch } : {}),
    baseRefName: baseRef,
  };
}

async function resolveForge(
  repoRoot: string,
  deps: CreateWorktreeCoreDeps,
  intentInput: ResolveWorktreeCreationIntentInput,
): Promise<{ forge: string; service: ForgeService }> {
  const resolution = await deps.workspaceGitService?.resolveForge(repoRoot);
  if (!resolution) {
    if (intentInput.checkoutSource?.forge && intentInput.checkoutSource.forge !== "github") {
      throw new UnsupportedForgeCheckoutTargetError(intentInput.checkoutSource.forge);
    }
    // No recognized remote: fall back to GitHub, the wire-default forge.
    return { forge: "github", service: deps.github };
  }
  return { forge: resolution.forge, service: resolution.service };
}

export async function resolveWorktreeRepoRoot(
  input: Pick<CreateWorktreeCoreInput, "cwd" | "paseoHome">,
  workspaceGitService?: Pick<WorkspaceGitService, "resolveRepoRoot">,
): Promise<string> {
  if (!workspaceGitService) {
    throw new Error("Create worktree requires WorkspaceGitService");
  }

  return workspaceGitService.resolveRepoRoot(input.cwd);
}

function validateWorktreeSlug(slug: string): string {
  const validation = validateBranchSlug(slug);
  if (!validation.valid) {
    throw new Error(`Invalid worktree name: ${validation.error}`);
  }
  return slug;
}

function normalizeWorktreeSlug(value: string): string {
  return validateWorktreeSlug(slugify(value));
}
