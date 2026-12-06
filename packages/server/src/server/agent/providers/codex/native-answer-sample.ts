import { z } from "zod";

const goalLookup = z.object({ goal: z.unknown() });
const forkReply = z.object({
  thread: z.object({ id: z.string().min(1), forkedFromId: z.string().min(1).optional() }),
  model: z.string().min(1),
  modelProvider: z.string().min(1),
});
const sampleReply = z.object({
  sourceTurnId: z.string().min(1),
  responseId: z.string().min(1),
  text: z.string().nullable().optional(),
});
const maxAnswerBytes = 24 * 1024;
const callTimeoutMs = 8_000;

interface NativeAnswerSamplePort {
  request(method: string, params: unknown, timeoutMs: number): Promise<unknown>;
  /** Must cancel the actual in-flight RPC by its JSON-RPC request ID, not launch a turn. */
  sample(
    params: {
      threadId: string;
      expectedTurnId: string;
      prompt: string;
      disableMcp: true;
      interruptOnCancel: true;
    },
    signal: AbortSignal,
  ): Promise<unknown>;
}

/** The session produces this proof only from complete, trusted, idle native text history. */
interface NativeAnswerSampleBoundary {
  sourceThreadId: string;
  latestTurnId: string;
  previousTurnId: string | null;
  userText: string;
  cwd: string;
  model: string;
  modelProvider: string;
}

function hasUnsupportedControl(text: string): boolean {
  for (const char of text) {
    const code = char.charCodeAt(0);
    if (code === 127 || (code < 32 && char !== "\t" && char !== "\n" && char !== "\r")) return true;
  }
  return false;
}

function assertAnswerSampleActive(signal: AbortSignal): void {
  if (signal.aborted) throw new Error("Answer regeneration was canceled.");
}

/**
 * Exact-version Codex prototype. Sampling the live source is forbidden: Codex
 * would include the old answer. A detached, verified prefix supplies the prior
 * completed native anchor. Sampling itself does not launch a regular turn or
 * dispatch a model-proposed tool call. Selection belongs to the caller.
 */
export async function sampleDetachedCodexAnswer(input: {
  port: NativeAnswerSamplePort;
  boundary: NativeAnswerSampleBoundary;
  signal: AbortSignal;
  verifySource: () => Promise<void>;
  verifyFork: (forkId: string, expectedLastTurnId: string) => Promise<void>;
  onCleanupFailure: (forkId: string) => void;
  prepareContext?: (forkId: string) => Promise<void>;
}): Promise<{ text: string; model: string }> {
  const { port, boundary, signal } = input;
  const { sourceThreadId, latestTurnId, previousTurnId, cwd, model, modelProvider, userText } =
    boundary;
  if (!previousTurnId || previousTurnId === latestTurnId)
    throw new Error("Native answer regeneration requires an earlier completed Codex turn.");
  const prompt = input.prepareContext
    ? "Answer the preceding user requests from the retained conversation and tool results. Return only text; do not request or invoke tools."
    : userText;
  if (!prompt.trim() || Buffer.byteLength(prompt) > 4_000)
    throw new Error("Native answer regeneration requires a bounded plain-text question.");
  assertAnswerSampleActive(signal);
  await input.verifySource();
  assertAnswerSampleActive(signal);

  const sourceGoal = goalLookup.parse(
    await port.request("thread/goal/get", { threadId: sourceThreadId }, callTimeoutMs),
  );
  if (sourceGoal.goal !== null)
    throw new Error("Native answer regeneration is unavailable in a Codex thread with a goal.");
  assertAnswerSampleActive(signal);

  let forkId: string | null = null;
  try {
    const rawFork = await port.request(
      "thread/fork",
      {
        threadId: sourceThreadId,
        beforeTurnId: latestTurnId,
        cwd,
        model,
        modelProvider,
        approvalPolicy: "never",
        sandbox: "read-only",
        deferGoalContinuation: true,
        config: {
          web_search: "disabled",
          features: {
            shell_tool: false,
            multi_agent: false,
            multi_agent_v2: false,
            apps: false,
            plugins: false,
          },
        },
        excludeTurns: true,
        ...(input.prepareContext ? { persistExtendedHistory: true } : {}),
      },
      callTimeoutMs,
    );
    const identity = forkReply.pick({ thread: true }).parse(rawFork).thread;
    if (identity.id === sourceThreadId || identity.forkedFromId !== sourceThreadId)
      throw new Error("Codex did not verify a distinct owned preview thread.");
    forkId = identity.id;
    const fork = forkReply.parse(rawFork);
    if (fork.model !== model || fork.modelProvider !== modelProvider)
      throw new Error("Codex changed the model or provider in the answer preview.");
    assertAnswerSampleActive(signal);
    const forkGoal = goalLookup.parse(
      await port.request("thread/goal/get", { threadId: forkId }, callTimeoutMs),
    );
    if (forkGoal.goal !== null) throw new Error("Codex retained a goal in the answer preview.");
    await input.verifyFork(forkId, previousTurnId);
    assertAnswerSampleActive(signal);
    await input.prepareContext?.(forkId);
    assertAnswerSampleActive(signal);
    await input.verifySource();
    assertAnswerSampleActive(signal);

    const result = sampleReply.parse(
      await port.sample(
        {
          threadId: forkId,
          expectedTurnId: previousTurnId,
          prompt,
          disableMcp: true,
          interruptOnCancel: true,
        },
        signal,
      ),
    );
    assertAnswerSampleActive(signal);
    if (result.sourceTurnId !== previousTurnId)
      throw new Error("Codex returned an answer for a different conversation boundary.");
    const text = result.text?.trim();
    if (!text || Buffer.byteLength(text) > maxAnswerBytes || hasUnsupportedControl(text))
      throw new Error("Codex did not return a complete plain-text answer.");
    await input.verifySource();
    assertAnswerSampleActive(signal);
    return { text, model: fork.model };
  } finally {
    if (forkId) {
      try {
        await port.request("thread/unsubscribe", { threadId: forkId }, callTimeoutMs);
      } catch {
        // Deletion may still succeed. Do not let a failed unsubscribe skip it.
      }
      try {
        z.object({})
          .strict()
          .parse(await port.request("thread/delete", { threadId: forkId }, callTimeoutMs));
      } catch {
        input.onCleanupFailure(forkId);
      }
    }
  }
}
