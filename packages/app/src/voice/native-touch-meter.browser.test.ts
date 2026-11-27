import { page } from "vitest/browser";
import { expect, it, vi } from "vitest";
import { createNativeTouchMeter } from "./native-touch-meter.web";
import type { NativeTouchObservation } from "./native-touch-policy";

it("observes actual owned streams, becomes unknown on suspension, and never stops the call tracks", async () => {
  const NativeContext = window.AudioContext;
  const graph = new NativeContext();
  const input = graph.createMediaStreamDestination();
  const output = graph.createMediaStreamDestination();
  const inputTone = graph.createOscillator();
  const outputTone = graph.createOscillator();
  const inputGain = graph.createGain();
  const outputGain = graph.createGain();
  inputGain.gain.value = 0.1;
  outputGain.gain.value = 0.1;
  inputTone.connect(inputGain).connect(input);
  outputTone.connect(outputGain).connect(output);
  const inputTrack = input.stream.getAudioTracks()[0];
  const outputTrack = output.stream.getAudioTracks()[0];
  const stopInput = vi.spyOn(inputTrack, "stop");
  const stopOutput = vi.spyOn(outputTrack, "stop");
  const observations: NativeTouchObservation[] = [];
  const contexts: AudioContext[] = [];
  class ObservingContext extends NativeContext {
    constructor() {
      super();
      contexts.push(this);
    }
  }
  vi.stubGlobal("AudioContext", ObservingContext);
  let meter: ReturnType<typeof createNativeTouchMeter> | undefined;
  const button = document.createElement("button");
  button.textContent = "Start owned audio observation";
  const startObservation = () => {
    void graph.resume();
    meter = createNativeTouchMeter(inputTrack, async (state) => {
      observations.push(state);
    });
    meter.output(outputTrack);
    inputTone.start();
    outputTone.start();
    meter.event({ type: "turn.done", turn: { role: "user" } });
    meter.event({ type: "turn.done", turn: { role: "assistant" } });
  };
  const resumeObservation = () => {
    void contexts[0].resume();
  };
  button.addEventListener("click", startObservation, { once: true });
  document.body.append(button);
  try {
    await page.getByRole("button", { name: button.textContent }).click();
    await vi.waitFor(
      () =>
        expect(observations.at(-1)).toEqual({ known: true, inputActive: true, outputActive: true }),
      { timeout: 5000 },
    );
    await contexts[0].suspend();
    await vi.waitFor(() => expect(observations.at(-1)?.known).toBe(false));
    // Resume by another genuine click, never an autoplay override.
    button.addEventListener("click", resumeObservation, { once: true });
    await page.getByRole("button", { name: button.textContent }).click();
    await vi.waitFor(() => expect(observations.at(-1)?.known).toBe(true));
    inputGain.gain.value = 0;
    outputGain.gain.value = 0;
    await vi.waitFor(
      () =>
        expect(observations.at(-1)).toEqual({
          known: true,
          inputActive: false,
          outputActive: false,
        }),
      { timeout: 5000 },
    );
    outputGain.gain.value = 0.1;
    meter!.event({ type: "turn.done", turn: { role: "user" } });
    meter!.event({ type: "turn.done", turn: { role: "assistant" } });
    await vi.waitFor(() => expect(observations.at(-1)?.outputActive).toBe(true));
    meter!.dispose();
    meter!.dispose();
    await vi.waitFor(() => expect(contexts[0].state).toBe("closed"));
    expect(stopInput).not.toHaveBeenCalled();
    expect(stopOutput).not.toHaveBeenCalled();
    expect(graph.state).toBe("running");
  } finally {
    meter?.dispose();
    inputTone.stop();
    outputTone.stop();
    inputTrack.stop();
    outputTrack.stop();
    await graph.close();
    button.removeEventListener("click", startObservation);
    button.removeEventListener("click", resumeObservation);
    button.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  }
}, 15000);
