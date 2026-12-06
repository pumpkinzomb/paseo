import { z } from "zod";
import type { NativeVoiceConnection, NativeVoiceEvent } from "../native-voice.js";
import { formatNativeTouchReaction } from "../native-touch-prompt.js";
import { formatAvatarGesturePrompt } from "../avatar-gesture-prompt.js";
interface RpcClient {
  request(method: string, params?: unknown, timeoutMs?: number): Promise<unknown>;
}
interface Owner {
  client: RpcClient;
  threadId: string;
  emit: (event: NativeVoiceEvent) => void;
  resolve: (sdp: string) => void;
  reject: (error: Error) => void;
  closed: boolean;
  ready: boolean;
  stopping?: Promise<void>;
  interactionEchoes: Set<string>;
}
const Envelope = z.object({
  threadId: z.string(),
  message: z.string().optional(),
  reason: z.string().nullable().optional(),
});
const SdpEvent = z.object({ threadId: z.string(), sdp: z.string().min(1) });
const TranscriptEvent = z.object({ threadId: z.string(), role: z.string(), text: z.string() });
const TranscriptDelta = z.object({
  threadId: z.string(),
  role: z.string(),
  delta: z.string().max(65536),
});

/** Ask the running provider for the transport version's actual catalog, not its schema enum. */
export async function listCodexV3Voices(client: RpcClient): Promise<string[]> {
  const catalog = z
    .object({ voices: z.object({ v3: z.array(z.string()) }) })
    .parse(await client.request("thread/realtime/listVoices", {}, 5000));
  return [...new Set(catalog.voices.v3)];
}

/** ChatGPT login supports WebRTC. The PCM WebSocket route requires separate API-key auth. */
export class CodexNativeVoice {
  private owner: Owner | null = null;
  get isActive(): boolean {
    return this.owner !== null;
  }

  async start(
    client: RpcClient,
    threadId: string,
    offerSdp: string,
    emit: (event: NativeVoiceEvent) => void,
    voice?: string,
    avatarReactions = false,
  ): Promise<NativeVoiceConnection> {
    if (this.owner)
      throw new Error("This Codex conversation already has an active voice connection");
    // Installed Codex schema exposes a version-specific list. Enum membership alone
    // does not establish that a voice is available to V3 or this account.
    if (voice) {
      const voices = await listCodexV3Voices(client);
      if (!voices.includes(voice))
        throw new Error(`Codex realtime V3 voice is unavailable: ${voice}`);
    }
    if (this.owner)
      throw new Error("This Codex conversation already has an active voice connection");
    let resolve!: (sdp: string) => void;
    let reject!: (error: Error) => void;
    const answer = new Promise<string>((yes, no) => {
      resolve = yes;
      reject = no;
    });
    // Notifications can reject before the start RPC acknowledgement arrives.
    void answer.catch(() => undefined);
    const owner: Owner = {
      client,
      threadId,
      emit,
      resolve,
      reject,
      closed: false,
      ready: false,
      interactionEchoes: new Set(),
    };
    this.owner = owner;
    const timer = setTimeout(() => reject(new Error("Codex voice signaling timed out")), 30000);
    try {
      await client.request(
        "thread/realtime/start",
        {
          threadId,
          version: "v3",
          transport: { type: "webrtc", sdp: offerSdp },
          outputModality: "audio",
          ...(voice ? { voice } : {}),
        },
        30000,
      );
      const answerSdp = await answer;
      if (owner.closed) throw new Error("Codex voice closed during startup");
      owner.ready = true;
      return {
        answerSdp,
        ...(avatarReactions
          ? {
              reactToInteraction: (async (input, signal) => {
                if (
                  signal.aborted ||
                  this.owner !== owner ||
                  owner.closed ||
                  owner.stopping ||
                  !owner.ready
                )
                  throw new Error("Native reaction owner is no longer active");
                await client.request(
                  "thread/realtime/appendSpeech",
                  { threadId, text: formatNativeTouchReaction(input) },
                  3000,
                );
                if (signal.aborted || this.owner !== owner || owner.closed || owner.stopping)
                  throw new Error("Native reaction owner changed during acceptance");
              }) satisfies NonNullable<NativeVoiceConnection["reactToInteraction"]>,
            }
          : {}),
        appendInteraction: async (input, signal) => {
          if (
            signal.aborted ||
            this.owner !== owner ||
            owner.closed ||
            owner.stopping ||
            !owner.ready
          )
            throw new Error("Native interaction owner is no longer active");
          const text = formatAvatarGesturePrompt(input);
          // Match only our own bounded input echo; it is audited separately as an action,
          // never displayed as words the user spoke. The model's audio is untouched.
          owner.interactionEchoes.add(text);
          while (owner.interactionEchoes.size > 32)
            owner.interactionEchoes.delete(owner.interactionEchoes.values().next().value!);
          await client.request(
            "thread/realtime/appendText",
            { threadId, role: "user", text },
            3000,
          );
          if (signal.aborted || this.owner !== owner || owner.closed || owner.stopping)
            throw new Error("Native interaction owner changed during delivery");
        },
        stop: () => {
          if (owner.stopping) return owner.stopping;
          if (owner.closed) return Promise.resolve();
          // Keep accepting completed transcripts until the bounded stop RPC settles.
          owner.stopping = (async () => {
            try {
              await client.request("thread/realtime/stop", { threadId }, 5000);
            } finally {
              owner.closed = true;
              if (this.owner === owner) this.owner = null;
            }
          })();
          return owner.stopping;
        },
      };
    } catch (error) {
      if (this.owner === owner) this.owner = null;
      const needsStop = !owner.closed;
      owner.closed = true;
      if (needsStop)
        await client.request("thread/realtime/stop", { threadId }, 5000).catch(() => undefined);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  handle(method: string, params: unknown): boolean {
    if (!method.startsWith("thread/realtime/")) return false;
    const owner = this.owner;
    const envelope = Envelope.safeParse(params);
    if (!owner || !envelope.success) return true;
    if (envelope.data.threadId !== owner.threadId || owner.closed) return true;
    if (method === "thread/realtime/sdp") {
      const parsed = SdpEvent.safeParse(params);
      if (parsed.success) owner.resolve(parsed.data.sdp);
    } else if (method === "thread/realtime/transcript/delta") {
      const parsed = TranscriptDelta.safeParse(params);
      if (parsed.success && owner.ready)
        owner.emit({ type: "transcript_delta", role: parsed.data.role, delta: parsed.data.delta });
    } else if (method === "thread/realtime/transcript/done") {
      this.emitTranscript(owner, params);
    } else if (method === "thread/realtime/error" || method === "thread/realtime/closed") {
      owner.closed = true;
      this.owner = null;
      const message = envelope.data.message ?? "Codex voice connection closed";
      if (!owner.ready) owner.reject(new Error(message));
      else if (method.endsWith("/error")) owner.emit({ type: "error", message });
      else
        owner.emit({
          type: "closed",
          reason: envelope.data.reason ?? null,
        });
    }
    return true;
  }
  private emitTranscript(owner: Owner, params: unknown): void {
    const parsed = TranscriptEvent.safeParse(params);
    if (
      parsed.success &&
      parsed.data.role === "user" &&
      owner.interactionEchoes.delete(parsed.data.text)
    )
      return;
    if (parsed.success && owner.ready)
      owner.emit({ type: "transcript", role: parsed.data.role, text: parsed.data.text });
  }

  fail(error: Error): void {
    const owner = this.owner;
    if (owner)
      this.handle("thread/realtime/error", { threadId: owner.threadId, message: error.message });
  }

  async close(): Promise<void> {
    const owner = this.owner;
    if (!owner) return;
    this.owner = null;
    owner.closed = true;
    owner.reject(new Error("Codex session closed"));
    try {
      await owner.client.request("thread/realtime/stop", { threadId: owner.threadId }, 5000);
    } finally {
      if (owner.ready) owner.emit({ type: "closed", reason: "Codex session closed" });
    }
  }
}
