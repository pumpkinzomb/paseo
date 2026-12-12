import { getParentAddressFromLabels } from "@getpaseo/protocol/agent-labels";
import type { AgentStorage } from "./agent-storage.js";
import type { WorkspaceRegistry } from "../workspace-registry.js";
import type { RemoteWorkspaceTaskProof } from "./remote-workspace-task-proof.js";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { writePrivateFileAtomic } from "../private-files.js";
import type { AcceptedRemoteAssignmentReceipt, RemoteAssignmentReceipts } from "./remote-assignment-receipts.js";

// Typed native event only. Never copies agent prose, prompt or credential.
export const remoteTaskOutcomeEventSchema = z.strictObject({
  id: z.string().regex(/^[a-f0-9]{64}$/u),
  assignmentId: z.uuid(),
  childAgentId: z.uuid(),
  childWorkspaceId: z.string().min(1).max(180),
  event: z.enum(["finished", "errored", "closed", "permission-required", "permission-resolved"]),
  requestId: z.uuid().optional(),
  createdAt: z.iso.datetime(),
}).refine(({ event, requestId }) => event.startsWith("permission-") === Boolean(requestId));
export type RemoteTaskOutcomeEvent = z.infer<typeof remoteTaskOutcomeEventSchema>;
export type RemoteTaskOutcomeInput = Pick<RemoteTaskOutcomeEvent, "assignmentId" | "childAgentId" | "childWorkspaceId" | "event" | "requestId"> & {
  observationId: string;
  proof: RemoteWorkspaceTaskProof;
};
const LIMIT = 256;
function exactProof(a: RemoteWorkspaceTaskProof, b: RemoteWorkspaceTaskProof) {
  return a.bindingId === b.bindingId && a.managerServerId === b.managerServerId &&
    a.managerAgentId === b.managerAgentId && a.leadServerId === b.leadServerId &&
    a.leadAgentId === b.leadAgentId && a.leadWorkspaceId === b.leadWorkspaceId && a.projectId === b.projectId;
}

/** Recheck the exact worker and native task-worktree ancestry immediately before publishing. */
export async function verifyRemoteOutcomeWorker(
  deps: { agents: Pick<AgentStorage, "get">; workspaces: Pick<WorkspaceRegistry, "get">; localServerId: string },
  receipt: AcceptedRemoteAssignmentReceipt,
  input: RemoteTaskOutcomeInput,
): Promise<boolean> {
  const proof = receipt.proof;
  if (proof.leadServerId !== deps.localServerId || !exactProof(proof, input.proof)) return false;
  const child = await deps.agents.get(input.childAgentId);
  if (!child || child.workspaceId !== input.childWorkspaceId || child.internal || child.background || child.owner)
    return false;
  const parent = getParentAddressFromLabels(child.labels, deps.localServerId);
  if (parent?.serverId !== deps.localServerId || parent.agentId !== proof.leadAgentId) return false;
  const visited = new Set<string>();
  let current = input.childWorkspaceId;
  while (!visited.has(current) && visited.size < 64) {
    visited.add(current);
    const workspace = await deps.workspaces.get(current);
    if (!workspace || workspace.projectId !== proof.projectId || workspace.archivedAt !== null ||
      workspace.untrustedSource || workspace.background) return false;
    if (current === proof.leadWorkspaceId) return true;
    if (workspace.kind !== "worktree" || workspace.workspacePurpose !== "task" ||
      !workspace.parentWorkspaceId || (workspace.creatorAgent &&
        (workspace.creatorAgent.agentId !== proof.leadAgentId || workspace.creatorAgent.serverId !== deps.localServerId)))
      return false;
    current = workspace.parentWorkspaceId;
  }
  return false;
}

const RETENTION_MS = 7 * 24 * 60 * 60_000;

export class RemoteWorkspaceTaskOutcomes {
  private readonly writers = new Map<string, Promise<void>>();
  private readonly listeners = new Map<string, Set<(event: RemoteTaskOutcomeEvent) => void>>();

  constructor(private readonly deps: {
    directory: string;
    receipts: Pick<RemoteAssignmentReceipts, "readAccepted">;
    verifyWorker(receipt: AcceptedRemoteAssignmentReceipt, input: RemoteTaskOutcomeInput): Promise<boolean>;
    now?: () => number;
    hasLivePermission?(childAgentId: string, requestId: string): boolean;
  }) {}

  private file(id: string) {
    return join(this.deps.directory, `${z.uuid().parse(id)}.json`);
  }

  private async readRows(assignmentId: string): Promise<RemoteTaskOutcomeEvent[]> {
    try {
      const rows = z.array(remoteTaskOutcomeEventSchema).max(LIMIT)
        .parse(JSON.parse(await readFile(this.file(assignmentId), "utf8")));
      const now = (this.deps.now ?? Date.now)();
      return rows.filter((row) =>
        row.assignmentId === assignmentId && Date.parse(row.createdAt) + RETENTION_MS > now);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  private live(event: RemoteTaskOutcomeEvent): boolean {
    return event.event !== "permission-required" || !this.deps.hasLivePermission ||
      Boolean(event.requestId && this.deps.hasLivePermission(event.childAgentId, event.requestId));
  }

  async snapshot(assignmentId: string): Promise<RemoteTaskOutcomeEvent[]> {
    return (await this.readRows(assignmentId)).filter((row) => this.live(row));
  }

  observe(assignmentId: string, listener: (event: RemoteTaskOutcomeEvent) => void): () => void {
    z.uuid().parse(assignmentId);
    const listeners = this.listeners.get(assignmentId) ?? new Set();
    this.listeners.set(assignmentId, listeners);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.listeners.delete(assignmentId);
    };
  }

  async resolvePermission(input: Omit<RemoteTaskOutcomeInput, "childWorkspaceId" | "event">) {
    const rows = await this.readRows(input.assignmentId);
    const exact = rows.find((row) => row.childAgentId === input.childAgentId &&
      row.event === "permission-required" && row.requestId === input.requestId);
    if (exact) await this.publish({ ...input, childWorkspaceId: exact.childWorkspaceId, event: "permission-resolved" });
  }

  async publish(input: RemoteTaskOutcomeInput): Promise<void> {
    const assignmentId = z.uuid().parse(input.assignmentId);
    const accepted = this.deps.receipts.readAccepted(assignmentId);
    if (!accepted || !exactProof(accepted.proof, input.proof) ||
      !(await this.deps.verifyWorker(accepted, input))) return;
    const previous = this.writers.get(assignmentId) ?? Promise.resolve();
    const operation = previous.then(async () => {
      const current = this.deps.receipts.readAccepted(assignmentId);
      if (!current || current.turnId !== accepted.turnId || current.fingerprint !== accepted.fingerprint ||
        !exactProof(current.proof, input.proof) ||
        !(await this.deps.verifyWorker(current, input))) return;
      const rows = await this.readRows(assignmentId);
      const id = createHash("sha256").update(JSON.stringify([
        assignmentId, current.proof.bindingId, input.childAgentId, input.childWorkspaceId,
        input.event, input.requestId ?? input.observationId,
      ])).digest("hex");
      if (rows.some((row) => row.id === id)) return;
      if (input.event === "permission-required" && rows.some((row) =>
        row.event === "permission-resolved" && row.childAgentId === input.childAgentId &&
        row.childWorkspaceId === input.childWorkspaceId && row.requestId === input.requestId)) return;
      const now = (this.deps.now ?? Date.now)();
      const row = remoteTaskOutcomeEventSchema.parse({
        id, assignmentId, childAgentId: input.childAgentId, childWorkspaceId: input.childWorkspaceId,
        event: input.event, ...(input.requestId ? { requestId: input.requestId } : {}),
        createdAt: new Date(now).toISOString(),
      });
      // Cancellation never loses to capacity: replace its own pending record,
      // keeping all other unresolved statuses and preserving a replay tombstone.
      const next = input.event === "permission-resolved"
        ? rows.filter((event) => !(event.event === "permission-required" &&
          event.childAgentId === row.childAgentId && event.childWorkspaceId === row.childWorkspaceId &&
          event.requestId === row.requestId))
        : rows;
      if (next.length >= LIMIT) throw Error("Remote worker outcome journal is full; original direct notice remains active.");
      await writePrivateFileAtomic(this.file(assignmentId), JSON.stringify([...next, row]));
      if (!this.live(row)) return;
      for (const notify of this.listeners.get(assignmentId) ?? []) {
        try { notify(row); } catch { /* the next attached snapshot is authoritative */ }
      }
    });
    const safeTail = operation.catch(() => undefined);
    this.writers.set(assignmentId, safeTail);
    try {
      await operation;
    } finally {
      if (this.writers.get(assignmentId) === safeTail) this.writers.delete(assignmentId);
    }
  }
}
