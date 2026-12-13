import type { OwnerDelegatedOperationControl } from "../agent/owner-delegated-operation-control.js";
import type { ProjectRegistry, WorkspaceRegistry } from "../workspace-registry.js";
import { admitOwnerChatDelegation } from "./admission.js";
import type { OwnerChatDelegationIntent } from "./intent.js";

const workspaceGrantDurationMs = 60 * 60_000;
const normal = (value: string) => value.trim().normalize("NFC").toLowerCase();
const matches = (query: string, ...values: (string | null | undefined)[]) =>
  values.some((value) => typeof value === "string" && normal(value) === normal(query));

export function isLocalWorkspaceActionIntent(
  intent: OwnerChatDelegationIntent,
  serverId: string,
): boolean {
  return (
    (intent.action.startsWith("workspace.files.") || intent.action === "workspace.script.start") &&
    (intent.exactTarget
      ? intent.host === serverId
      : matches(intent.host, "이 호스트", "이 컴퓨터", serverId))
  );
}

type Chat = Parameters<typeof admitOwnerChatDelegation>[0];

/** Only an already verified owner chat request can get here. No host routing or SSH. */
export async function grantLocalWorkspaceActionFromChat(input: {
  control: OwnerDelegatedOperationControl<() => boolean, string>;
  projectRegistry: Pick<ProjectRegistry, "list">;
  workspaceRegistry: Pick<WorkspaceRegistry, "listActive">;
  message: Chat["message"];
  origin: Chat["origin"];
  signal: AbortSignal;
}) {
  return admitOwnerChatDelegation({
    message: input.message,
    origin: input.origin,
    resolveTarget: async (intent) => {
      if (!isLocalWorkspaceActionIntent(intent, input.origin.serverId)) return null;
      input.signal.throwIfAborted();
      const projects = (await input.projectRegistry.list()).filter(
        (project) =>
          project.archivedAt === null &&
          (intent.exactTarget
            ? intent.project === project.projectId
            : matches(intent.project, project.projectId, project.displayName, project.customName)),
      );
      if (projects.length !== 1) return null;
      const projectId = projects[0]!.projectId;
      const selected = (await input.workspaceRegistry.listActive()).filter(
        (workspace) =>
          workspace.projectId === projectId &&
          workspace.archivedAt === null &&
          !workspace.background &&
          !workspace.untrustedSource &&
          (intent.projectDefaultTarget
            ? !workspace.parentWorkspaceId && !workspace.worktreeRoot
            : intent.exactTarget
              ? intent.target === workspace.workspaceId
              : matches(
                  intent.target,
                  workspace.workspaceId,
                  workspace.title,
                  workspace.displayName,
                )),
      );
      input.signal.throwIfAborted();
      if (selected.length !== 1) return null;
      return {
        destinationServerId: input.origin.serverId,
        projectId,
        workspaceId: selected[0]!.workspaceId,
        ...(!intent.workspaceTask && intent.scriptName ? { scriptName: intent.scriptName } : {}),
      };
    },
    grantWorkspaceTask: async ({ readScope, scriptName, stillAuthorized }) => {
      input.signal.throwIfAborted();
      const { grants } = await input.control.issueWorkspaceTask(
        stillAuthorized,
        readScope,
        scriptName,
        workspaceGrantDurationMs,
      );
      try {
        input.signal.throwIfAborted();
        return await input.control.adoptWorkspaceTask(
          stillAuthorized,
          readScope,
          scriptName,
          grants,
        );
      } catch (error) {
        // Batch custody has not changed. Revoke newly issued grants when the owner is still present.
        if (stillAuthorized()) {
          for (const { grant } of grants) input.control.revoke(stillAuthorized, grant.grantId);
        }
        throw error;
      }
    },
    grantExact: async ({ scope, stillAuthorized }) => {
      input.signal.throwIfAborted();
      const issued = await input.control.issue(stillAuthorized, scope, workspaceGrantDurationMs);
      try {
        input.signal.throwIfAborted();
        const adopted = await input.control.adopt(stillAuthorized, issued.grant, issued.credential);
        return { expiresAt: adopted.expiresAt };
      } catch (error) {
        // Without adoption, no Lead or caller received the bearer. An unrevocable
        // record then simply expires if the owner disconnected while issuing.
        if (stillAuthorized()) input.control.revoke(stillAuthorized, issued.grant.grantId);
        throw error;
      }
    },
  });
}
