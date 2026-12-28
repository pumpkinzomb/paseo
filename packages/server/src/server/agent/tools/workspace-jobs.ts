import { randomUUID } from "node:crypto";
import type { AgentManager } from "../agent-manager.js";
import { PaseoToolInputError } from "./types.js";

interface Job {
  agentId: string;
  origin: string;
  fingerprint: string;
  status: "running" | "succeeded" | "failed" | "timed_out" | "unknown" | "stop_requested";
  result?: Record<string, unknown>;
  notification: "pending" | "queued" | "failed";
}
const jobs = new WeakMap<AgentManager, Map<string, Job>>();

export function readWorkspaceJob(
  manager: AgentManager,
  agentId: string,
  origin: string,
  jobId: string,
) {
  const job = jobs.get(manager)?.get(jobId);
  if (!job || job.agentId !== agentId || job.origin !== origin)
    throw new PaseoToolInputError(
      "Job not found for this session. Results expire after one hour or daemon restart. Check the destination before retrying.",
    );
  return { jobId, status: job.status, notification: job.notification, result: job.result };
}

export function startWorkspaceJob(
  manager: AgentManager,
  input: {
    agentId: string;
    origin: string;
    description?: string;
    fingerprint: string;
    controller: AbortController;
    run: () => Promise<{ structuredContent: object }>;
    notify: (jobId: string, status: Job["status"]) => Promise<void>;
    warn: (jobId: string) => void;
  },
) {
  const { agentId, origin, fingerprint, controller } = input;
  let registry = jobs.get(manager);
  if (!registry) {
    registry = new Map();
    jobs.set(manager, registry);
  }
  const store = registry;
  for (const [id, j] of store) {
    if (
      j.agentId === agentId &&
      j.origin === origin &&
      j.fingerprint === fingerprint &&
      j.status === "running"
    )
      return { jobId: id, status: j.status, reused: true };
  }
  if (store.size >= 256) {
    const finished = Array.from(store).find(
      ([, j]) => j.status !== "running" && j.notification !== "pending",
    );
    if (!finished) throw new PaseoToolInputError("Background command capacity reached.");
    store.delete(finished[0]);
  }
  const id = randomUUID();
  const key = { agentId, namespace: "workspace-command" as const, id };
  const job: Job = { agentId, origin, fingerprint, status: "running", notification: "pending" };
  manager.setDaemonBackgroundWork({
    ...key,
    kind: "shell",
    description: input.description || "Workspace command " + id,
    startedAt: new Date().toISOString(),
    stop: async () => {
      controller.abort();
    },
  });
  store.set(id, job);
  async function execute() {
    try {
      const result = (await input.run()).structuredContent as Record<string, unknown>;
      job.result = result;
      if (result.timedOut === true) job.status = "timed_out";
      else if (result.exitCode === 0) job.status = "succeeded";
      else if (result.exitCode === null || typeof result.exitCode === "number")
        job.status = "failed";
      else job.status = "unknown";
    } catch (error) {
      if (error instanceof PaseoToolInputError) job.result = { error: error.message };
      // A disconnected transport does not establish whether a mutation ran.
      job.status = "unknown";
    } finally {
      if (controller.signal.aborted) job.status = "stop_requested";
      setTimeout(() => store.delete(id), 3600000).unref();
      manager.removeDaemonBackgroundWork(key);
    }
    await input.notify(id, job.status);
    job.notification = "queued";
  }
  void execute().catch(() => {
    job.notification = "failed";
    input.warn(id);
  });
  return { jobId: id, status: "running", reused: false };
}
