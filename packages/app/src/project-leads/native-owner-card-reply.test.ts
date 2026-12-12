import { parentAddressLabels } from "@getpaseo/protocol/agent-labels";
import { PROJECT_LEAD_LINKS_KEY, REMOTE_PROJECT_LEADS_KEY } from "@getpaseo/protocol/project-lead-links";
import { expect, test } from "vitest";
import type { PendingPermission } from "@/types/shared";
import { nativeOnceAction, parseNativeOwnerCardReply, selectNativeOwnerCards } from "./native-owner-card-reply";

const id = "39913145-7854-4862-8e39-bdc53f86557b";
const edit: PendingPermission = {
  key: id, agentId: "worker",
  request: { id, provider: "acp", kind: "tool", name: "edit", detail: { type: "edit", filePath: "fixture.txt" },
    actions: [{ id: "forever", behavior: "allow", label: "Always" }, { id: "yes", behavior: "allow", label: "One time" }],
    metadata: { options: [{ optionId: "forever", kind: "allow_always" }, { optionId: "yes", kind: "allow_once" }] },
  },
};
const lead = (workspaceId: string) => ({ workspaceId, labels: { "paseo.role": "assistant" }, provider: "cursor" });
const worker = (serverId: string, workspaceId: string) => ({ workspaceId, provider: "cursor",
  labels: parentAddressLabels({ serverId, agentId: "sublead" }),
});
const session = (agents: Array<[string, ReturnType<typeof lead> | ReturnType<typeof worker> | (ReturnType<typeof lead> & { metadata: Record<string, unknown> })]>, pending = [edit]) =>
  ({ agents: new Map(agents), pendingPermissions: new Map(pending.map((item) => [item.key, item])), client: { isConnected: true } });

test("routes explicit Korean owner decisions to one native, scoped, linked card without promoting an ordinary reply", () => {
  const manager = { ...lead("management"), metadata: {
    [PROJECT_LEAD_LINKS_KEY]: ["sublead"],
    [REMOTE_PROJECT_LEADS_KEY]: [{ serverId: "mini", workspaceId: "target", agentId: "sublead", title: "Project Lead" }],
  } };
  const book = session([["manager", manager], ["sublead", lead("local")], ["worker", worker("book", "local")]]);
  const mini = session([["sublead", lead("target")], ["worker", worker("mini", "target")]]);
  expect(selectNativeOwnerCards("book", "manager", { book })).toMatchObject([{ serverId: "book", workspaceId: "local" }]);
  expect(selectNativeOwnerCards("book", "manager", { book: { ...book, pendingPermissions: new Map() }, mini }))
    .toMatchObject([{ serverId: "mini", workspaceId: "target" }]);
  expect(selectNativeOwnerCards("book", "manager", { book, mini })).toHaveLength(2); // one UUID across hosts is ambiguous
  const wrong = session([["sublead", lead("target")], ["worker", worker("mini", "another-workspace")]]);
  expect(selectNativeOwnerCards("book", "manager", { book: { ...book, pendingPermissions: new Map() }, mini: wrong })).toEqual([]);
  expect(parseNativeOwnerCardReply("응")).toBeNull();
  expect(parseNativeOwnerCardReply("승인 " + id + " 그리고 다른 것도")).toBeNull();
  expect(parseNativeOwnerCardReply("승인 " + id)).toEqual({ requestId: id, behavior: "allow" });
  expect(nativeOnceAction(edit, "allow")?.id).toBe("yes");
  expect(nativeOnceAction({ ...edit, request: { ...edit.request, metadata: { options: [{ optionId: "forever", kind: "allow_always" }] } } }, "allow")).toBeUndefined();
});


test("only offers a nested worker card within the linked root's registered project task worktree", () => {
  const manager = { ...lead("management"), metadata: {
    [REMOTE_PROJECT_LEADS_KEY]: [{ serverId: "mini", workspaceId: "target", agentId: "sublead", title: "Project Lead" }],
  } };
  const book = session([["manager", manager]], []);
  const mini = session([["sublead", lead("target")], ["worker", worker("mini", "task")]]);

  const metadata = { workspaceKind: "worktree", workspacePurpose: "task", parentWorkspaceId: "target" };
  expect(selectNativeOwnerCards("book", "manager", {
    book, mini: { ...mini, workspaces: new Map([
      ["target", { projectId: "project" }],
      ["task", { ...metadata, projectId: "project" }],
    ]) },
  })).toMatchObject([{ workspaceId: "task", rootWorkspaceId: "target", rootAgentId: "sublead" }]);
  expect(selectNativeOwnerCards("book", "manager", {
    book, mini: { ...mini, workspaces: new Map([
      ["target", { projectId: "project" }],
      ["task", { ...metadata, projectId: "unrelated" }],
    ]) },
  })).toEqual([]);
});
