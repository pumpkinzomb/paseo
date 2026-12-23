/** A direct, daemon-bound worker may borrow one exact local read from its Lead.
 * This record is not a grant: each read rechecks the live management role or exact grant and
 * the worker/Lead identities before and after inspecting the workspace.
 */
export interface WorkerWorkspaceReadBinding {
  readonly managedReadPin?: string;
  readonly workerId: string;
  readonly workerWorkspaceId: string;
  readonly leadId: string;
  readonly leadWorkspaceId: string;
  readonly projectId: string;
  readonly workspaceId: string;
}

const maxBindings = 128;
const ttlMs = 8 * 60 * 60 * 1000;

export class WorkerWorkspaceReads {
  private readonly bindings = new Map<string, WorkerWorkspaceReadBinding & { expiresAt: number }>();

  constructor(private readonly now = Date.now) {}

  bind(binding: WorkerWorkspaceReadBinding) {
    const now = this.now();
    for (const [id, entry] of this.bindings) {
      if (entry.expiresAt <= now) this.bindings.delete(id);
    }
    if (
      binding.workerId === binding.leadId ||
      this.bindings.has(binding.workerId) ||
      this.bindings.size >= maxBindings
    )
      throw Error("Cannot bind this worker to project read access.");
    this.bindings.set(binding.workerId, { ...binding, expiresAt: now + ttlMs });
  }

  unbind(workerId: string) {
    this.bindings.delete(workerId);
  }

  find(workerId: string, target: { projectId: string; workspaceId: string }) {
    const entry = this.bindings.get(workerId);
    if (!entry) return null;
    if (entry.expiresAt <= this.now()) {
      this.bindings.delete(workerId);
      return null;
    }
    return entry.projectId === target.projectId && entry.workspaceId === target.workspaceId
      ? entry
      : null;
  }
}

const readsByDaemon = new WeakMap<object, WorkerWorkspaceReads>();

export function workerWorkspaceReads(daemon: object) {
  let reads = readsByDaemon.get(daemon);
  if (!reads) {
    reads = new WorkerWorkspaceReads();
    readsByDaemon.set(daemon, reads);
  }
  return reads;
}
