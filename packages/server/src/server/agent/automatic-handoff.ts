import { createHash } from "node:crypto";
import type { OwnerMemory } from "./owner-memory.js";
import type { LeadContextCheckpoint, LeadContextNote } from "./lead-context.js";

type Pending = () => Promise<void>;
interface HandoffState {
  busy?: Promise<void>;
  latest?: Pending;
  digest?: string;
  last?: number;
  attempted?: string;
}

export class AutomaticHandoff {
  private readonly sessions = new WeakMap<object, HandoffState>();
  async run(
    session: object,
    pressureOnly: boolean,
    store: OwnerMemory,
    agentId: string,
    sessionId: string,
    prior: LeadContextCheckpoint | undefined,
    active: () => boolean,
    generate: (data: string) => Promise<LeadContextNote | undefined>,
    save: (checkpoint: LeadContextCheckpoint) => Promise<void>,
  ) {
    if (!active()) return;
    const state: HandoffState = this.sessions.get(session) ?? {};
    this.sessions.set(session, state);
    const execute = async () => {
      if (!active()) return;
      const read = () => store.readHandoff(agentId, sessionId, prior);
      const data = await read();
      if (!data || !active()) return;
      const digest = createHash("sha256")
        .update(JSON.stringify([sessionId, data.turns]))
        .digest("hex");
      if (state.digest === digest) return;
      // Loading and completion can describe the same failed handoff.
      if (
        state.attempted === digest &&
        state.last !== undefined &&
        Date.now() - state.last < 300000
      )
        return;
      state.attempted = digest;
      state.last = Date.now();
      const input = JSON.stringify(data);
      const note = await generate(input);
      if (!active()) return;
      if (!note) throw new Error("No usable handoff was generated");
      const current = await read();
      if (!current || !active() || JSON.stringify(current) !== input) return;
      await save({ ...note, sessionId, savedAt: new Date().toISOString() });
      state.digest = digest;
    };
    // A newer turn can finish during inference. Collapse its events to one
    // fresh read rather than dropping the completion or saving stale work.
    if (state.busy) {
      state.latest = execute;
      return state.busy;
    }
    if (pressureOnly && state.last && Date.now() - state.last < 300000) return;
    const drain = async () => {
      try {
        let pending: Pending | undefined = execute;
        while (pending) {
          state.latest = undefined;
          try {
            await pending();
          } catch (error) {
            if (!state.latest) throw error;
          }
          pending = state.latest;
        }
      } finally {
        state.busy = undefined;
      }
    };
    state.busy = drain();
    return state.busy;
  }
}
