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

function receiptStatus(item: Outbound, now: number): ReceiptStatus {
  if (item.deliveredAt) return "delivered";
  if (item.supersededAt) return "link_changed";
  return Date.parse(item.report.createdAt) + PENDING_MS <= now ? "expired" : "queued";
}

function reportReceipt(item: Outbound, now: number) {
  return {
    status: receiptStatus(item, now),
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
  followUp?(
    coordinatorId: string,
    subordinate: RemoteProjectLead,
    reports: Pick<LeadReport, "reportId" | "kind">[],
  ): Promise<void>;
  now(): number;
  pollMs?: number;
}

/** Daemon-owned mailboxes. Only newly persisted, actionable reports schedule a follow-up. */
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

  private async activeMember(agentId: string) {
    const agent = await this.deps.agents.get(agentId);
    if (!agent?.workspaceId || agent.owner || agent.internal || agent.archivedAt) return null;
    const workspace = await this.deps.workspaces.get(agent.workspaceId);
    if (!workspace?.projectId || workspace.archivedAt) return null;
    return { agent, workspaceId: agent.workspaceId, projectId: workspace.projectId };
  }

  /**
   * A worker may use only the mailbox leased to its locally persisted project Lead.
   * A copied title, cwd, or caller-supplied address cannot authorize another project.
   */
  private async workerLead(agentId: string) {
    const localServerId = this.deps.localServerId;
    if (!localServerId) return null;
    const member = await this.activeMember(agentId);
    if (!member || member.agent.labels["paseo.role"] === "assistant") return null;
    const author = member.agent;
    const seen = new Set([agentId]);
    let current = author;
    for (let depth = 0; depth < 32; depth++) {
      const address = getParentAddressFromLabels(current.labels, localServerId);
      if (!address || address.serverId !== localServerId || seen.has(address.agentId)) return null;
      seen.add(address.agentId);
      const ancestor = await this.activeMember(address.agentId);
      if (!ancestor || ancestor.projectId !== member.projectId) return null;
      const parent = ancestor.agent;
      if (isIndependentLead(parent))
        return {
          leadId: parent.id,
          workspaceId: ancestor.workspaceId,
          title: (author.title || "Worker").slice(0, 240),
        };
      if (parent.labels["paseo.role"] === "assistant") return null;
      current = parent;
    }
    return null;
  }

  /** A previously admitted exact report relationship, not an assignment or a grant. */
  async hasCurrentTaskLink(
    connection: LinkedLeadConnection,
    input: {
      bindingId: string;
      coordinatorId: string;
      subordinateId: string;
      workspaceId: string;
      projectId: string;
    },
  ): Promise<boolean> {
    const { projectId, ...parties } = input;
    if (!(await this.exactLead(parties.subordinateId, parties.workspaceId))) return false;
    const workspace = await this.deps.workspaces.get(parties.workspaceId);
    if (
      !workspace ||
      workspace.projectId !== projectId ||
      workspace.archivedAt ||
      workspace.untrustedSource
    )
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

  async hasCurrentAcceptedTaskLink(
    proof: import("./remote-workspace-task-proof.js").RemoteWorkspaceTaskProof,
  ): Promise<boolean> {
    if (!(await this.exactLead(proof.leadAgentId, proof.leadWorkspaceId))) return false;
    const workspace = await this.deps.workspaces.get(proof.leadWorkspaceId);
    if (
      !workspace ||
      workspace.projectId !== proof.projectId ||
      workspace.archivedAt ||
      workspace.untrustedSource
    )
      return false;
    await this.tail;
    const now = this.deps.now();
    return (await this.load()).bindings.some(
      (row) =>
        row.bindingId === proof.bindingId &&
        row.connection.serverId === proof.managerServerId &&
        row.coordinatorId === proof.managerAgentId &&
        row.subordinateId === proof.leadAgentId &&
        row.workspaceId === proof.leadWorkspaceId &&
        row.workerReports &&
        row.seenAt + LEASE_MS > now,
    );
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
        ...(input.workerReports ? { workerReports: true as const } : {}),
      };
      const existing = state.bindings.find((entry) => hasExactBinding(entry, binding));
      state.bindings = state.bindings.filter(
        (entry) =>
          entry.seenAt + LEASE_MS > now &&
          (!sameBindingParties(entry, binding) || hasExactBinding(entry, binding)),
      );
      if (
        !existing ||
        existing.workerReports !== binding.workerReports ||
        existing.seenAt + TOUCH_EVERY_MS <= now
      ) {
        state.bindings = state.bindings.filter((entry) => !hasExactBinding(entry, binding));
        state.bindings.push(binding);
      }
      const reports = await this.collectPending(state, binding, input.acknowledgedReportIds, now);
      if (!stillAuthorized()) throw Error("Remote report relationship is not available");
      return reports;
    });
  }

  private async collectPending(state: Mailbox, binding: Binding, ids: string[], now: number) {
    const ack = new Set(ids);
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
        if (
          !worker ||
          worker.leadId !== binding.subordinateId ||
          worker.workspaceId !== binding.workspaceId
        ) {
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
    return reports;
  }

  private reportBindings(
    state: Mailbox,
    subordinate: string,
    worker: { workspaceId: string } | null,
  ) {
    const now = this.deps.now();
    return state.bindings.filter(
      (entry) =>
        entry.subordinateId === subordinate &&
        entry.seenAt + LEASE_MS > now &&
        (!worker || (entry.workerReports && entry.workspaceId === worker.workspaceId)),
    );
  }

  async homeRoute(agentId: string) {
    const lead = await this.exactLead(agentId);
    const worker = lead ? null : await this.workerLead(agentId);
    if (!lead && !worker) return;
    await this.tail;
    const subordinate = worker?.leadId ?? agentId;
    const bindings = this.reportBindings(await this.load(), subordinate, worker);
    const binding = bindings[0];
    if (
      bindings.length !== 1 ||
      !binding ||
      !(await this.exactLead(subordinate, binding.workspaceId))
    )
      return;
    return {
      serverId: binding.connection.serverId,
      agentId: binding.coordinatorId,
      tool: "report_to_home_lead",
      receiptTool: "get_home_lead_report_status",
    };
  }

  async submit(agentId: string, input: Pick<LeadReport, "reportId" | "kind" | "text">) {
    return this.mutate(async (state) => {
      const lead = await this.exactLead(agentId);
      const worker = lead ? null : await this.workerLead(agentId);
      if (!lead && !worker)
        throw Error("An active linked Lead or its own project worker is required");
      const subordinate = worker?.leadId ?? agentId;
      const existing = state.outbound.find(
        (entry) =>
          entry.binding.subordinateId === subordinate && entry.report.reportId === input.reportId,
      );
      if (existing) {
        if (
          (existing.report.sender?.agentId ?? existing.binding.subordinateId) !== agentId ||
          existing.report.kind !== input.kind ||
          existing.report.text !== input.text
        )
          throw Error("This report ID is already bound to different content");
        return reportReceipt(existing, this.deps.now());
      }
      const now = this.deps.now();
      const bindings = this.reportBindings(state, subordinate, worker);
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
          ...(worker ? { sender: { agentId, title: worker.title } } : {}),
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
      (entry) =>
        (entry.report.sender?.agentId ?? entry.binding.subordinateId) === agentId &&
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
      .toReversed();
    return {
      reports: items
        .slice(offset, offset + 24)
        .map(({ report, receivedAt, serverId, subordinateId, title }) => ({
          reportId: report.reportId,
          createdAt: report.createdAt,
          text: report.text,
          kind: report.kind,
          receivedAt,
          sender: {
            serverId,
            agentId: report.sender?.agentId ?? subordinateId,
            title: report.sender?.title ?? title,
          },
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
        const added: Pick<LeadReport, "reportId" | "kind">[] = [];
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
          added.push({ reportId: report.reportId, kind: report.kind });
        }
        return { accepted, added };
      }).then(async ({ accepted, added }) => {
        if (added.length) await this.deps.attention(coordinatorId).catch(() => undefined);
        const actionable = added.filter(({ kind }) => kind !== "progress");
        if (actionable.length) await this.deps.followUp?.(coordinatorId, subordinate, actionable);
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
