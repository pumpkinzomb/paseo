import type { AvatarActionAudit } from "@getpaseo/protocol/avatar-gesture";
export type NativeVoiceEvent =
  | { type: "transcript_delta"; role: string; delta: string }
  | { type: "transcript"; role: string; text: string }
  | { type: "error"; message: string }
  | { type: "closed"; reason: string | null };

export interface NativeVoiceConnection {
  answerSdp: string;
  /** Optional actual provider user-input path. Never developer context or a second model. */
  appendInteraction?(input: AvatarActionAudit, signal: AbortSignal): Promise<void>;
  /** Host-framed, typed nonverbal reaction on this same call; acceptance is not hearing. */
  reactToInteraction?(input: AvatarActionAudit, signal: AbortSignal): Promise<void>;
  stop(): Promise<void>;
}
