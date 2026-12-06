import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { fingerprintRequest, MessageReceipts } from "./index.js";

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
    send: async (beforeDispatch: () => Promise<void>) => {
      await beforeDispatch();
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
    send: async (beforeDispatch: () => Promise<void>) => {
      await beforeDispatch();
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

test("a send that fails before beforeDispatch can be retried with the same message", async () => {
  const { requests, directory } = await fixture();
  let available = false;
  let sends = 0;
  const input = {
    agentId: "agent",
    messageId: "message",
    request: {},
    send: async (beforeDispatch: () => Promise<void>) => {
      if (!available) throw new Error("mode change failed");
      await beforeDispatch();
      sends++;
    },
  };
  await expect(requests.send(input)).rejects.toThrow("mode change failed");
  available = true;
  await new MessageReceipts(directory).send(input);
  available = false;
  await requests.send(input);
  expect(sends).toBe(1);
});

test("a send that defers to the queue does not write a completed receipt until complete is called", async () => {
  const { requests, directory } = await fixture();
  let attempts = 0;
  const request = { prompt: "edit" };
  const input = {
    agentId: "agent",
    messageId: "deferred",
    request,
    send: async () => {
      attempts++;
      return "queued" as const;
    },
  };
  await requests.send(input);
  // Retrying before delivery completes is not suppressed by a premature completed receipt.
  await new MessageReceipts(directory).send(input);
  expect(attempts).toBe(2);

  // Once the queue completes delivery, retries observe the completed receipt.
  await requests.complete({
    agentId: "agent",
    messageId: "deferred",
    fingerprint: fingerprintRequest(request),
  });
  await new MessageReceipts(directory).send(input);
  expect(attempts).toBe(2);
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
    send: async (beforeDispatch: () => Promise<void>) => {
      await beforeDispatch();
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
