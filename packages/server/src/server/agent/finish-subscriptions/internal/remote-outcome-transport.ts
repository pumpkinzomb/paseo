import type { DelegatedOperationScope } from "../../delegated-operation-grants.js";
import type { ToolHosts } from "../../host-operations/index.js";
import type { AcceptedRemoteAssignmentReceipt, RemoteAssignmentReceipt } from "../../remote-assignment-receipts.js";
import type { RemoteTaskOutcomeEvent } from "../../remote-workspace-task-outcomes.js";

export async function subscribeRemoteManagementOutcomes(deps: {
  hosts: ToolHosts;
  withCredential<T>(
    managerId: string,
    target: Pick<DelegatedOperationScope, "action" | "target">,
    use: (credential: string, scope: DelegatedOperationScope) => Promise<T>,
  ): Promise<T>;
}, receipt: Pick<RemoteAssignmentReceipt, "assignmentId" | "proof"> | AcceptedRemoteAssignmentReceipt, receiver: {
  snapshot(events: readonly RemoteTaskOutcomeEvent[]): Promise<void>;
  update(event: RemoteTaskOutcomeEvent): Promise<void>;
}, signal: AbortSignal) {
  const { proof, assignmentId } = receipt;
  if (!deps.hosts.useConfidential) throw Error("Protected task-status route is not available.");
  const use = deps.hosts.useConfidential;
  return deps.withCredential(proof.managerAgentId, {
    action: "workspace.task.observe",
    target: {
      destinationServerId: proof.leadServerId,
      projectId: proof.projectId,
      workspaceId: proof.leadWorkspaceId,
    },
  }, (credential, scope) => use(proof.leadServerId, async (client) => {
    signal.throwIfAborted();
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const closed = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
    // Register the source lifetime before submitting the subscription RPC.
    const aborted = () => resolve();
    signal.addEventListener("abort", aborted, { once: true });
    const disconnected = client.subscribeConnectionStatus((state) => {
      if (state.status === "disconnected" || state.status === "disposed") resolve();
    });
    const observation = client.observeRemoteWorkspaceTaskOutcomes({
      scope, credential, bindingId: proof.bindingId, leadAgentId: proof.leadAgentId, assignmentId,
    }, { signal });
    const unsubscribe = observation.subscribe({
      snapshot: (payload) => {
        if (payload.assignmentId !== assignmentId) return reject(Error("Remote task status assignment mismatch."));
        void receiver.snapshot(payload.events).catch(reject);
      },
      update: (message) => {
        if (message.type !== "workspace.task.observe.outcomes.update") return;
        if (message.payload.assignmentId !== assignmentId)
          return reject(Error("Remote task status assignment mismatch."));
        void receiver.update(message.payload.event).catch(reject);
      },
      error: reject,
    });
    void observation.ready.catch(reject);
    try { await closed; }
    finally {
      signal.removeEventListener("abort", aborted);
      disconnected();
      unsubscribe();
      await observation.release().catch(() => undefined);
    }
  }, signal, ["workspace.read"]));
}
