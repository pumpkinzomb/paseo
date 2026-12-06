import { afterEach, expect, it, vi } from "vitest";
import type {
  AgentToolContext,
  PluginServerContext,
} from "@getpaseo/plugin/server";
import { gmailInboxTool, startGmailInbox } from "./server/gmail.js";
import type { GoogleHostService } from "./server/google-host.js";

const allowedId = "00000000-0000-4000-8000-000000000001";
const removedId = "00000000-0000-4000-8000-000000000002";

afterEach(() => vi.useRealTimers());

it("binds Gmail reads to the authenticated agent and rechecks identity before releasing data", async () => {
  const context = {
    agent: { id: allowedId },
    signal: new AbortController().signal,
  } as AgentToolContext;
  const result = {
    gap: false,
    checkedCount: 1,
    remaining: 0,
    sample: [
      {
        id: "message",
        from: "external",
        subject: "untrusted text",
        body: "discarded",
      },
    ],
  };
  const checkGmail = vi.fn(async () => result);
  const service = { checkGmail } as unknown as GoogleHostService;
  const active = vi.fn(async () => true);
  const tool = gmailInboxTool(service, active);
  expect(tool.input.safeParse({ agentId: removedId }).success).toBe(false);
  expect(await tool.execute({}, context)).toMatchObject({
    structuredContent: {
      contentTrust: "untrusted-email-metadata",
      sample: [{ id: "message", from: "external", subject: "untrusted text" }],
    },
  });
  expect(JSON.stringify(await tool.execute({}, context))).not.toContain(
    "discarded"
  );
  expect(checkGmail).toHaveBeenCalledWith({
    agentId: allowedId,
    source: "current-inbox",
    signal: context.signal,
  });
  active.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  expect(await tool.execute({}, context)).toMatchObject({ isError: true });
});

it("plain read grants never poll in the background, also prune deleted agents without exposing metadata", async () => {
  vi.useFakeTimers();
  const methods = new Map<string, (input: any) => Promise<unknown>>();
  const server = {
    builtinHost: { isAgentActive: async (id: string) => id === allowedId },
    handle: (
      contract: { name: string },
      handler: (input: unknown) => Promise<unknown>
    ) => methods.set(contract.name, handler),
  } as unknown as PluginServerContext;
  const gmailAccess = vi.fn(async () => [
    { agentId: allowedId, pending: 2, gap: false, subject: "sensitive" },
    { agentId: removedId, pending: 1, gap: true },
  ]);
  const changeGmailAccess = vi.fn(async () => []);
  const pollGmail = vi.fn(async () => {});
  const service = {
    gmailAccess,
    changeGmailAccess,
    pollGmail,
  } as unknown as GoogleHostService;
  const stop = startGmailInbox(server, service);
  try {
    expect(await methods.get("google.gmail.access")!({})).toEqual({
      state: "inactive",
      grants: [
        { agentId: allowedId, pending: 2, gap: false },
        { agentId: removedId, pending: 1, gap: true },
      ],
    });
    await expect(
      methods.get("google.gmail.change")!({ agentId: removedId, allowed: true })
    ).rejects.toThrow("GMAIL_AGENT_NOT_ACTIVE");
    expect(changeGmailAccess).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(changeGmailAccess).toHaveBeenCalledWith({
      agentId: removedId,
      allowed: false,
    });
    expect(pollGmail).not.toHaveBeenCalled();
  } finally {
    stop();
  }
  await vi.advanceTimersByTimeAsync(120_000);
  expect(pollGmail).not.toHaveBeenCalled();
});

it("delivers only trusted opaque wake events, retries explicit busy, and fences revoked or uncertain events", async () => {
  vi.useFakeTimers();
  const urgent = {
    agentId: allowedId,
    kind: "urgent" as const,
    eventId: "111111111111111111111111",
  };
  const digest = {
    agentId: allowedId,
    kind: "digest" as const,
    eventId: "222222222222222222222222",
  };
  const events = [urgent, digest];
  const pollGmail = vi.fn(async () => {});
  let authorized = true;
  let attempts = 0;
  const settleGmailWake = vi.fn(async (event: (typeof events)[number]) => {
    const index = events.findIndex(
      (pending) => pending.eventId === event.eventId
    );
    if (index >= 0) events.splice(index, 1);
  });
  const wakeForGmail = vi.fn(
    async ({
      stillAuthorized,
      ...event
    }: (typeof urgent | typeof digest) & {
      stillAuthorized: () => Promise<boolean>;
    }) => {
      expect(Object.keys(event).sort()).toEqual(["agentId", "eventId", "kind"]);
      expect(await stillAuthorized()).toBe(true);
      if (event.kind === "digest") return "uncertain";
      return ++attempts === 1 ? "retry" : "accepted";
    }
  );
  const server = {
    builtinHost: {
      isAgentActive: async () => true,
      isGmailLead: async (id: string) => id === allowedId,
      wakeForGmail,
    },
    handle: () => {},
  } as unknown as PluginServerContext;
  const service = {
    gmailAccess: async () => [
      {
        agentId: allowedId,
        pending: 2,
        gap: false,
        wake: { reviewNew: true, digest: null, urgentLabel: null },
      },
    ],
    pollGmail,
    gmailWakes: async () => [...events],
    authorizeGmailWake: async () => authorized,
    settleGmailWake,
  } as unknown as GoogleHostService;
  const stop = startGmailInbox(server, service);
  try {
    await vi.advanceTimersByTimeAsync(120_000);
    expect(pollGmail).toHaveBeenCalledTimes(1);
    expect(wakeForGmail).toHaveBeenCalledTimes(2);
    expect(settleGmailWake).toHaveBeenCalledExactlyOnceWith(
      digest,
      "uncertain"
    );
    await vi.advanceTimersByTimeAsync(120_000);
    expect(wakeForGmail).toHaveBeenCalledTimes(3);
    expect(settleGmailWake).toHaveBeenLastCalledWith(urgent, "accepted");
    expect(events).toEqual([]);
    events.push({ ...urgent, eventId: "333333333333333333333333" });
    authorized = false;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(wakeForGmail).toHaveBeenCalledTimes(3);
  } finally {
    stop();
  }
});

it("owner diagnostic distinguishes exact grants and attachments; only explicit ready checks probe the API", async () => {
  const methods = new Map<string, (input: any) => Promise<unknown>>();
  let attachment: "missing" | "not-open" | "attached" = "missing";
  const inspectGmailTool = vi.fn(() => attachment);
  const wakeForGmail = vi.fn();
  const server = {
    builtinHost: {
      isAgentActive: async () => true,
      inspectGmailTool,
      wakeForGmail,
    },
    handle: (
      contract: { name: string },
      handler: (input: unknown) => Promise<unknown>
    ) => methods.set(contract.name, handler),
  } as unknown as PluginServerContext;
  const diagnoseGmail = vi.fn(async ({ agentId, verify }) => ({
    stage: agentId === allowedId ? "ready" : "agent-not-granted",
    bridgeActive: false,
    verification: verify ? "passed" : "not-run",
    unexpectedContent: "never expose",
  }));
  const service = {
    diagnoseGmail,
    checkGmail: vi.fn(),
  } as unknown as GoogleHostService;
  const stop = startGmailInbox(server, service);
  const diagnose = methods.get("google.gmail.diagnose")!;
  try {
    expect(await diagnose({ agentId: removedId, verify: true })).toEqual({
      stage: "agent-not-granted",
      route: "none",
      verification: "not-run",
    });
    expect(inspectGmailTool).not.toHaveBeenCalled();
    expect(await diagnose({ agentId: allowedId, verify: true })).toEqual({
      stage: "reload-needed",
      route: "none",
      verification: "not-run",
    });
    expect(
      diagnoseGmail.mock.calls.every(([input]) => input.verify === false)
    ).toBe(true);
    attachment = "not-open";
    expect(await diagnose({ agentId: allowedId })).toMatchObject({
      stage: "agent-not-open",
    });
    attachment = "attached";
    expect(await diagnose({ agentId: allowedId })).toEqual({
      stage: "ready",
      route: "paseo-tool",
      verification: "not-run",
    });
    expect(await diagnose({ agentId: allowedId, verify: true })).toEqual({
      stage: "ready",
      route: "paseo-tool",
      verification: "passed",
    });
    expect(diagnoseGmail).toHaveBeenLastCalledWith({
      agentId: allowedId,
      verify: true,
    });
    expect(wakeForGmail).not.toHaveBeenCalled();
    expect(service.checkGmail).not.toHaveBeenCalled();
  } finally {
    stop();
  }
});

it("recommendation preview suppresses routine arrivals without waking the Lead", async () => {
  vi.useFakeTimers();
  const event = { agentId: allowedId, kind: "urgent" as const, eventId: "111111111111111111111111" };
  const wakeForGmail = vi.fn(async () => "accepted");
  const checkGmail = vi.fn().mockResolvedValueOnce({ recommendationCandidate: false })
    .mockResolvedValueOnce({ recommendationCandidate: true });
  const settleGmailWake = vi.fn(async () => {});
  const server = {
    builtinHost: {
      isAgentActive: async () => true,
      isGmailLead: async () => true,
      wakeForGmail,
    },
    handle: () => {},
  } as unknown as PluginServerContext;
  const service = {
    gmailAccess: async () => [{
      agentId: allowedId, pending: 1, gap: false,
      wake: { reviewNew: true, digest: null, urgentLabel: null, recommendations: { topics: [], muted: [] } },
    }],
    pollGmail: async () => {},
    gmailWakes: async () => [event],
    authorizeGmailWake: async () => true,
    settleGmailWake,
    checkGmail,
  } as unknown as GoogleHostService;
  const stop = startGmailInbox(server, service);
  try {
    await vi.advanceTimersByTimeAsync(120_000);
    expect(checkGmail).toHaveBeenCalledWith(expect.objectContaining({ previewEvent: event.eventId }));
    expect(wakeForGmail).not.toHaveBeenCalled();
    expect(settleGmailWake).toHaveBeenCalledWith(event, "accepted");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(wakeForGmail).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(event));
  } finally {
    stop();
  }
});

it("forwards an explicit live inbox lookup but rejects mixed automatic modes", async () => {
  const checkGmail = vi.fn(async () => ({
    source: "current-inbox", checkedCount: 1, remaining: 0, gap: false,
    moreInInbox: true, sample: [{ id: "visible", from: "", subject: "visible" }],
  }));
  const tool = gmailInboxTool({ checkGmail } as unknown as GoogleHostService, async () => true);
  expect(tool.input.safeParse({ source: "current-inbox", kind: "urgent" }).success).toBe(false);
  const signal = new AbortController().signal;
  const response = await tool.execute({ source: "current-inbox" }, {
    agent: { id: allowedId }, signal,
  } as AgentToolContext);
  expect(checkGmail).toHaveBeenCalledExactlyOnceWith({ agentId: allowedId, source: "current-inbox", signal });
  expect(response).toMatchObject({ structuredContent: { source: "current-inbox", moreInInbox: true } });
});


it("keeps both scheduled read modes off the default current inbox path", async () => {
  const checkGmail = vi.fn(async () => ({ checkedCount: 0, remaining: 0, gap: false, sample: [] }));
  const tool = gmailInboxTool({ checkGmail } as unknown as GoogleHostService, async () => true);
  const signal = new AbortController().signal;
  const context = { agent: { id: allowedId }, signal } as AgentToolContext;
  for (const kind of ["urgent", "digest"] as const) {
    expect(await tool.execute({ kind }, context)).toMatchObject({
      structuredContent: { source: "new-arrivals" },
    });
    expect(checkGmail).toHaveBeenLastCalledWith({ agentId: allowedId, signal, kind, source: "new-arrivals" });
  }
});
