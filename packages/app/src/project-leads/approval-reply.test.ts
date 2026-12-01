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
const exactAsk = ask("맥미니에서 `brew install node@22` 설치해도 돼?");
const choose = (text: string, transcript: StreamItem[] = [exactAsk], destinations = [mini]) =>
  selectRemoteApprovalReply(text, transcript, destinations);

it.each(["응", "ㅇㅇ", "응, 설치해줘", "네.", "좋아 진행해", "그렇게 해줘", "go ahead"])(
  "accepts an ordinary affirmative reply (%s) for the exact pending destination",
  (text) => {
    expect(choose(text)).toMatchObject({ destination: mini, permission: tool });
  },
);

it.each(["응?", "응 근데 지금은 하지 마", "아니", "응 말고 대답해", "네코챗"])(
  "does not promote ambiguous or negative messages (%s)",
  (text) => expect(isAffirmativeApprovalReply(text)).toBe(false),
);

it("does not approve a stale, unrelated, changed, negative or two-part question", () => {
  const cases = [
    [ask("맥미니에서 `brew install node@22` 설치해도 돼?", 99)],
    [exactAsk, ask("지금 노트북 쓰고 있어?")],
    [ask("맥미니에 `brew install node@22 --force` 실행할까요?")],
    [ask("맥미니에 `brew install node@22` 승인하지 말고 기다려.")],
    [ask("맥미니에 `brew install node@22` 실행할까요? 아니면 취소할까요?")],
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
  for (const transcript of cases) expect(choose("응", transcript)).toBeNull();
});

it("rejects identical pending actions on two hosts and rules that outlive one invocation", () => {
  expect(
    choose("응", [exactAsk], [mini, { ...mini, lead: { ...mini.lead, serverId: "other" } }]),
  ).toBeNull();
  expect(
    choose(
      "응",
      [exactAsk],
      [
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
      ],
    ),
  ).toBeNull();
});

it("sends an ordinary yes as one owner reply to the destination, not as another command", async () => {
  const receipt = Promise.withResolvers<void>();
  const respondToPermissionAndWait = vi.fn(() => receipt.promise);
  const selection = selectRemoteApprovalReply(
    "응",
    [exactAsk],
    [{ ...mini, client: { respondToPermissionAndWait } }],
  )!;
  const inFlight = new Set<string>();
  const first = dispatchRemoteApprovalReply(selection, inFlight);
  await dispatchRemoteApprovalReply(selection, inFlight);
  expect(respondToPermissionAndWait).toHaveBeenCalledExactlyOnceWith("mini-lead", "p", {
    behavior: "allow",
  });
  receipt.resolve();
  await first;
});
