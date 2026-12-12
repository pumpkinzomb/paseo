import { expect, it } from "vitest";
import { envelopeMessage, prepareAgentMessage, promptAddressingAudience, parseAgentMessage } from "./envelope.js";
import { cursorLeadIdentityContext, stripCursorLeadIdentityContext } from "../cursor-lead-identity.js";

it("distinguishes owner, colleague and mixed turns by their host-marked provenance", () => {
  const peer = envelopeMessage("오빠라는 표현은 사용자에게만 써", {
    kind: "agent-message", agentId: "other-lead", title: "검토 리드",
  }, "peer-id").prompt as string;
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
  const notice = envelopeMessage("Report ready", {
    kind: "agent-notification", event: "finished", agentId: "worker",
  }, "notification").prompt;
  expect(promptAddressingAudience(notice)).toBe("colleague");
  const event = envelopeMessage("Issue updated", {
    kind: "change-request-update", url: "https://example.com",
  }, "change").prompt;
  expect(promptAddressingAudience(event)).toBe("event");
  const persona = "Name is Sunny. Call the human owner 오빠.";
  const prefix = cursorLeadIdentityContext(persona, "colleague");
  expect(prefix).toContain(JSON.stringify(persona));
  expect(prefix).toContain("not the human owner");
  expect(prefix).toContain("colleague's title or neutral wording");
  expect(stripCursorLeadIdentityContext(prefix + "incoming")).toBe("incoming");
});
