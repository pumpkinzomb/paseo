export interface NativeTouchObservation {
  known: boolean;
  inputActive: boolean;
  outputActive: boolean;
}

/** Stream activity and generation ownership are separate from device playout. */
export class NativeTouchPolicy {
  private userTurn = false;
  private assistantTurn = false;
  private userCompleted = false;
  private activated = false;
  private inputUntil = 0;
  private outputUntil = 0;
  private quietSince: number | null = null;

  event(event: { type?: string; turn?: { role?: string }; item?: { text?: string } }): void {
    if (
      event.type === "input_transcript.added" ||
      (event.type === "turn.created" && event.turn?.role === "user")
    )
      this.userTurn = true;
    if (
      event.type === "output_transcript.added" ||
      (event.type === "turn.created" && event.turn?.role === "assistant")
    )
      this.assistantTurn = true;
    if (event.type === "turn.done" && event.turn?.role === "user") {
      this.userTurn = false;
      this.userCompleted = true;
    }
    if (event.type === "turn.done" && event.turn?.role === "assistant") {
      this.assistantTurn = false;
      this.activated ||= this.userCompleted;
    }
  }

  sample(now: number, input: number | null, output: number | null): NativeTouchObservation {
    if (input === null || output === null || !Number.isFinite(input) || !Number.isFinite(output)) {
      this.quietSince = null;
      return { known: false, inputActive: false, outputActive: false };
    }
    if (input >= 0.015) this.inputUntil = now + 400;
    if (output >= 0.008) this.outputUntil = now + 600;
    const inputActive = this.userTurn || now < this.inputUntil;
    const outputActive = this.assistantTurn || now < this.outputUntil;
    if (inputActive || outputActive) this.quietSince = null;
    else this.quietSince ??= now;
    return {
      known: this.activated,
      // Settling is an input/admission guard, NOT evidence of assistant output.
      // Otherwise user-only speech or observer recovery could release a cue reservation.
      inputActive: inputActive || this.quietSince === null || now - this.quietSince < 600,
      outputActive,
    };
  }
}
