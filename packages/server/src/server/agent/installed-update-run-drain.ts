import { getAgentStreamEventTurnId } from "./agent-sdk-types.js";
import type { AgentStreamEvent, ToolCallTimelineItem } from "./agent-sdk-types.js";
import type { AgentTimelineRow } from "./agent-timeline-store-types.js";
import type { AgentBackgroundWorkInput } from "./background-work/index.js";
import { isDeepStrictEqual } from "node:util";

interface DrainBaseline {
  turnId: string;
  rows: readonly AgentTimelineRow[];
  permissions: Iterable<string>;
  background: readonly AgentBackgroundWorkInput[];
}

function workIdentity(item: AgentBackgroundWorkInput): AgentBackgroundWorkInput {
  return {
    id: item.id,
    kind: item.kind,
    description: item.description,
    command: item.command || undefined,
    canStop: item.canStop || undefined,
  };
}

function sameTool(left: ToolCallTimelineItem, right: ToolCallTimelineItem): boolean {
  if (
    left.name !== right.name ||
    left.detail.type !== right.detail.type ||
    left.agentMessage ||
    right.agentMessage
  )
    return false;
  if (left.detail.type === "shell" && right.detail.type === "shell")
    return left.detail.command === right.detail.command && left.detail.cwd === right.detail.cwd;
  // Non-shell tools may report the end of an existing invocation. Do not
  // assume arbitrary output and semantic input fields are interchangeable.
  return right.status !== "running";
}

/** Only the original, still-identical tasks may remain as an owned roster shrinks. */
export class InstalledUpdateBackgroundInventory {
  private items: Map<string, AgentBackgroundWorkInput>;

  constructor(baseline: readonly AgentBackgroundWorkInput[]) {
    this.items = new Map(baseline.map((item) => [item.id, workIdentity(item)]));
  }

  accepts(items: AgentBackgroundWorkInput[] | null): boolean {
    // Loss of inventory is not a verified empty roster.
    if (!items) return false;
    const next = new Map(items.map((item) => [item.id, workIdentity(item)]));
    if (
      next.size !== items.length ||
      [...next].some(([id, item]) => !isDeepStrictEqual(this.items.get(id), item))
    )
      return false;
    this.items = next;
    return true;
  }
}

/** A monotonic drain of activity already owned by one authorized update stop.
 * AgentManager independently verifies the lease, exact runtime and run identity.
 */
export class InstalledUpdateRunDrain {
  private terminalSeen = false;
  private readonly tools = new Map<string, ToolCallTimelineItem>();
  private readonly permissions: Set<string>;
  private readonly background: InstalledUpdateBackgroundInventory;

  constructor(private readonly baseline: DrainBaseline) {
    this.permissions = new Set(baseline.permissions);
    this.background = new InstalledUpdateBackgroundInventory(baseline.background);
    for (const row of baseline.rows) {
      if (row.turnId === baseline.turnId && row.item.type === "tool_call")
        this.tools.set(row.item.callId, row.item);
    }
  }

  accepts(event: AgentStreamEvent, runStillExact: boolean): boolean {
    const tagged = getAgentStreamEventTurnId(event);
    if (tagged !== undefined && tagged !== this.baseline.turnId) return false;
    if (event.type === "background_work") return this.background.accepts(event.items);
    // Untagged transcript/progress cannot be attributed to this turn. A
    // provider's explicit interrupted marker can be attributed only while the
    // exact same subscribed runtime and tracked run are still live.
    if (
      tagged === undefined &&
      event.type === "permission_resolved" &&
      event.provider === "codex"
    ) {
      // The exact subscribed Codex session emits an untagged serverRequest/resolved
      // after correlating its native request and thread. Accept cancellation only.
      return (
        event.resolution.behavior === "deny" &&
        event.resolution.interrupt === true &&
        this.permissions.has(event.requestId)
      );
    }
    if (tagged === undefined)
      return (
        runStillExact &&
        !this.terminalSeen &&
        event.type === "turn_canceled" &&
        event.reason === "interrupted" &&
        this.markTerminal()
      );
    switch (event.type) {
      case "timeline":
        return this.acceptsTimeline(event.item);
      case "usage_updated":
        return true;
      case "turn_completed":
        return this.markTerminal();
      case "turn_canceled":
        return event.reason === "interrupted" && this.markTerminal();
      case "permission_resolved":
        return event.resolution.behavior === "deny" && this.permissions.has(event.requestId);
      default:
        return false;
    }
  }

  get observedTerminal(): boolean {
    return this.terminalSeen;
  }

  private markTerminal(): true {
    this.terminalSeen = true;
    return true;
  }

  private acceptsTimeline(item: Extract<AgentStreamEvent, { type: "timeline" }>["item"]): boolean {
    switch (item.type) {
      case "assistant_message":
      case "reasoning":
      case "todo":
        return true;
      case "tool_call": {
        const known = this.tools.get(item.callId);
        if (!known || !sameTool(known, item)) return false;
        if (item.status === "running" && (this.terminalSeen || known.status !== "running"))
          return false;
        this.tools.set(item.callId, item);
        return true;
      }
      default:
        return false;
    }
  }
}
