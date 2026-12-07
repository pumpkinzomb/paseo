import { randomUUID } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import { verifyInstalledUpdateApproval } from "./installed-update-approval.js";
import {
  observeInstalledUpdateControl,
  type InstalledControlIdentity,
} from "./installed-update-control.js";
import { startUpdateControl } from "./update-control.js";
import {
  createUpdateQuiescence,
  UpdateBlocked,
  type UpdateQuiescenceOptions,
} from "./update-quiescence.js";

const binding = z
  .object({
    mode: z.enum(["renderer", "daemon"]),
    daemonIdentity: z.string(),
    candidateDigest: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
const lease = binding.extend({
  token: z.string().uuid(),
  epoch: z.number().int().nonnegative(),
  expiresAt: z.number().finite(),
});

interface InstalledUpdateRuntimeOptions {
  userHome: string;
  expected: InstalledControlIdentity;
  workerPid: number;
  hostname: string;
  bootId: string | null;
  /**
   * Read the actual supervisor's PID lock, not its registration snapshot.
   * Called again before each request so an old generation cannot act.
   */
  ownsInstance(): Promise<boolean>;
  quiescence: Omit<UpdateQuiescenceOptions, "identity">;
  pollMs?: number;
  onError?(error: unknown): void;
}

/**
 * Connect the authenticated local registration observer to the private mailbox.
 * A current on-disk registration alone is not proof of a live owned daemon.
 */
export function startInstalledUpdateRuntime(options: InstalledUpdateRuntimeOptions) {
  const { expected, workerPid, userHome } = options;
  const generation = randomUUID();
  const instance = {
    pid: expected.pid,
    startedAt: expected.startedAt,
    hostname: options.hostname,
    uid: expected.uid,
    bootId: options.bootId,
  };
  const daemonIdentity = JSON.stringify({ ...instance, workerPid, generation });
  const quiescence = createUpdateQuiescence({ ...options.quiescence, identity: () => daemonIdentity });
  const observer = observeInstalledUpdateControl({
    userHome,
    expected,
    ownsInstance: options.ownsInstance,
    pollMs: options.pollMs,
    onError: options.onError,
    publish: (publication) =>
      startUpdateControl({
        directory: path.join(userHome, ".paseo-installed", "update-control"),
        descriptor: {
          version: 1,
          daemonIdentity,
          generation,
          workerPid,
          serverId: expected.serverId,
          instance,
          capabilities: { rendererLease: true, daemonCommit: true },
          ttlMs: options.quiescence.ttlMs ?? 15_000,
        },
        publication,
        handle: async (request) => {
          if (!(await options.ownsInstance())) throw new UpdateBlocked("Daemon instance changed");
          if (request.operation === "reclaimDependencies")
            throw new UpdateBlocked("Managed dependency retirement is unavailable on this controller");
          if (request.operation === "prepare") {
            const requested = binding.parse(request.binding);
            if (requested.mode === "daemon") {
              await verifyInstalledUpdateApproval({
                userHome,
                current: expected,
                candidateDigest: requested.candidateDigest,
                requireHold: false,
              });
            }
            return quiescence.prepare(requested);
          }

          const ticket = lease.parse(request.ticket);
          if (request.operation === "inspect") return quiescence.inspect(ticket);
          if (request.operation === "renew") return quiescence.renew(ticket);
          if (request.operation === "abort") {
            quiescence.abort(ticket);
            return { released: true };
          }
          if (ticket.mode === "renderer") return quiescence.commit(ticket);
          return quiescence.commitToShutdown(ticket, async () => {
            if (!(await options.ownsInstance())) throw new UpdateBlocked("Daemon instance changed");
            await verifyInstalledUpdateApproval({
              userHome,
              current: expected,
              candidateDigest: ticket.candidateDigest,
              requireHold: true,
            });
          });
        },
      }),
  });
  return {
    poll: observer.poll,
    async close() {
      quiescence.dispose();
      await observer.close();
    },
  };
}
