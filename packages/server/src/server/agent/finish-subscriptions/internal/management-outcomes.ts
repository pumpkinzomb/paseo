import { workerCloseout } from "../../worker-closeout.js";
import { outcomeRecovery } from "./notification.js";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { writeJsonFileAtomic } from "../../../atomic-file.js";
import type { FinishMessages } from "../index.js";
import type { PersistedQueuedMessage } from "../../agent-messages/index.js";

export const managementAssignmentPinSchema = z
  .object({
    id: z.string().min(1).max(128),
    managerAgentId: z.string().min(1).max(128),
    ownerLinkId: z.string().min(1).max(128),
    leadAgentId: z.string().min(1).max(128),
    serverId: z.string().min(1).max(128),
    leadWorkspaceId: z.string().min(1).max(128),
    projectId: z.string().min(1).max(128),
  })
  .strict();
type Pin = z.infer<typeof managementAssignmentPinSchema>;

const outcomeSchema = z
  .object({
    id: z.string().min(1),
    pin: managementAssignmentPinSchema,
    observationId: z.string().min(1),
    childAgentId: z.string().min(1),
    childServerId: z.string().min(1),
    childWorkspaceId: z.string().min(1),
    event: z.enum(["finished", "errored", "permission-required", "closed"]),
    requestId: z.string().min(1).optional(),
    createdAt: z.number(),
    attempts: z.number().int().min(0).max(2),
    state: z.enum(["recorded", "offered", "handed_off", "handled"]),
  })
  .strict();
type Outcome = z.infer<typeof outcomeSchema>;
type NewOutcome = Pick<
  Outcome,
  | "pin"
  | "observationId"
  | "childAgentId"
  | "childServerId"
  | "childWorkspaceId"
  | "event"
  | "requestId"
>;
const retentionMs = 7 * 24 * 60 * 60_000;
const messageId = (row: Outcome) => `manager-outcome:${row.id}:${row.attempts}`;

export function createManagementOutcomes(deps: {
  paseoHome: string;
  messages(): FinishMessages;
  verify(pin: Pin): Promise<boolean>;
  /** Owner link still permits reading already-recorded status after a normal assignment end. */
  verifyInbox?(pin: Pin): Promise<boolean>;
  verifyWorker?(outcome: NewOutcome): Promise<boolean>;
  hasLivePermission?(outcome: NewOutcome): boolean;
  isRemote?(pin: Pin): boolean;
  isManagerRunning?(agentId: string): boolean;
  wasDelivered?(recipientId: string, messageId: string): Promise<boolean>;
  now?(): number;
  onError(error: unknown): void;
}) {
  const path = join(deps.paseoHome, "management-outcomes.json");
  const now = deps.now ?? Date.now;
  let data: Outcome[] | undefined;
  let serial = Promise.resolve();
  let closed = false;
  const suspended = new Set<string>();
  const active = new Set<string>();
  const settlementEpochs = new Map<string, number>();

  async function load() {
    if (data) return data;
    try {
      data = z.array(outcomeSchema).parse(JSON.parse(await readFile(path, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      data = [];
    }
    return data;
  }

  function transaction<T>(fn: (records: Outcome[]) => Promise<T> | T): Promise<T> {
    const operation = serial.then(async () => {
      const previous = await load();
      const rows = previous
        .filter((row) => now() - row.createdAt < retentionMs)
        .map((row) => Object.assign({}, row));
      const outcome = await fn(rows);
      if (JSON.stringify(rows) !== JSON.stringify(previous)) {
        await writeJsonFileAtomic(path, rows, undefined, 0o600);
        data = rows;
      }
      return outcome;
    });
    serial = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  async function currentAuthority(row: NewOutcome) {
    return (await deps.verify(row.pin)) && ((await deps.verifyWorker?.(row)) ?? true);
  }

  async function handoff(id: string, attempt: number) {
    if (closed) return;
    await transaction((rows) => {
      const row = rows.find((item) => item.id === id);
      if (row?.attempts === attempt && row.state === "offered") row.state = "handed_off";
    });
  }

  function formatOutcome(row: Outcome) {
    const detail =
      row.event === "permission-required"
        ? "A worker needs permission. Check list_pending_permissions on the exact host and use review_remote_permission if authorized. Only escalate an actual owner decision. Acknowledging this reminder does not allow or deny the request."
        : "A worker reached a terminal outcome. Check its exact session result and update the assigned work before marking the event handled." +
          " " +
          outcomeRecovery +
          (row.event === "finished" || row.event === "closed"
            ? " " + workerCloseout({ workspaceId: row.childWorkspaceId })
            : "");
    return `${detail}
Outcome ID: ${row.id}
Assignment: ${row.pin.id}
Worker: ${row.childAgentId}
Host: ${row.childServerId}${
      row.requestId
        ? `
Request: ${row.requestId}`
        : ""
    }
Use list_management_outcomes for unresolved items and acknowledge_management_outcome when handled. Do not repeat a blocked or rejected operation, or rerun work to acknowledge an outcome. Verify actual state first.`;
  }

  async function assertCurrentOffer(row: Outcome) {
    const live = await transaction((rows) => rows.find((item) => item.id === row.id));
    if (
      !live ||
      live.attempts !== row.attempts ||
      live.state === "handled" ||
      closed ||
      suspended.has(row.pin.managerAgentId) ||
      !(await currentAuthority(row)) ||
      (row.requestId && deps.hasLivePermission && !deps.hasLivePermission(row))
    )
      throw Error("This manager outcome is no longer authorized or its request has resolved.");
  }

  function observeSettlementEpoch(managerAgentId: string): number {
    if (settlementEpochs.size >= 4096 && !settlementEpochs.has(managerAgentId))
      settlementEpochs.delete(settlementEpochs.keys().next().value!);
    const epoch = settlementEpochs.get(managerAgentId) ?? 0;
    settlementEpochs.set(managerAgentId, epoch);
    return epoch;
  }

  function observeHandoff(row: Outcome, dispatched: Promise<unknown>, settlementEpoch: number) {
    void dispatched
      .then(
        async () => {
          await handoff(row.id, row.attempts);
          // Very fast provider turns can finish before the queue commits its
          // handoff receipt. Preserve that already-observed safe boundary.
          if (
            deps.isManagerRunning &&
            !deps.isManagerRunning(row.pin.managerAgentId) &&
            (settlementEpochs.get(row.pin.managerAgentId) ?? 0) > settlementEpoch
          )
            await offer(row.id);
          return undefined;
        },
        () => undefined,
      )
      .catch(deps.onError);
  }

  async function offer(id: string, firstOnly = false) {
    if (closed || active.has(id)) return;
    active.add(id);
    try {
      const current = await transaction((rows) => rows.find((row) => row.id === id));
      if (
        !current ||
        current.state === "handled" ||
        current.attempts >= 2 ||
        (firstOnly && current.attempts !== 0) ||
        suspended.has(current.pin.managerAgentId) ||
        !(await currentAuthority(current))
      )
        return;

      if (
        current.attempts &&
        deps.messages().dispatchOf(current.pin.managerAgentId, messageId(current))
      )
        return;
      if (current.state === "offered") {
        // Absence of a queue entry is not proof of provider acceptance. After
        // transport loss/restart, only the exact saved receipt permits reoffer.
        if (!(await deps.wasDelivered?.(current.pin.managerAgentId, messageId(current)))) return;
        await handoff(id, current.attempts);
      }

      const reserved = await transaction((rows) => {
        const row = rows.find((item) => item.id === id);
        if (
          !row ||
          row.state === "handled" ||
          row.attempts !== current.attempts ||
          suspended.has(row.pin.managerAgentId) ||
          closed
        )
          return null;
        // Persist reservation first. After a crash an uncertain attempt is never
        // repeated with the same ID; another safe lifecycle may offer it once.
        row.attempts++;
        row.state = "offered";
        return { ...row };
      });
      if (!reserved) return;
      const valid = () => assertCurrentOffer(reserved);
      await valid();
      const settlementEpoch = observeSettlementEpoch(reserved.pin.managerAgentId);
      const receipt = await deps.messages().enqueue({
        recipientId: reserved.pin.managerAgentId,
        messageId: messageId(reserved),
        fingerprint: messageId(reserved),
        source: {
          kind: "agent-notification",
          event: reserved.event,
          agentId: reserved.childAgentId,
          serverId: reserved.childServerId,
          ...(reserved.requestId ? { permissionRequestId: reserved.requestId } : {}),
        },
        text: formatOutcome(reserved),
        activeTurnBehavior: "queue",
        validateBeforeDispatch: valid,
        unarchive: false,
      });
      observeHandoff(reserved, receipt.dispatched, settlementEpoch);
    } finally {
      active.delete(id);
    }
  }

  async function listPage(managerAgentId: string, after?: string) {
    // Keep the boundary even if the previous row was handled after reading it.
    // Scope, visibility and liveness are checked exactly as on the original list.
    const rows = await transaction((items) =>
      items.filter((row) => row.pin.managerAgentId === managerAgentId),
    );
    const boundary = after ? rows.findIndex((row) => row.id === after) : -1;
    if (after && boundary < 0) return { outcomes: [], nextCursor: null };
    const candidates = rows.slice(boundary + 1).filter((row) => row.state !== "handled");
    const visible = await Promise.all(
      candidates.map(
        async (row) =>
          (!row.requestId ||
            deps.isRemote?.(row.pin) ||
            !deps.hasLivePermission ||
            deps.hasLivePermission(row)) &&
          (await (deps.verifyInbox ?? deps.verify)(row.pin)),
      ),
    );
    const visibleRows = candidates.filter((_row, index) => visible[index]);
    const page = visibleRows.slice(0, 16);
    return {
      outcomes: page.map((row) => ({
        id: row.id,
        childAgentId: row.childAgentId,
        childServerId: row.childServerId,
        event: row.event,
        requestId: row.requestId,
        state: row.state,
        attempts: row.attempts,
        ...(row.requestId ? { requestVerifiedLive: deps.hasLivePermission?.(row) ?? false } : {}),
      })),
      nextCursor: visibleRows.length > page.length ? page.at(-1)!.id : null,
    };
  }

  return {
    listPage,
    async put(input: NewOutcome) {
      if (closed) return;
      // Assignment provenance does not establish cross-host worker identity.
      // This path only forwards a worker observed by the authoritative host.
      if (
        input.childServerId !== input.pin.serverId ||
        !(await currentAuthority(input)) ||
        (input.requestId && deps.hasLivePermission && !deps.hasLivePermission(input))
      )
        return;
      const id = createHash("sha256")
        .update(
          JSON.stringify([
            input.pin.id,
            input.pin.ownerLinkId,
            input.childServerId,
            input.childAgentId,
            input.childWorkspaceId,
            input.event,
            input.requestId ?? input.observationId,
          ]),
        )
        .digest("hex");
      await transaction((rows) => {
        if (rows.some((row) => row.id === id)) return;
        if (
          rows.length >= 4096 ||
          rows.filter(
            (row) => row.pin.managerAgentId === input.pin.managerAgentId && row.state !== "handled",
          ).length >= 64
        )
          throw Error(
            "Addressed manager outcome inbox is full; the original direct worker notification is retained.",
          );
        rows.push({ ...input, id, state: "recorded", attempts: 0, createdAt: now() });
      });
      void offer(id, true).catch(deps.onError);
    },
    async resolvePermission(
      childServerId: string,
      childAgentId: string,
      requestId: string,
      scope?: { assignmentId: string; workspaceId: string },
    ) {
      const affected = await transaction((rows) =>
        rows.filter((row) => {
          if (
            row.childServerId !== childServerId ||
            row.childAgentId !== childAgentId ||
            row.requestId !== requestId ||
            row.state === "handled" ||
            (scope &&
              (row.pin.id !== scope.assignmentId || row.childWorkspaceId !== scope.workspaceId))
          )
            return false;
          row.state = "handled";
          return true;
        }),
      );
      for (const row of affected)
        if (row.attempts) await deps.messages().withdraw(row.pin.managerAgentId, messageId(row));
    },
    async list(managerAgentId: string) {
      return (await listPage(managerAgentId)).outcomes;
    },
    async acknowledge(managerAgentId: string, outcomeId: string) {
      const candidate = await transaction((rows) =>
        rows.find((row) => row.id === outcomeId && row.pin.managerAgentId === managerAgentId),
      );
      if (!candidate || !(await (deps.verifyInbox ?? deps.verify)(candidate.pin))) return false;
      const row = await transaction((rows) => {
        const match = rows.find(
          (item) => item.id === candidate.id && item.pin.managerAgentId === managerAgentId,
        );
        if (!match) return null;
        match.state = "handled";
        return match;
      });
      if (row?.attempts && row.state === "handled")
        await deps.messages().withdraw(managerAgentId, messageId(row));
      return Boolean(row);
    },
    restoredGuard(record: PersistedQueuedMessage, assignmentReady: Promise<void>) {
      const match = /^manager-outcome:([a-f0-9]{64}):([12])$/u.exec(record.id);
      const source = record.source;
      if (
        !match ||
        source?.kind !== "agent-notification" ||
        record.fingerprint !== record.id ||
        record.state !== "queued" ||
        !record.requiresDispatchGuard ||
        record.unarchive ||
        record.clearPendingPermissions ||
        record.attachments.length ||
        record.sessionMode ||
        record.providerSwitch ||
        record.recoveredBinding ||
        record.urgency !== null
      )
        return;
      return async () => {
        await assignmentReady;
        const row = await transaction((rows) => rows.find((item) => item.id === match[1]));
        if (
          !row ||
          row.state !== "offered" ||
          row.attempts !== Number(match[2]) ||
          row.pin.managerAgentId !== record.recipientId ||
          row.childAgentId !== source.agentId ||
          row.childServerId !== source.serverId ||
          row.event !== source.event ||
          row.requestId !== source.permissionRequestId ||
          record.text !== formatOutcome(row)
        )
          throw Error("The saved notice does not match its exact authorized manager outcome.");
        await assertCurrentOffer(row);
      };
    },
    async resumeRecorded() {
      const rows = await transaction((items) =>
        items.filter((item) => item.state === "recorded" || item.state === "offered"),
      );
      for (const row of rows) {
        if (row.state === "recorded") void offer(row.id, true).catch(deps.onError);
        else {
          const dispatch = deps.messages().dispatchOf(row.pin.managerAgentId, messageId(row));
          if (dispatch)
            observeHandoff(row, dispatch, observeSettlementEpoch(row.pin.managerAgentId));
        }
      }
    },
    stop(managerAgentId: string) {
      suspended.add(managerAgentId);
    },
    resume(managerAgentId: string) {
      suspended.delete(managerAgentId);
    },
    async settled(managerAgentId: string) {
      if (closed || suspended.has(managerAgentId)) return;
      if (settlementEpochs.has(managerAgentId))
        settlementEpochs.set(managerAgentId, settlementEpochs.get(managerAgentId)! + 1);
      const rows = await transaction((items) =>
        items.filter(
          (item) =>
            item.pin.managerAgentId === managerAgentId &&
            item.state !== "handled" &&
            item.attempts < 2,
        ),
      );
      for (const row of rows) await offer(row.id);
    },
    async close() {
      closed = true;
      await serial;
    },
  };
}

export type ManagementOutcomes = ReturnType<typeof createManagementOutcomes>;
