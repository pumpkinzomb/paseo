import { getParentAddressFromLabels } from "@getpaseo/protocol/agent-labels";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  isIndependentLead,
  readRemoteProjectLeads,
  REMOTE_PROJECT_LEADS_KEY,
  type RemoteProjectLead,
} from "@getpaseo/protocol/project-lead-links";
import {
  LeadReportSchema,
  type LeadReport,
  type LeadReportsSyncRequest,
} from "@getpaseo/protocol/project-lead-reports";
import { z } from "zod";
import { writePrivateFileAtomic } from "../private-files.js";
import type { AgentStorage } from "./agent-storage.js";
import type { ToolHosts } from "./host-operations/index.js";
import type { WorkspaceRegistry } from "../workspace-registry.js";

const MAX_REPORTS_PER_BATCH = 32;
const MAX_STORED_RECORDS = 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
const LEASE_MS = 7 * DAY_MS;
const PENDING_MS = 14 * DAY_MS;
// A report can no longer arrive by the time its Home inbox entry expires, so
// ordinary replay cannot resurrect a report whose receipt was already pruned.
const RETENTION_MS = 30 * DAY_MS;
const TOUCH_EVERY_MS = 60_000;
const POLL_MS = 5_000;
const connectionSchema = z
  .object({
    serverId: z.string().min(1),
    conduit: z.string().min(1),
  })
  .strict();
const bindingSchema = z
  .object({
    bindingId: z.string(),
    coordinatorId: z.string(),
    subordinateId: z.string(),
    workspaceId: z.string(),
    connection: connectionSchema,
    seenAt: z.number().int().nonnegative(),
    workerReports: z.literal(true).optional(),
  })
  .strict();
type Binding = z.infer<typeof bindingSchema>;
export type LinkedLeadConnection = z.infer<typeof connectionSchema>;
type Connection = LinkedLeadConnection;
const outboundSchema = z
  .object({
    binding: bindingSchema,
    report: LeadReportSchema,
    deliveredAt: z.iso.datetime().optional(),
    supersededAt: z.iso.datetime().optional(),
  })
  .strict();
const inboundSchema = z
  .object({
    bindingId: z.string(),
    coordinatorId: z.string(),
    serverId: z.string(),
    subordinateId: z.string(),
    workspaceId: z.string(),
    title: z.string(),
    report: LeadReportSchema,
    receivedAt: z.iso.datetime(),
  })
  .strict();
const mailboxSchema = z
  .object({
    bindings: z.array(bindingSchema).max(MAX_STORED_RECORDS),
    outbound: z.array(outboundSchema).max(MAX_STORED_RECORDS),
    inbound: z.array(inboundSchema).max(MAX_STORED_RECORDS),
  })
  .strict();

type Outbound = z.infer<typeof outboundSchema>;
type Mailbox = z.infer<typeof mailboxSchema>;
type SyncInput = Omit<LeadReportsSyncRequest, "type" | "requestId">;
type ReceiptStatus =
  | "delivered"
  | "queued"
  | "expired"
  | "link_unavailable"
  | "link_changed"
  | "ambiguous_supervisor"
  | "not_found";

function sameBindingParties(a: Binding, b: Binding) {
  return (
    a.coordinatorId === b.coordinatorId &&
    a.subordinateId === b.subordinateId &&
    a.workspaceId === b.workspaceId &&
    a.connection.serverId === b.connection.serverId &&
    a.connection.conduit === b.connection.conduit
  );
}

function hasExactBinding(a: Binding, b: Binding) {
  return a.bindingId === b.bindingId && sameBindingParties(a, b);
}

export function remoteLeadReportBinding(
  coordinatorId: string,
  subordinate: RemoteProjectLead,
): string {
  // Older owner-approved roster entries work without being re-linked. Any newly
  // written relationship has a fresh nonce; removing/re-adding one never revives its old queue.
  return (
    subordinate.reportBindingId ??
    createHash("sha256")
      .update(
        JSON.stringify([
          coordinatorId,
          subordinate.serverId,
          subordinate.agentId,
          subordinate.workspaceId,
        ]),
      )
      .digest("hex")
  );
}

function reportReceipt(item: Outbound, now: number) {
  return {
    status: (item.deliveredAt
      ? "delivered"
      : item.supersededAt
        ? "link_changed"
        : Date.parse(item.report.createdAt) + PENDING_MS <= now
          ? "expired"
          : "queued") as ReceiptStatus,
    reportId: item.report.reportId,
    supervisor: {
      serverId: item.binding.connection.serverId,
      agentId: item.binding.coordinatorId,
    },
    ...(item.deliveredAt ? { deliveredAt: item.deliveredAt } : {}),
  };
}

interface Dependencies {
  agents: Pick<AgentStorage, "get" | "listAll">;
  workspaces: Pick<WorkspaceRegistry, "get">;
  hosts: ToolHosts;
  localServerId?: string;
  admit(
    coordinatorId: string,
    subordinate: RemoteProjectLead,
    store: () => Promise<string[]>,
  ): Promise<string[]>;
  attention(agentId: string): Promise<void>;
  now(): number;
  pollMs?: number;
}

/** Daemon-owned mailboxes. Neither receipt admission nor polling starts a provider turn. */
export class ProjectLeadReports {
  private tail: Promise<unknown> = Promise.resolve();
  private readonly stop = new AbortController();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private polling: Promise<void> | undefined;

  constructor(
    private readonly file: string,
    private readonly deps: Dependencies,
  ) {}

  private async load(): Promise<Mailbox> {
    const body = await readFile(this.file, "utf8").catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return '{"bindings":[],"outbound":[],"inbound":[]}';
      throw err;
    });
    if (Buffer.byteLength(body) > 40 * 1024 * 1024) throw Error("Lead report mailbox is too large");
    return mailboxSchema.parse(JSON.parse(body));
  }

  private mutate<T>(apply: (state: Mailbox) => T | Promise<T>): Promise<T> {
    const next = this.tail.then(async () => {
      const state = await this.load();
      const before = JSON.stringify(state);
      const now = this.deps.now();
      state.bindings = state.bindings.filter((row) => row.seenAt + LEASE_MS > now);
      state.outbound = state.outbound.filter(
        (row) => Date.parse(row.deliveredAt ?? row.report.createdAt) + RETENTION_MS > now,
      );
      state.inbound = state.inbound.filter(
        (row) => Date.parse(row.receivedAt) + RETENTION_MS > now,
      );
      const result = await apply(state);
      const after = JSON.stringify(state);
      if (after !== before) {
        if (
          [state.bindings.length, state.outbound.length, state.inbound.length].some(
            (count) => count > MAX_STORED_RECORDS,
          )
        )
          throw Error("Lead report mailbox is full");
        await writePrivateFileAtomic(this.file, after);
      }
      return result;
    });
    this.tail = next.catch(() => undefined);
    return next;
  }

  private async exactLead(agentId: string, workspaceId?: string): Promise<boolean> {
    const agent = await this.deps.agents.get(agentId);
    if (
      !agent ||
      agent.owner ||
      !isIndependentLead(agent) ||
      !agent.workspaceId ||
      (workspaceId !== undefined && agent.workspaceId !== workspaceId)
    )
      return false;
    const workspace = await this.deps.workspaces.get(agent.workspaceId);
    return !!workspace && !workspace.archivedAt;
  }

  /**
   * A worker may use only the mailbox leased to its locally persisted project Lead.
   * A copied title, cwd, or caller-supplied address cannot authorize another project.
   */
  private async workerLead(agentId: string) {
    const localServerId = this.deps.localServerId;
    if (!localServerId) return null;
    const author = await this.deps.agents.get(agentId);
    if (!author?.workspaceId || author.owner || author.internal || author.archivedAt ||
        author.labels["paseo.role"] === "assistant") return null;
    const workspace = await this.deps.workspaces.get(author.workspaceId);
    if (!workspace?.projectId || workspace.archivedAt) return null;
    const seen = new Set([agentId]);
    let current = author;
    for (let depth = 0; depth < 32; depth++) {
      const address = getParentAddressFromLabels(current.labels, localServerId);
      if (!address || address.serverId !== localServerId || seen.has(address.agentId)) return null;
      seen.add(address.agentId);
      const parent = await this.deps.agents.get(address.agentId);
      if (!parent?.workspaceId || parent.owner || parent.internal || parent.archivedAt) return null;
      const parentSpace = await this.deps.workspaces.get(parent.workspaceId);
      if (!parentSpace || parentSpace.archivedAt || parentSpace.projectId !== workspace.projectId)
        return null;
      if (isIndependentLead(parent))
        return {leadId:parent.id, workspaceId:parent.workspaceId, title:(author.title || "Worker").slice(0,240)};
      if (parent.labels["paseo.role"] === "assistant") return null;
      current = parent;
    }
    return null;
  }

  /** A previously admitted exact report relationship, not an assignment or a grant. */
  async hasCurrentTaskLink(
    connection: LinkedLeadConnection,
    input: { bindingId: string; coordinatorId: string; subordinateId: string; workspaceId: string; projectId: string },
  ): Promise<boolean> {
    const { projectId, ...parties } = input;
    if (!(await this.exactLead(parties.subordinateId, parties.workspaceId))) return false;
    const workspace = await this.deps.workspaces.get(parties.workspaceId);
    if (!workspace || workspace.projectId !== projectId || workspace.archivedAt || workspace.untrustedSource)
      return false;
    await this.tail;
    const state = await this.load();
    const now = this.deps.now();
    return state.bindings.some(
      (binding) =>
        binding.workerReports &&
        binding.seenAt + LEASE_MS > now &&
        hasExactBinding(binding, { ...parties, connection, seenAt: now }),
    );
  }

  async hasCurrentAcceptedTaskLink(proof: import("./remote-workspace-task-proof.js").RemoteWorkspaceTaskProof): Promise<boolean> {
    if (!(await this.exactLead(proof.leadAgentId, proof.leadWorkspaceId))) return false;
    const workspace = await this.deps.workspaces.get(proof.leadWorkspaceId);
    if (!workspace || workspace.projectId !== proof.projectId || workspace.archivedAt || workspace.untrustedSource)
      return false;
    await this.tail;
    const now = this.deps.now();
    return (await this.load()).bindings.some((row) => row.bindingId === proof.bindingId &&
      row.connection.serverId === proof.managerServerId && row.coordinatorId === proof.managerAgentId &&
      row.subordinateId === proof.leadAgentId && row.workspaceId === proof.leadWorkspaceId &&
      row.workerReports && row.seenAt + LEASE_MS > now);
  }

  /** Called only on the coordinator's admitted virtual channel, not from MCP inputs. */
  async synchronize(connection: Connection, input: SyncInput, stillAuthorized: () => boolean) {
    if (!(await this.exactLead(input.subordinateId, input.workspaceId)) || !stillAuthorized())
      throw Error("Remote report relationship is not available");
    return this.mutate(async (state) => {
      if (!(await this.exactLead(input.subordinateId, input.workspaceId)) || !stillAuthorized())
        throw Error("Remote report relationship is not available");
      const now = this.deps.now();
      const binding: Binding = {
        bindingId: input.bindingId,
        coordinatorId: input.coordinatorId,
        subordinateId: input.subordinateId,
        workspaceId: input.workspaceId,
        connection,
        seenAt: now,
        ...(input.workerReports ? {workerReports:true as const} : {}),
      };
      const existing = state.bindings.find((entry) => hasExactBinding(entry, binding));
      state.bindings = state.bindings.filter(
        (entry) =>
          entry.seenAt + LEASE_MS > now &&
          (!sameBindingParties(entry, binding) || hasExactBinding(entry, binding)),
      );
      if (!existing || existing.workerReports !== binding.workerReports || existing.seenAt + TOUCH_EVERY_MS <= now) {
        state.bindings = state.bindings.filter((entry) => !hasExactBinding(entry, binding));
        state.bindings.push(binding);
      }
      const ack = new Set(input.acknowledgedReportIds);
      const reports: LeadReport[] = [];
      for (const row of state.outbound) {
        if (row.deliveredAt || row.supersededAt) continue;
        if (sameBindingParties(row.binding, binding) && !hasExactBinding(row.binding, binding)) {
          row.supersededAt = new Date(now).toISOString();
          continue;
        }
        if (!hasExactBinding(row.binding, binding)) continue;
        if (row.report.sender && !binding.workerReports) continue;
        if (row.report.sender) {
          const worker = await this.workerLead(row.report.sender.agentId);
          if (!worker || worker.leadId !== binding.subordinateId || worker.workspaceId !== binding.workspaceId) {
            row.supersededAt = new Date(now).toISOString();
            continue;
          }
        }
        if (ack.has(row.report.reportId)) row.deliveredAt = new Date(now).toISOString();
        else if (
          Date.parse(row.report.createdAt) + PENDING_MS > now &&
          reports.length < MAX_REPORTS_PER_BATCH
        )
          reports.push(row.report);
      }
      if (!stillAuthorized()) throw Error("Remote report relationship is not available");
      return reports;
    });
  }

  async submit(agentId: string, input: Pick<LeadReport, "reportId" | "kind" | "text">) {
    return this.mutate(async (state) => {
      const lead = await this.exactLead(agentId);
      const worker = lead ? null : await this.workerLead(agentId);
      if (!lead && !worker) throw Error("An active linked Lead or its own project worker is required");
      const subordinate = worker?.leadId ?? agentId;
      const existing = state.outbound.find(
        (entry) =>
          entry.binding.subordinateId === subordinate && entry.report.reportId === input.reportId,
      );
      if (existing) {
        if ((existing.report.sender?.agentId ?? existing.binding.subordinateId) !== agentId ||
            existing.report.kind !== input.kind || existing.report.text !== input.text)
          throw Error("This report ID is already bound to different content");
        return reportReceipt(existing, this.deps.now());
      }
      const now = this.deps.now();
      const bindings = state.bindings.filter(
        (entry) => entry.subordinateId === subordinate && entry.seenAt + LEASE_MS > now &&
          (!worker || (entry.workerReports && entry.workspaceId === worker.workspaceId)),
      );
      if (bindings.length !== 1)
        return {
          status: (bindings.length ? "ambiguous_supervisor" : "link_unavailable") as ReceiptStatus,
        };
      const binding = bindings[0]!;
      if (!(await this.exactLead(subordinate, binding.workspaceId)))
        return { status: "link_unavailable" as ReceiptStatus };
      const outstanding = state.outbound.filter(
        (entry) =>
          !entry.deliveredAt &&
          !entry.supersededAt &&
          Date.parse(entry.report.createdAt) + PENDING_MS > now &&
          hasExactBinding(entry.binding, binding),
      );
      if (outstanding.length >= MAX_REPORTS_PER_BATCH)
        throw Error("This supervisor's report queue is full");
      const item: Outbound = {
        binding,
        report: LeadReportSchema.parse({
          ...input,
          ...(worker ? {sender:{agentId,title:worker.title}} : {}),
          createdAt: new Date(now).toISOString(),
        }),
      };
      state.outbound.push(item);
      return reportReceipt(item, now);
    });
  }

  async receipt(agentId: string, reportId: string) {
    await this.tail;
    const item = (await this.load()).outbound.find(
      (entry) => (entry.report.sender?.agentId ?? entry.binding.subordinateId) === agentId &&
        entry.report.reportId === reportId,
    );
    return item ? reportReceipt(item, this.deps.now()) : { status: "not_found" as ReceiptStatus };
  }

  async listInbox(coordinatorId: string, offset = 0) {
    if (!(await this.exactLead(coordinatorId)))
      throw Error("An active independent Lead is required");
    await this.tail;
    const items = (await this.load()).inbound
      .filter(
        (item) =>
          item.coordinatorId === coordinatorId &&
          Date.parse(item.receivedAt) + RETENTION_MS > this.deps.now(),
      )
      .reverse();
    return {
      reports: items
        .slice(offset, offset + 24)
        .map(({ report, receivedAt, serverId, subordinateId, title }) => ({
          ...report,
          receivedAt,
          sender: { serverId, agentId: report.sender?.agentId ?? subordinateId, title: report.sender?.title ?? title },
        })),
      nextOffset: items.length > offset + 24 ? offset + 24 : null,
    };
  }

  private async importReports(
    coordinatorId: string,
    subordinate: RemoteProjectLead,
    bindingId: string,
    reports: LeadReport[],
  ) {
    return this.deps.admit(coordinatorId, subordinate, () =>
      this.mutate((state) => {
        const receivedAt = new Date(this.deps.now()).toISOString();
        const accepted: string[] = [];
        let added = false;
        for (const report of reports) {
          const existing = state.inbound.find(
            (item) =>
              item.bindingId === bindingId &&
              item.coordinatorId === coordinatorId &&
              item.serverId === subordinate.serverId &&
              item.subordinateId === subordinate.agentId &&
              item.workspaceId === subordinate.workspaceId &&
              item.report.reportId === report.reportId,
          );
          if (existing) {
            if (JSON.stringify(existing.report) === JSON.stringify(report))
              accepted.push(report.reportId);
            continue;
          }
          if (state.inbound.length >= MAX_STORED_RECORDS) continue;
          state.inbound.push({
            coordinatorId,
            bindingId,
            receivedAt,
            report,
            serverId: subordinate.serverId,
            subordinateId: subordinate.agentId,
            workspaceId: subordinate.workspaceId,
            title: subordinate.title,
          });
          accepted.push(report.reportId);
          added = true;
        }
        return { accepted, added };
      }).then(async ({ accepted, added }) => {
        if (added) await this.deps.attention(coordinatorId).catch(() => undefined);
        return accepted;
      }),
    );
  }

  private async poll() {
    const { hosts } = await this.deps.hosts.directory();
    const online = new Set(
      hosts.flatMap((entry) =>
        entry.serverId && entry.enabled && entry.status === "online" ? [entry.serverId] : [],
      ),
    );
    if (!online.size) return;
    const coordinators = (await this.deps.agents.listAll()).filter(
      (agent) =>
        !agent.owner && isIndependentLead(agent) && agent.metadata[REMOTE_PROJECT_LEADS_KEY],
    );
    for (const coordinator of coordinators) {
      if (!(await this.exactLead(coordinator.id))) continue;
      for (const subordinate of readRemoteProjectLeads(
        coordinator.metadata[REMOTE_PROJECT_LEADS_KEY],
      )) {
        if (this.stop.signal.aborted) return;
        if (!online.has(subordinate.serverId)) continue;
        const bindingId = remoteLeadReportBinding(coordinator.id, subordinate);
        await this.deps.hosts
          .use(
            subordinate.serverId,
            async (client) => {
              const scope = {
                bindingId,
                coordinatorId: coordinator.id,
                subordinateId: subordinate.agentId,
                workspaceId: subordinate.workspaceId,
                workerReports: true as const,
              };
              const { reports } = await client.syncLinkedLeadReports({
                ...scope,
                acknowledgedReportIds: [],
              });
              if (!reports.length) return;
              this.stop.signal.throwIfAborted();
              const accepted = await this.importReports(
                coordinator.id,
                subordinate,
                bindingId,
                reports,
              );
              if (accepted.length > 0)
                await client.syncLinkedLeadReports({ ...scope, acknowledgedReportIds: accepted });
            },
            this.stop.signal,
          )
          .catch(() => undefined);
      }
    }
  }

  start() {
    if (this.timer || this.polling || this.stop.signal.aborted) return;
    const tick = () => {
      this.timer = undefined;
      if (this.stop.signal.aborted) return;
      this.polling = this.poll()
        .catch(() => undefined)
        .finally(() => {
          this.polling = undefined;
          if (!this.stop.signal.aborted) {
            this.timer = setTimeout(tick, this.deps.pollMs ?? POLL_MS);
            this.timer.unref();
          }
        });
    };
    tick();
  }

  async close() {
    this.stop.abort();
    clearTimeout(this.timer);
    await this.polling;
  }
}
