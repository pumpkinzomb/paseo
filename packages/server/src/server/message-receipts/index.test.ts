import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { MessageReceipts } from "./index.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});
async function fixture() {
  const directory = await mkdtemp(path.join(tmpdir(), "agent-requests-"));
  directories.push(directory);
  return { directory, requests: new MessageReceipts(directory) };
}

test("message retries survive reconstruction without submitting twice", async () => {
  const { requests, directory } = await fixture();
  let deliveries = 0;
  const input = {
    agentId: "agent",
    messageId: "arrival",
    request: { text: "hello" },
    send: async () => {
      deliveries++;
    },
  };
  await Promise.all([requests.send(input), requests.send(input)]);
  await new MessageReceipts(directory).send(input);
  expect(deliveries).toBe(1);
  await requests.send({ ...input, agentId: "another" });
  expect(deliveries).toBe(2);
});

test("ambiguous provider delivery is never blindly replayed after restart", async () => {
  const { requests, directory } = await fixture();
  let deliveries = 0;
  const input = {
    agentId: "agent",
    messageId: "arrival",
    request: {},
    send: async () => {
      deliveries++;
      throw new Error("connection lost");
    },
  };
  await expect(requests.send(input)).rejects.toThrow("connection lost");
  await expect(new MessageReceipts(directory).send(input)).rejects.toThrow(
    "agent_request_outcome_unknown",
  );
  expect(deliveries).toBe(1);
});

test("failed local message preparation does not leave an ambiguous receipt", async () => {
  const { requests, directory } = await fixture();
  let available = false;
  let sends = 0;
  const input = {
    agentId: "agent",
    messageId: "message",
    request: {},
    prepare: async () => {
      if (!available) throw new Error("load failed");
    },
    send: async () => {
      sends++;
    },
  };
  await expect(requests.send(input)).rejects.toThrow("load failed");
  available = true;
  await new MessageReceipts(directory).send(input);
  available = false;
  await requests.send(input);
  expect(sends).toBe(1);
});

test("restart recovers only definitely unsent context input in receipt order", async () => {
  const { directory, requests } = await fixture();
  const store = (messageId: string, sending = false) =>
    requests.send({
      agentId: "lead",
      messageId,
      request: { text: messageId },
      send: async ({ markQueued, markDispatching }) => {
        await markQueued({
          request: {
            type: "send_agent_message_request",
            requestId: messageId,
            agentId: "lead",
            text: messageId,
            messageId,
          },
          provider: "pi",
          sessionId: "native",
          queuedAt: 100,
        });
        if (sending) await markDispatching();
        throw new Error("simulated restart");
      },
    });
  await expect(store("first")).rejects.toThrow("simulated restart");
  await expect(store("second")).rejects.toThrow("simulated restart");
  await expect(store("uncertain", true)).rejects.toThrow("simulated restart");
  const delivered: string[] = [];
  const recovered = new MessageReceipts(directory);
  const callbacks = {
    canDispatch: async () => true,
    dispatch: async ({ request }: { request: { text: string } }) => {
      delivered.push(request.text);
    },
    onError: (error: unknown) => {
      throw error;
    },
  };
  await recovered.recoverQueued(callbacks);
  await recovered.recoverQueued(callbacks);
  expect(delivered).toEqual(["first", "second"]);
});

test("an automatic successor and its original segment share one receipt across reconnect", async () => {
  const { requests, directory } = await fixture();
  const sent: string[] = [];
  const reported: string[] = [];
  let destination = "";
  const input = {
    agentId: "original",
    receiptOwnerAgentId: "original",
    messageId: "same-user-input",
    request: { text: "continue" },
    prepareDestination: async () => "successor",
    onDestination: (id: string) => {
      reported.push(id);
      destination = id;
    },
    send: async () => {
      sent.push(destination);
    },
  };
  await requests.send(input);
  await new MessageReceipts(directory).send({
    ...input,
    agentId: "successor",
    prepareDestination: async () => {
      throw new Error("Completed input must not be routed again");
    },
  });
  expect(sent).toEqual(["successor"]);
  expect(reported).toEqual(["successor", "successor"]);
});

test("a committed handoff can recover before dispatch but never retries ambiguous successor dispatch", async () => {
  const { requests, directory } = await fixture();
  let target: string | undefined;
  let creates = 0;
  let deliveries = 0;
  const input = {
    agentId: "original",
    receiptOwnerAgentId: "original",
    messageId: "handoff-input",
    request: { text: "continue" },
    prepareDestination: async () => {
      if (target) return target;
      creates++;
      target = "successor";
      throw new Error("interrupted after durable successor before admission");
    },
    send: async () => {
      deliveries++;
      throw new Error("transport lost");
    },
  };
  await expect(requests.send(input)).rejects.toThrow("interrupted after durable successor");
  await expect(new MessageReceipts(directory).send(input)).rejects.toThrow("transport lost");
  await expect(new MessageReceipts(directory).send({ ...input, agentId: "successor" })).rejects.toThrow(
    "agent_request_outcome_unknown",
  );
  expect(creates).toBe(1);
  expect(deliveries).toBe(1);
});
