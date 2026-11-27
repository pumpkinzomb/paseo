// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createNativeTouchMeter } from "./native-touch-meter.web";

class TestContext {
  state = "running";
  get currentTime() {
    return performance.now() / 1000;
  }
  createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }));
  createAnalyser = vi.fn(() => ({
    fftSize: 2048,
    disconnect: vi.fn(),
    getFloatTimeDomainData: (samples: Float32Array) => samples.fill(0.1),
  }));
  resume = vi.fn(async () => {});
  close = vi.fn(async () => {
    this.state = "closed";
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
  vi.stubGlobal("AudioContext", TestContext);
  vi.stubGlobal(
    "MediaStream",
    class {
      private readonly tracks: MediaStreamTrack[];
      constructor(tracks: MediaStreamTrack[]) {
        this.tracks = tracks;
      }
      getTracks() {
        return this.tracks;
      }
    },
  );
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

class TestAudioTrack extends EventTarget implements MediaStreamTrack {
  readonly id = "owned-test-track";
  readonly kind = "audio";
  readonly label = "Owned synthetic test audio";
  readonly muted = false;
  contentHint = "";
  enabled = true;
  onended: MediaStreamTrack["onended"] = null;
  onmute: MediaStreamTrack["onmute"] = null;
  onunmute: MediaStreamTrack["onunmute"] = null;
  private state: MediaStreamTrackState = "live";
  private constraints: MediaTrackConstraints = {};
  get readyState(): MediaStreamTrackState {
    return this.state;
  }
  stop = vi.fn(() => {
    this.state = "ended";
  });
  clone(): MediaStreamTrack {
    return new TestAudioTrack();
  }
  getCapabilities(): MediaTrackCapabilities {
    return {};
  }
  getConstraints(): MediaTrackConstraints {
    return { ...this.constraints };
  }
  getSettings(): MediaTrackSettings {
    return { channelCount: 1, sampleRate: 48000 };
  }
  async applyConstraints(constraints: MediaTrackConstraints = {}): Promise<void> {
    this.constraints = { ...constraints };
  }
}

function track(): MediaStreamTrack {
  return new TestAudioTrack();
}

it("recovers one same-call telemetry timeout using a NEW observation, not the old unknown sample", async () => {
  const report = vi.fn().mockResolvedValueOnce("retryable").mockResolvedValue(undefined);
  const input = track(),
    output = track();
  const meter = createNativeTouchMeter(input, report);
  try {
    meter.output(output);
    meter.event({ type: "turn.done", turn: { role: "user" } });
    meter.event({ type: "turn.done", turn: { role: "assistant" } });
    await vi.advanceTimersByTimeAsync(100);
    expect(report.mock.calls[0][0].known).toBe(false);
    expect(report.mock.calls[1][0]).toEqual({ known: true, inputActive: true, outputActive: true });
    expect(input.stop).not.toHaveBeenCalled();
    expect(output.stop).not.toHaveBeenCalled();
  } finally {
    meter.dispose();
  }
});

it("bounds consecutive timeout recovery until new deliberate user input, never rearming rejected ownership", async () => {
  const report = vi
    .fn()
    .mockResolvedValueOnce("retryable")
    .mockResolvedValueOnce("retryable")
    .mockResolvedValue(undefined);
  const meter = createNativeTouchMeter(track(), report);
  try {
    meter.output(track());
    await vi.advanceTimersByTimeAsync(5000);
    expect(report).toHaveBeenCalledTimes(2);
    meter.event({ type: "turn.created", turn: { role: "user" } });
    await vi.advanceTimersByTimeAsync(100);
    expect(report).toHaveBeenCalledTimes(3);
  } finally {
    meter.dispose();
  }
  const denied = vi.fn().mockRejectedValue(new Error("Native voice activity owner changed"));
  const rejected = createNativeTouchMeter(track(), denied);
  try {
    await vi.advanceTimersByTimeAsync(5000);
    rejected.event({ type: "turn.created", turn: { role: "user" } });
    await vi.advanceTimersByTimeAsync(5000);
    expect(denied).toHaveBeenCalledOnce();
  } finally {
    rejected.dispose();
  }
});
