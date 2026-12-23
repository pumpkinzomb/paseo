import { withRemoteTaskAuthority } from "../../tools/session-authority.js";
import type { OwnerDelegatedOperationControl } from "../../owner-delegated-operation-control.js";
import type { ToolHosts } from "../../host-operations/index.js";
import type {
  AcceptedRemoteAssignmentReceipt,
  RemoteAssignmentReceipt,
} from "../../remote-assignment-receipts.js";
import type { RemoteTaskOutcomeEvent } from "../../remote-workspace-task-outcomes.js";

export async function subscribeRemoteManagementOutcomes(
  deps: {
    hosts: ToolHosts;
    control: OwnerDelegatedOperationControl<() => boolean, string>;
    canManage: () => Promise<boolean>;
  },
  receipt:
    | Pick<RemoteAssignmentReceipt, "assignmentId" | "proof">
    | AcceptedRemoteAssignmentReceipt,
  receiver: {
    snapshot(events: readonly RemoteTaskOutcomeEvent[]): Promise<void>;
    update(event: RemoteTaskOutcomeEvent): Promise<void>;
  },
  signal: AbortSignal,
) {
  const { proof, assignmentId } = receipt;
  if (!deps.hosts.useConfidential) throw Error("Protected task-status route is not available.");
  const connect = deps.hosts.useConfidential;
  const managed = await deps.canManage();
  return connect(
    proof.leadServerId,
    async (client) =>
      withRemoteTaskAuthority(
        deps.control,
        proof.managerServerId,
        proof.managerAgentId,
        {
          destinationServerId: proof.leadServerId,
          projectId: proof.projectId,
          workspaceId: proof.leadWorkspaceId,
        },
        managed,
        client.getLastServerInfoMessage()?.features?.managedTaskObservation,
        async (credential, scope) => {
          if (managed && !(await deps.canManage()))
            throw Error("Remote task management role changed.");
          signal.throwIfAborted();
          let resolve!: () => void;
          let reject!: (error: unknown) => void;
          const closed = new Promise<void>((done, fail) => {
            resolve = done;
            reject = fail;
          });
          // Register the source lifetime before submitting the subscription RPC.
          const aborted = () => resolve();
          signal.addEventListener("abort", aborted, { once: true });
          const disconnected = client.subscribeConnectionStatus((state) => {
            if (state.status === "disconnected" || state.status === "disposed") resolve();
          });
          const observation = client.observeRemoteWorkspaceTaskOutcomes(
            {
              scope,
              credential,
              bindingId: proof.bindingId,
              leadAgentId: proof.leadAgentId,
              assignmentId,
            },
            { signal },
          );
          // Serialize live role checks so a slow storage read cannot reorder a
          // permission request and its resolution, or deliver to a demoted lead.
          let delivery = Promise.resolve();
          const enqueue = (deliver: () => Promise<void>) => {
            delivery = delivery.then(async () => {
              if (typeof credential !== "string" && !(await deps.canManage()))
                throw Error("Remote task management role changed.");
              signal.throwIfAborted();
              return deliver();
            });
            void delivery.catch(reject);
          };
          const unsubscribe = observation.subscribe({
            snapshot: (payload) => {
              if (payload.assignmentId !== assignmentId)
                return reject(Error("Remote task status assignment mismatch."));
              enqueue(() => receiver.snapshot(payload.events));
            },
            update: (message) => {
              if (message.type !== "workspace.task.observe.outcomes.update") return;
              if (message.payload.assignmentId !== assignmentId)
                return reject(Error("Remote task status assignment mismatch."));
              enqueue(() => receiver.update(message.payload.event));
            },
            error: reject,
          });
          void observation.ready.catch(reject);
          try {
            await closed;
          } finally {
            signal.removeEventListener("abort", aborted);
            disconnected();
            unsubscribe();
            await observation.release().catch(() => undefined);
          }
        },
      ),
    signal,
    managed ? ["workspace.read", "workspace.write"] : ["workspace.read"],
  );
}
