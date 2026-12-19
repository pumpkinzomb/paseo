import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { ConnectedHosts } from "../connected-hosts/index.js";
import {
  delegatedOperationScopeKey,
  workspaceTaskScopes,
} from "../agent/delegated-operation-grants.js";
import type { OwnerDelegatedOperationControl } from "../agent/owner-delegated-operation-control.js";
import { createToolHosts } from "../agent/host-operations/index.js";
import { admitOwnerChatDelegation } from "./admission.js";
import type { OwnerChatDelegationIntent } from "./intent.js";
import { exchangeOwnerDelegation } from "./native-ssh.js";

const durationMs = 60 * 60_000;
const normal = (s: string | null | undefined) => s?.normalize("NFC").trim().toLowerCase();
const matches = (label: string, ...candidates: Array<string | null | undefined>) =>
  candidates.some((value) => normal(value) === normal(label));

function hostAlias(label: string | null | undefined) {
  const name = normal(label)?.replace(/\s+/gu, "");
  if (name === "macmini" || name === "맥미니") return "macmini";
  if (name === "macbook" || name === "맥북") return "macbook";
  return name;
}

function matchesAgentTitle(query: string, title: string | null, id: string) {
  if (matches(query, title, id)) return true;
  if (!title) return false;
  // "Trader · 한결 (CEO)" can be addressed as "한결"; ambiguity is
  // still detected across every matching agent in the whole project.
  return title.split(/·|[()]/u).some((part) => matches(query, part));
}

interface CursorPage<T> {
  entries: T[];
  pageInfo: { nextCursor: string | null };
}
async function allPages<T>(fetch: (cursor?: string) => Promise<CursorPage<T>>) {
  const output: T[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 25; page++) {
    const value = await fetch(cursor);
    output.push(...value.entries);
    cursor = value.pageInfo.nextCursor ?? undefined;
    if (!cursor) return output;
    if (seen.has(cursor)) break;
    seen.add(cursor);
  }
  throw Error("목록 전체를 확인하지 못해서 위임하지 않았어.");
}

async function resolveDestination(
  client: DaemonClient,
  intent: OwnerChatDelegationIntent,
  serverId: string,
) {
  const workspaces = await allPages((cursor) =>
    client.fetchWorkspaces({ page: { limit: 200, cursor } }),
  );
  const projectRows = workspaces.filter(
    (w) =>
      !w.internal &&
      (intent.exactTarget
        ? w.projectId === intent.project
        : matches(intent.project, w.projectDisplayName, w.projectCustomName, w.projectId)),
  );
  const projects = [...new Set(projectRows.map((w) => w.projectId))];
  if (projects.length !== 1) return null;
  const [projectId] = projects;
  if (!projectId) return null;
  if (intent.action.startsWith("workspace.files.") || intent.action === "workspace.script.start") {
    const matchesWorkspace = projectRows.filter((w) => {
      if (w.background) return false;
      if (intent.projectDefaultTarget)
        return !w.parentWorkspaceId && w.workspaceKind !== "worktree";
      return intent.exactTarget
        ? w.id === intent.target
        : matches(intent.target, w.title, w.name, w.id);
    });
    if (matchesWorkspace.length !== 1) return null;
    return {
      destinationServerId: serverId,
      projectId,
      workspaceId: matchesWorkspace[0]!.id,
      ...(!intent.workspaceTask && intent.scriptName ? { scriptName: intent.scriptName } : {}),
    };
  }
  if (intent.action.startsWith("agent.")) {
    const agents = await allPages((cursor) => client.fetchAgents({ page: { limit: 200, cursor } }));
    const selected = agents
      .map(({ agent }) => agent)
      .filter(
        (agent) =>
          !agent.internal &&
          projectRows.some((ws) => ws.id === agent.workspaceId) &&
          matchesAgentTitle(intent.target, agent.title, agent.id),
      );
    if (selected.length !== 1 || !selected[0]?.workspaceId) return null;
    return {
      destinationServerId: serverId,
      projectId,
      workspaceId: selected[0].workspaceId,
      agentId: selected[0].id,
    };
  }
  const candidates = projectRows.filter(
    (w) =>
      !w.background &&
      w.workspaceKind === "worktree" &&
      matches(intent.target, w.title, w.name, w.id),
  );
  if (candidates.length !== 1) return null;
  const [work] = candidates;
  const roots = projectRows.filter((w) => !w.background && w.workspaceKind !== "worktree");
  const root =
    roots.find((w) => w.id === work.parentWorkspaceId) ?? (roots.length === 1 ? roots[0] : null);
  if (!root) return null;
  return {
    destinationServerId: serverId,
    projectId,
    workspaceId: work.id,
    sourceWorkspaceId: root.id,
  };
}

type ChatInput = Parameters<typeof admitOwnerChatDelegation>[0];

export async function grantConnectedOwnerChat(input: {
  hosts: ConnectedHosts;
  control: OwnerDelegatedOperationControl<() => boolean, string>;
  message: ChatInput["message"];
  origin: ChatInput["origin"];
  signal: AbortSignal;
  mayTrackExactWorkspace?: (
    projectId: string,
    workspaceId: string,
    serverId: string,
  ) => Promise<boolean>;
  exchange?: typeof exchangeOwnerDelegation;
}) {
  const exchange = input.exchange ?? exchangeOwnerDelegation;
  return admitOwnerChatDelegation({
    message: input.message,
    origin: input.origin,
    resolveTarget: async (intent) => {
      const { hosts } = await input.hosts.list();
      const selected = hosts.filter((h) =>
        intent.exactTarget
          ? h.serverId === intent.host
          : matches(intent.host, h.label, h.targetDescription, h.serverId) ||
            (Boolean(h.label) && hostAlias(intent.host) === hostAlias(h.label)),
      );
      if (selected.length !== 1 || !selected[0]?.serverId || selected[0].status !== "online")
        return null;
      const { serverId } = selected[0];
      return createToolHosts(input.hosts).use(
        serverId,
        (client) => resolveDestination(client, intent, serverId),
        input.signal,
        ["workspace.read"],
      );
    },
    grantWorkspaceTask: async ({ readScope, scriptName, stillAuthorized }) => {
      const serverId = readScope.target.destinationServerId;
      input.signal.throwIfAborted();
      if (!stillAuthorized()) throw Error("소유자 연결이 끊겼어.");
      const taskObservation = Boolean(
        (await input.mayTrackExactWorkspace?.(
          readScope.target.projectId,
          readScope.target.workspaceId,
          serverId,
        )) &&
        (await createToolHosts(input.hosts).use(
          serverId,
          async (client) =>
            client.getLastServerInfoMessage()?.features?.remoteWorkspaceTaskProof === true,
          input.signal,
          ["workspace.read"],
        )),
      );
      input.signal.throwIfAborted();
      if (!stillAuthorized()) throw Error("소유자 연결이 끊겼어.");
      const issued = await exchange(
        input.hosts,
        serverId,
        {
          kind: "issue-workspace-task",
          ...(taskObservation ? { taskObservation: true as const } : {}),
          readScope,
          scriptName,
          durationMs,
        },
        stillAuthorized,
      );
      if (!("grants" in issued)) throw Error("대상 컴퓨터가 작업 위임을 확인하지 않았어.");
      try {
        input.signal.throwIfAborted();
        if (
          !stillAuthorized() ||
          issued.grants.some(({ grant }) => grant.expiresAt > Date.now() + durationMs + 15_000)
        )
          throw Error("위임 유효기간 또는 소유자 연결이 달라졌어.");
        return await input.control.adoptWorkspaceTask(
          stillAuthorized,
          readScope,
          scriptName,
          issued.grants,
          taskObservation,
        );
      } catch (error) {
        // A failed batch installs no credentials. Never revoke a mismatched reply's grant.
        const expected = new Set(
          workspaceTaskScopes(readScope, scriptName, taskObservation).map(
            delegatedOperationScopeKey,
          ),
        );
        const exact = issued.grants.filter(({ grant }) =>
          expected.has(delegatedOperationScopeKey(grant.scope)),
        );
        const revoked = await Promise.all(
          exact.map(({ grant }) =>
            exchange(
              input.hosts,
              serverId,
              { kind: "revoke", grantId: grant.grantId },
              () => true,
            ).then(
              (result) => "removed" in result,
              () => false,
            ),
          ),
        );
        if (exact.length !== issued.grants.length || revoked.some((ok) => !ok))
          throw Error("작업 위임은 반영하지 않았어. 대상에서 발급된 권한은 만료돼.", {
            cause: error,
          });
        throw error;
      }
    },
    grantExact: async ({ scope, stillAuthorized }) => {
      const serverId = scope.target.destinationServerId;
      input.signal.throwIfAborted();
      if (!stillAuthorized()) throw Error("소유자 연결이 끊겼어.");
      const issued = await exchange(
        input.hosts,
        serverId,
        { kind: "issue", scope, durationMs },
        stillAuthorized,
      );
      if (!("credential" in issued)) throw Error("대상 컴퓨터가 위임을 확인하지 않았어.");
      try {
        input.signal.throwIfAborted();
        if (
          !stillAuthorized() ||
          delegatedOperationScopeKey(issued.grant.scope) !== delegatedOperationScopeKey(scope) ||
          issued.grant.expiresAt <= Date.now() ||
          issued.grant.expiresAt > Date.now() + durationMs + 15_000
        )
          throw Error("위임 대상이나 유효기간이 달라졌어.");
        const adopted = await input.control.adopt(stillAuthorized, issued.grant, issued.credential);
        return { expiresAt: adopted.expiresAt };
      } catch {
        // Roll back only this exact grant returned for this request, not other approvals.
        const rolledBack = await exchange(
          input.hosts,
          serverId,
          { kind: "revoke", grantId: issued.grant.grantId },
          () => true,
        ).then(
          (result) => "removed" in result,
          () => false,
        );
        throw Error(
          rolledBack
            ? "위임을 반영하지 못해 대상 컴퓨터의 위임을 취소했어."
            : "위임을 반영하지 못했어. 이 리드는 실행 권한을 받지 않았고 원격 위임은 만료돼.",
        );
      }
    },
  });
}
