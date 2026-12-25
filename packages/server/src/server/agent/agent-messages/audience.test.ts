import { withAvatarContext, withAvatarDialogue } from "../avatar-context.js";
import { withLeadObjective } from "../lead-objective.js";
import { expect, it } from "vitest";
import {
  envelopeMessage,
  prepareAgentMessage,
  promptAddressingAudience,
  parseAgentMessage,
} from "./envelope.js";
import {
  cursorLeadIdentityContext,
  stripCursorLeadIdentityContext,
} from "../cursor-lead-identity.js";

it("distinguishes owner, colleague and mixed turns by their host-marked provenance", () => {
  const peer = envelopeMessage(
    "오빠라는 표현은 사용자에게만 써",
    {
      kind: "agent-message",
      agentId: "other-lead",
      title: "검토 리드",
    },
    "peer-id",
  ).prompt as string;
  const owner = envelopeMessage("써니야", null, "owner-id").prompt as string;
  expect(peer).toContain('addressing-audience="colleague"');
  expect(owner).toContain('addressing-audience="owner"');
  expect(promptAddressingAudience(peer)).toBe("colleague");
  expect(promptAddressingAudience("써니야")).toBe("owner");
  expect(promptAddressingAudience(peer + "\n\n" + owner)).toBe("mixed");
  expect(parseAgentMessage(peer)?.text).toBe("오빠라는 표현은 사용자에게만 써");
  expect(promptAddressingAudience(prepareAgentMessage(peer).prompt)).toBe("owner");
});

it("keeps the original Soul but places audience rules outside it, including for events", () => {
  const notice = envelopeMessage(
    "Report ready",
    {
      kind: "agent-notification",
      event: "finished",
      agentId: "worker",
    },
    "notification",
  ).prompt;
  expect(promptAddressingAudience(notice)).toBe("colleague");
  const event = envelopeMessage(
    "Issue updated",
    {
      kind: "change-request-update",
      url: "https://example.com",
    },
    "change",
  ).prompt;
  expect(promptAddressingAudience(event)).toBe("event");
  const persona = "Name is Sunny. Call the human owner 오빠.";
  const prefix = cursorLeadIdentityContext(persona, "colleague");
  expect(prefix).toContain(JSON.stringify(persona));
  expect(prefix).toContain("not the human owner");
  expect(prefix).toContain("colleague's title or neutral wording");
  expect(prefix).toContain("Neko Agent Lead");
  expect(
    stripCursorLeadIdentityContext(prefix.replace("Neko Agent Lead", "Paseo Lead") + "incoming"),
  ).toBe("incoming");
  expect(stripCursorLeadIdentityContext(prefix + "incoming")).toBe("incoming");
});

it("preserves provenance inside the host's goal and avatar decorations", () => {
  const peer = envelopeMessage("작업 결과", {
    kind: "agent-message",
    agentId: "lead",
    serverId: "remote",
  }).prompt as string;
  const worker = envelopeMessage("검토 완료", {
    kind: "agent-notification",
    agentId: "worker",
    event: "finished",
  }).prompt as string;
  const owner = envelopeMessage("써니야", null).prompt as string;
  const decorate = (text: string) =>
    withLeadObjective(
      withAvatarContext(
        withAvatarDialogue(text, [{ text: "오빠", timestamp: "2026-12-14T02:00:00Z" }]),
        true,
      ),
      { revision: 1, objective: "검토" },
    );
  expect(promptAddressingAudience(decorate(peer))).toBe("colleague");
  expect(promptAddressingAudience(decorate(worker))).toBe("colleague");
  expect(promptAddressingAudience(decorate(peer + "\n\n" + owner))).toBe("mixed");
  expect(promptAddressingAudience(decorate(owner))).toBe("owner");
  expect(promptAddressingAudience([{ type: "text", text: decorate(peer) as string }])).toBe(
    "colleague",
  );
  expect(promptAddressingAudience(decorate(prepareAgentMessage(peer).prompt as string))).toBe(
    "owner",
  );
});
