import type { AgentStorage, StoredAgentRecord } from "../agent-storage.js";
interface Dependencies {
  storage: AgentStorage;
  settings(): { enabled: boolean; prompt: string };
  eligible(record: StoredAgentRecord): Promise<boolean>;
  dispatch(agentId: string, prompt: string): Promise<unknown>;
  report(agentId: string, error: unknown): void;
}
export function createRestartRecovery(deps: Dependencies) {
  // Candidates are chosen at startup; each settles once its resume was sent or abandoned.
  const resuming = new Map<string, { promise: Promise<void>; resolve(): void }>();
  let preparation: { digest: string; leads: Map<string, string> } | null = null;
  const installed = new Map<string, { sessionId: string; digest: string }>();
  const eligible = async (record: StoredAgentRecord) =>
    !record.archivedAt && !record.internal && !record.owner && (await deps.eligible(record));
  async function resume(agentId: string) {
    const record = await deps.storage.get(agentId);
    if (!record?.resumeOnStartup) return;
    await deps.storage.upsert({
      ...record,
      resumeOnStartup: false,
    });
    if (!deps.settings().enabled || !(await eligible(record))) return;
    await deps.dispatch(agentId, deps.settings().prompt);
  }
  return {
    /** Choose candidates before anything else reads or repairs persisted running status. */
    async prepareStartup() {
      // Startup recovery repairs persisted running status once before agents are restored.
      for (const record of await deps.storage.listAll()) {
        const ready = deps.settings().enabled && (await eligible(record));
        // Old booleans were written before update admission and mixed into the
        // normal flag. They cannot prove a completed replacement.
        const checkpoint = record.resumeOnStartupUpdateDigest;
        const pending =
          ready &&
          ((!record.resumeOnStartupForUpdate && record.resumeOnStartup === true) ||
            record.lastStatus === "running");
        const delayed =
          ready && !pending && typeof checkpoint === "string" && record.persistence?.sessionId
            ? { sessionId: record.persistence.sessionId, digest: checkpoint }
            : undefined;
        if (delayed) installed.set(record.id, delayed);
        await deps.storage.upsert({
          ...record,
          resumeOnStartup: pending,
          resumeOnStartupForUpdate: undefined,
          resumeOnStartupUpdateDigest: delayed?.digest,
          lastStatus:
            record.lastStatus === "running" || record.lastStatus === "initializing"
              ? "closed"
              : record.lastStatus,
        });
        if (pending) {
          let resolve!: () => void;
          const promise = new Promise<void>((settle) => {
            resolve = settle;
          });
          resuming.set(record.id, { promise, resolve });
        }
      }
    },
    async captureRunningAgents() {
      await deps.storage.flush();
      // Shutdown recovery captures running state once before the daemon exits.
      for (const record of await deps.storage.listAll()) {
        if (record.lastStatus === "running" && (await eligible(record)))
          await deps.storage.upsert({
            ...record,
            resumeOnStartup: deps.settings().enabled,
          });
      }
    },
    /** Verified installed-update caller only; never exposed as a session/tool action. */
    beginInstalledUpdate(candidateDigest: string) {
      if (!/^[a-f0-9]{64}$/.test(candidateDigest)) throw new Error("Invalid update resume binding");
      preparation = { digest: candidateDigest, leads: new Map() };
    },
    abandonInstalledUpdate() {
      preparation = null;
    },
    async checkpointLeadsForInstalledUpdate(ids: readonly string[]) {
      const plan = preparation;
      if (!plan) throw new Error("Installed update resume planning not active");
      if (!deps.settings().enabled)
        throw new Error("Lead restart recovery must be enabled before pausing update work");
      await deps.storage.flush();
      const records = [];
      for (const id of new Set(ids)) {
        const record = await deps.storage.get(id);
        if (
          !record ||
          !(await eligible(record)) ||
          record.labels["paseo.role"] !== "assistant" ||
          record.labels["paseo.parent-agent-id"] ||
          !record.persistence?.sessionId
        )
          throw new Error("Installed update lead has no verified resumable conversation");
        records.push(record);
      }
      if (plan !== preparation) throw new Error("Installed update resume preparation changed");
      for (const record of records) plan.leads.set(record.id, record.persistence!.sessionId);
    },
    async sealInstalledUpdateLeads() {
      const plan = preparation;
      preparation = null;
      if (!plan || !deps.settings().enabled) return;
      for (const [id, sessionId] of plan.leads)
        await deps.storage.checkpointInstalledUpdateLead(id, sessionId, plan.digest);
      await deps.storage.flush();
    },
    hasInstalledCandidates: () => installed.size !== 0,
    /** Only a verified finalized replacement can resume an update checkpoint. */
    async finishInstalledCandidates(
      provedDigest: string | null,
      assertCurrent: () => Promise<void>,
    ) {
      for (const [agentId, checkpoint] of installed) {
        installed.delete(agentId);
        try {
          const record = await deps.storage.consumeInstalledUpdateLead(
            agentId,
            checkpoint.sessionId,
            checkpoint.digest,
          );
          if (
            !record ||
            provedDigest !== checkpoint.digest ||
            !deps.settings().enabled ||
            !(await eligible(record))
          )
            continue;
          await assertCurrent();
          await deps.dispatch(agentId, deps.settings().prompt);
        } catch (error) {
          deps.report(agentId, error);
        }
      }
    },
    /** Resume every candidate in the background; a slow provider holds back only its agent. */
    resumePending() {
      for (const [agentId, settled] of resuming) {
        void resume(agentId)
          .catch((error) => deps.report(agentId, error))
          .finally(() => {
            resuming.delete(agentId);
            settled.resolve();
          });
      }
    },
    /** Wait until this agent's resume was sent or abandoned. Others return at once. */
    async waitForResume(agentId: string, signal: AbortSignal) {
      const settled = resuming.get(agentId);
      if (!settled) return;
      let abort!: () => void;
      const aborted = new Promise<never>((_resolve, reject) => {
        abort = () => reject(signal.reason);
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      });
      try {
        await Promise.race([settled.promise, aborted]);
      } finally {
        signal.removeEventListener("abort", abort);
      }
    },
  };
}
