import { NativeTouchPolicy, type NativeTouchObservation } from "./native-touch-policy";

interface ObservedTrack {
  track: MediaStreamTrack;
  source: MediaStreamAudioSourceNode;
  analyser: AnalyserNode;
  samples: Float32Array<ArrayBuffer>;
}

/** Observes existing call tracks only. Never captures, saves, routes or stops them. */
export function createNativeTouchMeter(
  input: MediaStreamTrack,
  report: (state: NativeTouchObservation) => Promise<void | "retryable">,
) {
  const policy = new NativeTouchPolicy();
  let context: AudioContext | null = null;
  let inputNode: ObservedTrack | null = null;
  let outputNode: ObservedTrack | null = null;
  let disposed = false;
  let failed = false;
  let pending: NativeTouchObservation | null = null;
  let sending = false;
  let transientFailures = 0;
  let awaitingNewInput = false;
  let previous = "";
  let lastSent = -Infinity;
  let lastTick = performance.now();
  let lastClock = -1;

  const disconnect = (node: ObservedTrack | null) => {
    node?.source.disconnect();
    node?.analyser.disconnect();
  };
  const observe = (track: MediaStreamTrack): ObservedTrack => {
    const source = context!.createMediaStreamSource(new MediaStream([track]));
    const analyser = context!.createAnalyser();
    analyser.fftSize = 2048;
    source.connect(analyser);
    return { track, source, analyser, samples: new Float32Array(analyser.fftSize) };
  };
  const level = (node: ObservedTrack | null): number | null => {
    if (!node || node.track.readyState !== "live" || node.track.muted) return null;
    node.analyser.getFloatTimeDomainData(node.samples);
    let sum = 0;
    for (const sample of node.samples) sum += sample * sample;
    return Math.sqrt(sum / node.samples.length);
  };
  const send = async () => {
    if (sending || failed || disposed) return;
    sending = true;
    try {
      while (pending) {
        if (disposed) break;
        const state = pending;
        pending = null;
        const result = await report(state);
        if (result === "retryable") {
          // One fresh-sample recovery, not the timed-out sample or any touch cue.
          pending = null;
          previous = "";
          awaitingNewInput = ++transientFailures >= 2;
          break;
        }
        transientFailures = 0;
      }
    } catch {
      // Never retry telemetry across socket/call loss. Host freshness expires closed.
      failed = true;
      pending = null;
      clearInterval(timer);
      disconnect(inputNode);
      disconnect(outputNode);
      void context?.close().catch(() => {});
    } finally {
      sending = false;
    }
  };
  const tick = () => {
    if (disposed || failed) return;
    const now = performance.now();
    const clock = context?.currentTime ?? -1;
    const fresh = now - lastTick <= 300 && clock > lastClock;
    lastTick = now;
    lastClock = clock;
    const observable =
      fresh && document.visibilityState === "visible" && context?.state === "running";
    const state = policy.sample(
      now,
      observable ? level(inputNode) : null,
      observable ? level(outputNode) : null,
    );
    const key = JSON.stringify(state);
    // At most 2 fresh-state heartbeats per second, only during this explicit call.
    if (!awaitingNewInput && (key !== previous || (state.known && now - lastSent >= 500))) {
      previous = key;
      lastSent = now;
      pending = state;
      void send();
    }
  };
  try {
    context = new AudioContext();
    inputNode = observe(input);
    void context.resume().catch(() => {
      /* Suspended/unsupported remains unknown. */
    });
  } catch {
    /* Existing voice continues with its quiet-context behavior. */
  }
  const timer = setInterval(tick, 100);
  tick();

  return {
    event(payload: unknown) {
      if (
        !payload ||
        typeof payload !== "object" ||
        !("type" in payload) ||
        typeof payload.type !== "string"
      )
        return;
      const turn =
        "turn" in payload &&
        payload.turn &&
        typeof payload.turn === "object" &&
        "role" in payload.turn &&
        typeof payload.turn.role === "string"
          ? { role: payload.turn.role }
          : undefined;
      if (!failed && payload.type === "turn.created" && turn?.role === "user") {
        awaitingNewInput = false;
        transientFailures = 0;
        previous = "";
      }
      policy.event({ type: payload.type, turn });
    },
    output(track: MediaStreamTrack) {
      if (disposed || !context) return;
      disconnect(outputNode);
      outputNode = null;
      try {
        outputNode = observe(track);
      } catch {
        /* Unknown blocks semantic output. */
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      pending = null;
      clearInterval(timer);
      disconnect(inputNode);
      disconnect(outputNode);
      void context?.close().catch(() => {});
    },
  };
}
