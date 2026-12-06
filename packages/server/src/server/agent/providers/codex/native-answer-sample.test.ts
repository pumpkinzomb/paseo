import { expect, test, vi } from "vitest";
import { sampleDetachedCodexAnswer } from "./native-answer-sample.js";

function fixture() {
  const controller = new AbortController();
  const boundary = {
    sourceThreadId: "source",
    latestTurnId: "latest",
    previousTurnId: "preceding",
    userText: "Original user question",
    cwd: "/fixture/workspace",
    model: "gpt-fixture",
    modelProvider: "native-fixture",
  };
  const events: string[] = [];
  const port = {
    request: vi.fn(async (method: string, _params: unknown, _timeoutMs: number) => {
      events.push(method);
      switch (method) {
        case "thread/goal/get":
          return { goal: null };
        case "thread/fork":
          return {
            thread: { id: "detached", forkedFromId: "source" },
            model: boundary.model,
            modelProvider: boundary.modelProvider,
          };
        case "thread/unsubscribe":
          return { status: "unsubscribed" };
        case "thread/delete":
          return {};
        default:
          throw new Error("Unexpected request: " + method);
      }
    }),
    sample: vi.fn(async (_params: unknown, _signal: AbortSignal) => {
      events.push("thread/sample");
      return { sourceTurnId: "preceding", responseId: "answer", text: " New answer " };
    }),
  };
  const verifySource = vi.fn(async () => {
    events.push("verify-source");
  });
  const verifyFork = vi.fn(async (_forkId: string, _expectedLastTurnId: string) => {
    events.push("verify-detached-prefix");
  });
  const onCleanupFailure = vi.fn();
  return {
    events,
    port,
    controller,
    boundary,
    verifySource,
    verifyFork,
    onCleanupFailure,
    run: (changes: { previousTurnId?: string | null } = {}) =>
      sampleDetachedCodexAnswer({
        port,
        boundary: { ...boundary, ...changes },
        verifySource,
        verifyFork,
        signal: controller.signal,
        onCleanupFailure,
      }),
  };
}

test("samples only an exact verified detached prefix, then removes only the temporary branch", async () => {
  const f = fixture();
  await expect(f.run()).resolves.toEqual({ text: "New answer", model: f.boundary.model });
  expect(f.events).toEqual([
    "verify-source",
    "thread/goal/get",
    "thread/fork",
    "thread/goal/get",
    "verify-detached-prefix",
    "verify-source",
    "thread/sample",
    "verify-source",
    "thread/unsubscribe",
    "thread/delete",
  ]);
  expect(f.port.request).toHaveBeenCalledWith(
    "thread/fork",
    expect.objectContaining({
      threadId: "source",
      beforeTurnId: "latest",
      model: f.boundary.model,
      modelProvider: f.boundary.modelProvider,
      deferGoalContinuation: true,
      approvalPolicy: "never",
      sandbox: "read-only",
    }),
    expect.any(Number),
  );
  expect(f.verifyFork).toHaveBeenCalledWith("detached", "preceding");
  expect(f.port.sample).toHaveBeenCalledExactlyOnceWith(
    {
      threadId: "detached",
      expectedTurnId: "preceding",
      prompt: f.boundary.userText,
      disableMcp: true,
      interruptOnCancel: true,
    },
    f.controller.signal,
  );
  expect(f.port.request.mock.calls.slice(-2).map(([method, params]) => [method, params])).toEqual([
    ["thread/unsubscribe", { threadId: "detached" }],
    ["thread/delete", { threadId: "detached" }],
  ]);
});

test("does not fall back to a live turn when the selected answer was the first turn", async () => {
  const f = fixture();
  await expect(f.run({ previousTurnId: null })).rejects.toThrow(/earlier completed/);
  expect(f.events).toEqual([]);
});

test("does not fork when a native goal could automatically resume", async () => {
  const f = fixture();
  f.port.request.mockResolvedValueOnce({ goal: { status: "active" } });
  await expect(f.run()).rejects.toThrow(/with a goal/);
  expect(f.port.request.mock.calls).toEqual([
    ["thread/goal/get", { threadId: "source" }, expect.any(Number)],
  ]);
  expect(f.port.sample).not.toHaveBeenCalled();
});

test("never treats the source as disposable if a native fork returns the same id", async () => {
  const f = fixture();
  f.port.request.mockResolvedValueOnce({ goal: null });
  f.port.request.mockResolvedValueOnce({ thread: { id: "source" } });
  await expect(f.run()).rejects.toThrow(/distinct/);
  expect(f.port.request.mock.calls.map(([method]) => method)).toEqual([
    "thread/goal/get",
    "thread/fork",
  ]);
});

test.each(["fork", "model", "null", "cancel", "stale"] as const)(
  "fails closed and deletes the detached branch when %s is not valid",
  async (failure) => {
    const f = fixture();
    if (failure === "fork") f.verifyFork.mockRejectedValueOnce(new Error("prefix differs"));
    if (failure === "model") {
      f.port.request.mockResolvedValueOnce({ goal: null });
      f.port.request.mockResolvedValueOnce({
        thread: { id: "detached", forkedFromId: "source" },
        model: "other",
        modelProvider: f.boundary.modelProvider,
      });
    }
    if (failure === "null")
      f.port.sample.mockResolvedValueOnce({
        sourceTurnId: "preceding",
        responseId: "tool",
        text: null as never,
      });
    if (failure === "cancel")
      f.port.sample.mockImplementationOnce(async () => {
        f.controller.abort();
        return { sourceTurnId: "preceding", responseId: "late", text: "late result" };
      });
    if (failure === "stale")
      f.verifySource
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error("source moved"));
    const messages = {
      fork: /prefix differs/,
      model: /changed the model/,
      null: /complete plain-text answer/,
      cancel: /canceled/,
      stale: /source moved/,
    };
    await expect(f.run()).rejects.toThrow(messages[failure]);
    if (failure === "fork" || failure === "model") expect(f.port.sample).not.toHaveBeenCalled();
    expect(f.port.request).toHaveBeenLastCalledWith(
      "thread/delete",
      { threadId: "detached" },
      expect.any(Number),
    );
  },
);
