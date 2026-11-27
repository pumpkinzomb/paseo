import { expect, test } from "vitest";
import { formatAgentMessage, prepareAgentMessage, projectAgentMessages } from "./envelope.js";

const received = formatAgentMessage({
  id: "test-result",
  text: "Synthetic result",
  source: { kind: "agent-notification", agentId: "child", event: "finished" },
});

test("only an identified provider input can confirm the delivered notification", () => {
  const input = { type: "user_message" as const, text: received };
  expect(projectAgentMessages({ ...input, messageId: "native" })).toMatchObject([
    { type: "tool_call", name: "agent_message", status: "completed" },
  ]);
  expect(projectAgentMessages({ ...input, messageId: "native" })[0]).not.toHaveProperty("metadata");
  expect(projectAgentMessages(input, { providerInput: true })[0]).not.toHaveProperty("metadata");
  expect(
    projectAgentMessages({ ...input, messageId: "native" }, { providerInput: true }),
  ).toMatchObject([{ metadata: { providerInputConfirmed: true } }]);
  const quoted = prepareAgentMessage(received, undefined, "human").prompt;
  if (typeof quoted !== "string") throw new Error("Invalid fixture");
  expect(
    projectAgentMessages({ ...input, text: quoted, messageId: "native" }, { providerInput: true }),
  ).toMatchObject([{ type: "user_message" }]);
});
