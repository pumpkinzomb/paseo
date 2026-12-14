import { expect, it, vi } from "vitest";
import {
  dispatchRemoteApprovalReply,
  selectRemoteApprovalReply,
  isAffirmativeApprovalReply,
} from "./approval-reply";
import type { StreamItem } from "@/types/stream";
import type { PendingPermission } from "@/types/shared";

const command = "brew install node@22";
const tool: PendingPermission = {
  key: "p",
  agentId: "mini-lead",
  firstSeenAt: 100,
  request: { id: "p", kind: "tool", name: "CodexBash", provider: "codex", input: { command } },
};
const mini = {
  client: { host: "mini" },
  lead: { title: "Trader Lead", serverId: "mini", workspaceId: "trader", agentId: tool.agentId },
  permissions: [tool],
};
const ask = (text: string, time = 200): StreamItem => ({
  id: "ask",
  kind: "assistant_message",
  text,
  timestamp: new Date(time),
});
const exactAsk = ask("`Trader Lead`에서 `brew install node@22` 설치해도 돼?");
const notice = (serverId = "mini", request = "p"): StreamItem => ({
  id: `notice-${serverId}-${request}`,
  kind: "tool_call",
  timestamp: new Date(120),
  payload: {
    source: "agent",
    data: {
      provider: "codex",
      callId: "notification",
      name: "agent_message",
      status: "completed",
      error: null,
      detail: { type: "unknown", input: null, output: null },
      agentMessage: {
        event: "permission-required",
        sender: { id: "mini-lead", serverId },
        text: "A tool approval is needed.",
      },
      metadata: { permissionRequestId: request },
    },
  },
});
const anchored = [notice(), exactAsk];

const choose = (text: string, transcript: StreamItem[] = anchored, destinations = [mini]) =>
  selectRemoteApprovalReply(text, transcript, destinations);

it.each([
  "응",
  "ㅇㅇ",
  "응, 설치해줘",
  "네.",
  "좋아 진행해",
  "그렇게 해줘",
  "go ahead",
  "좋아요, 그대로 진행하세요",
  "진행해도 돼",
  "승인할게",
])("accepts an ordinary affirmative reply (%s) for the exact pending destination", (text) => {
  expect(choose(text)).toMatchObject({ destination: mini, permission: tool });
});

it.each(["응?", "응 근데 지금은 하지 마", "아니", "응 말고 대답해", "네코챗"])(
  "does not promote ambiguous or negative messages (%s)",
  (text) => expect(isAffirmativeApprovalReply(text)).toBe(false),
);

it("does not approve a stale, unrelated, changed, negative or two-part question", () => {
  const cases = [
    [ask("`Trader Lead`에서 `brew install node@22` 설치해도 돼?", 99)],
    [exactAsk, ask("지금 노트북 쓰고 있어?")],
    [ask("`Trader Lead`에 `brew install node@22 --force` 실행할까요?")],
    [ask("`Trader Lead`에 `brew install node@22` 승인하지 말고 기다려.")],
    [ask("`Trader Lead`에 `brew install node@22` 실행할까요? 아니면 취소할까요?")],
    [
      exactAsk,
      {
        kind: "user_message" as const,
        id: "user",
        text: "다른 거부터 보자",
        timestamp: new Date(300),
      },
    ],
  ];
  for (const transcript of cases) expect(choose("응", [notice(), ...transcript])).toBeNull();
});

it("does not let a decorative avatar event discard approval of the exact file copy", () => {
  const copy = "cp notes.txt notes-copy.txt";
  const target = {
    ...mini,
    permissions: [
      {
        ...tool,
        request: { ...tool.request, name: "Copy notes", input: { command: copy } },
      },
    ],
  };
  const avatar: StreamItem = {
    id: "avatar-reaction",
    kind: "assistant_message",
    source: "avatar_reaction",
    text: "🐾",
    timestamp: new Date(150),
  };
  const question = ask("`Trader Lead`에서 `cp notes.txt notes-copy.txt` 실행할까요?");
  expect(choose("응, 해도 돼", [notice(), avatar, question], [target])?.permission.request.id).toBe(
    "p",
  );
  expect(
    choose("응, 해도 돼", [notice(), ask("다른 이야기"), avatar, question], [target]),
  ).toBeNull();
  expect(choose("응, 해도 돼", [notice("other"), avatar, question], [target])).toBeNull();
});

it("preserves the exact host and request when matching commands are pending elsewhere", () => {
  const other = { ...mini, lead: { ...mini.lead, serverId: "other" } };
  expect(choose("응", anchored, [mini, other])?.destination.lead.serverId).toBe("mini");
  expect(choose("응", anchored, [other])).toBeNull();
  expect(choose("응", [exactAsk], [mini])).toBeNull();
  expect(
    choose("응", [notice(), ask("`Other lead`에서 `brew install node@22` 설치해도 돼?")], [mini]),
  ).toBeNull();
  expect(choose("응", [notice("mini", "closed"), exactAsk], [mini])).toBeNull();
  expect(choose("응", [notice(), notice("other"), exactAsk], [mini, other])).toBeNull();
  expect(
    choose("응", anchored, [
      {
        ...mini,
        permissions: [
          {
            ...tool,
            request: {
              ...tool.request,
              actions: [{ id: "always", label: "Always allow", behavior: "allow" }],
            },
          },
        ],
      },
    ]),
  ).toBeNull();
});

it("sends an ordinary yes as one owner reply to the destination, not as another command", async () => {
  const receipt = Promise.withResolvers<void>();
  const respondToPermissionAndWait = vi.fn(() => receipt.promise);
  const selection = selectRemoteApprovalReply("응", anchored, [
    { ...mini, client: { respondToPermissionAndWait } },
  ])!;
  const inFlight = new Set<string>();
  const first = dispatchRemoteApprovalReply(selection, inFlight);
  await dispatchRemoteApprovalReply(selection, inFlight);
  expect(respondToPermissionAndWait).toHaveBeenCalledExactlyOnceWith("mini-lead", "p", {
    behavior: "allow",
  });
  receipt.resolve();
  await first;
});
