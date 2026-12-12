import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { writePrivateFileAtomicSync } from "../private-files.js";
import type { RemoteWorkspaceTaskProof } from "./remote-workspace-task-proof.js";

export const remoteWorkspaceTaskProofSchema = z.strictObject({
  bindingId: z.string(),
  managerServerId: z.string(),
  managerAgentId: z.string(),
  leadServerId: z.string(),
  leadAgentId: z.string(),
  leadWorkspaceId: z.string(),
  projectId: z.string(),
});
export const remoteManagerAssignmentPinSchema = remoteWorkspaceTaskProofSchema.extend({ assignmentId: z.uuid() });
export type RemoteManagerAssignmentPin = z.infer<typeof remoteManagerAssignmentPinSchema>;

export function sameRemoteManagerAssignment(left: RemoteManagerAssignmentPin, right: RemoteManagerAssignmentPin): boolean {
  return JSON.stringify(remoteManagerAssignmentPinSchema.parse(left)) === JSON.stringify(remoteManagerAssignmentPinSchema.parse(right));
}
const receiptSchema = z.strictObject({
  assignmentId: z.uuid(),
  messageId: z.uuid(),
  proof: remoteWorkspaceTaskProofSchema,
  fingerprint: z.string(),
  state: z.enum(["outcome_unknown", "queued", "rejected", "accepted"]),
  acceptedAt: z.iso.datetime().optional(),
  turnId: z.string().optional(),
});
export type RemoteAssignmentReceipt = z.infer<typeof receiptSchema>;
export type AcceptedRemoteAssignmentReceipt = RemoteAssignmentReceipt & {
  state: "accepted"; acceptedAt: string; turnId: string;
};

/** Native private journal. No prompt, secret, server reply or provider output is stored here. */
export class RemoteAssignmentReceipts {
  private readonly live = new Set<string>();

  constructor(private readonly directory: string) {}

  private file(id: string): string {
    return join(this.directory, `${z.uuid().parse(id)}.json`);
  }

  read(id: string): RemoteAssignmentReceipt | undefined {
    try {
      const receipt = receiptSchema.parse(JSON.parse(readFileSync(this.file(id), "utf8")));
      // An interrupted pending queue loses its in-memory dispatch authorization.
      return receipt.state === "queued" && !this.live.has(id)
        ? { ...receipt, state: "outcome_unknown" }
        : receipt;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  list(): readonly RemoteAssignmentReceipt[] {
    try {
      return readdirSync(this.directory).flatMap((name) => {
        const id = name.endsWith(".json") ? name.slice(0, -5) : "";
        if (!z.uuid().safeParse(id).success) return [];
        const receipt = this.read(id);
        return receipt ? [receipt] : [];
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  readAccepted(id: string): AcceptedRemoteAssignmentReceipt | null {
    const receipt = this.read(id);
    if (receipt?.state !== "accepted" || !receipt.turnId || !receipt.acceptedAt) return null;
    return { ...receipt, state: "accepted", acceptedAt: receipt.acceptedAt, turnId: receipt.turnId };
  }

  stage(proof: RemoteWorkspaceTaskProof, assignmentId: string, prompt: string) {
    const fingerprint = createHash("sha256").update(JSON.stringify([proof, prompt])).digest("hex");
    const existing = this.read(assignmentId);
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw Error("Remote assignment request key conflict.");
      return { existing: true, record: existing };
    }
    let count = 0;
    try {
      count = readdirSync(this.directory).filter((name) => name.endsWith(".json")).length;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (count >= 1024) throw Error("Remote assignment journal capacity reached.");
    const record: RemoteAssignmentReceipt = {
      assignmentId, messageId: assignmentId, proof, fingerprint, state: "outcome_unknown",
    };
    this.write(record);
    this.live.add(assignmentId);
    return { existing: false, record };
  }

  update(id: string, state: "queued" | "rejected"): void {
    const record = this.read(id);
    if (!record || record.state === "accepted" || record.state === "rejected") return;
    if (state === "queued" && !this.live.has(id)) return;
    this.write({ ...record, state });
    if (state === "rejected") this.live.delete(id);
  }

  markUncertain(id: string): void {
    this.live.delete(id);
    const record = this.read(id);
    if (record?.state === "outcome_unknown") this.write(record);
  }

  accept(id: string, turnId: string): void {
    const record = this.read(id);
    if (!record || record.state === "rejected" || record.state === "accepted") return;
    this.write({ ...record, state: "accepted", turnId, acceptedAt: new Date().toISOString() });
    this.live.delete(id);
  }

  private write(receipt: RemoteAssignmentReceipt) {
    writePrivateFileAtomicSync(this.file(receipt.assignmentId), JSON.stringify(receipt));
  }
}

export function originRemoteAssignmentReceipts(paseoHome: string) {
  return new RemoteAssignmentReceipts(join(paseoHome, "origin-remote-assignment-receipts"));
}

export function readOriginRemoteAssignment(paseoHome: string, assignmentId: string) {
  return originRemoteAssignmentReceipts(paseoHome).read(assignmentId);
}

export function listOriginRemoteAssignments(paseoHome: string): readonly RemoteAssignmentReceipt[] {
  return originRemoteAssignmentReceipts(paseoHome).list();
}
