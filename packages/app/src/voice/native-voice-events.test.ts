import { NativeTouchPolicy } from "./native-touch-policy";
import { describe, expect, it, vi } from "vitest";
import { handleNativeVoiceEvent } from "./native-voice-events";

function setup() {
  return {
    signal: new AbortController().signal,
    negotiate: vi.fn(),
    stopRemote: vi.fn(),
    onSpeech: vi.fn(),
    onTranscript: vi.fn(),
    onPlaying: vi.fn(),
    onEnded: vi.fn(),
  };
}
describe("native realtime events", () => {
  it("handles the V3 transcript and turn events observed on the real connection", () => {
    const callbacks = setup();
    handleNativeVoiceEvent(
      {
        type: "input_transcript.added",
        item: { id: "input", type: "input_transcript", text: "Hello" },
        start_ms: 100,
        end_ms: 200,
      },
      callbacks,
    );
    handleNativeVoiceEvent({ type: "turn.created" }, callbacks);
    handleNativeVoiceEvent(
      { type: "output_transcript.added", item: { text: "Hello back" } },
      callbacks,
    );
    expect(callbacks.onTranscript).toHaveBeenCalledExactlyOnceWith("Hello");
    expect(callbacks.onSpeech).toHaveBeenCalledExactlyOnceWith(false);
    expect(callbacks.onPlaying).toHaveBeenCalledExactlyOnceWith(true);
    handleNativeVoiceEvent({ type: "turn.done" }, callbacks);
    expect(callbacks.onPlaying).toHaveBeenLastCalledWith(false);
  });
  it("reports expiration and backend errors", () => {
    const callbacks = setup();
    handleNativeVoiceEvent({ type: "session.closed", reason: "expired" }, callbacks);
    expect(callbacks.onEnded).toHaveBeenLastCalledWith(new Error("Native voice session expired"));
    handleNativeVoiceEvent({ type: "error", error: { message: "unavailable" } }, callbacks);
    expect(callbacks.onEnded).toHaveBeenLastCalledWith(new Error("unavailable"));
  });
  it("ignores malformed network messages", () => {
    const callbacks = setup();
    handleNativeVoiceEvent(null, callbacks);
    handleNativeVoiceEvent({ type: "input_transcript.added", item: { text: 42 } }, callbacks);
    expect(callbacks.onTranscript).not.toHaveBeenCalled();
    expect(callbacks.onEnded).not.toHaveBeenCalled();
  });
});

function activatedTouchPolicy() {
  const policy = new NativeTouchPolicy();
  policy.event({ type: "turn.created", turn: { role: "user" } });
  policy.event({ type: "turn.done", turn: { role: "user" } });
  policy.event({ type: "turn.created", turn: { role: "assistant" } });
  policy.event({ type: "turn.done", turn: { role: "assistant" } });
  return policy;
}
describe("native touch observed-stream quiet policy", () => {
  it("stays unknown before audio activation or with suspended/missing observations", () => {
    expect(new NativeTouchPolicy().sample(10000, 0, 0).known).toBe(false);
    const policy = activatedTouchPolicy();
    expect(policy.sample(0, 0, 0).inputActive).toBe(true);
    expect(policy.sample(600, 0, 0)).toEqual({
      known: true,
      inputActive: false,
      outputActive: false,
    });
    expect(policy.sample(700, null, 0).known).toBe(false);
    expect(policy.sample(701, 0, 0).inputActive).toBe(true);
  });
  it("holds actual output after user/assistant generation done and input before a scheduled gap", () => {
    const policy = activatedTouchPolicy();
    policy.sample(0, 0, 0);
    policy.sample(600, 0, 0);
    expect(policy.sample(700, 0, 0.1).outputActive).toBe(true);
    policy.event({ type: "turn.done", turn: { role: "user" } });
    policy.event({ type: "turn.done", turn: { role: "assistant" } });
    expect(policy.sample(1000, 0, 0.1).outputActive).toBe(true);
    expect(policy.sample(1100, 0.1, 0).inputActive).toBe(true);
  });
  it("keeps a speaking user busy even in a momentarily quiet audio frame", () => {
    const policy = activatedTouchPolicy();
    policy.event({ type: "turn.created", turn: { role: "user" } });
    expect(policy.sample(10000, 0, 0).inputActive).toBe(true);
  });
});

it("does not label user-only speech or observer recovery as an assistant output cycle", () => {
  const policy = activatedTouchPolicy();
  policy.sample(0, 0, 0);
  policy.sample(600, 0, 0);
  expect(policy.sample(700, 0.1, 0).outputActive).toBe(false);
  expect(policy.sample(1400, 0, 0).outputActive).toBe(false);
  expect(policy.sample(2100, 0, 0)).toEqual({
    known: true,
    inputActive: false,
    outputActive: false,
  });
  expect(policy.sample(2200, null, null).known).toBe(false);
  expect(policy.sample(2300, 0, 0)).toEqual({
    known: true,
    inputActive: true,
    outputActive: false,
  });
});
