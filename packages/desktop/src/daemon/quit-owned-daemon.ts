import type { DaemonInstance } from "@getpaseo/server/daemon-control";

type QuitIdentity = Pick<DaemonInstance, "pid" | "startedAt" | "uid" | "listen" | "serverId">;

export interface OwnedQuitTarget {
  home: string;
  identity: QuitIdentity;
}

/** A connection alone does not grant lifecycle authority. Compare the process
 * established by this app (or a trusted desktop handoff) to the actual lock. */
export function matchesOwnedQuitDaemon(
  expected: QuitIdentity,
  live: QuitIdentity | null,
  uid: number,
  allowOwnedStartupPromotion = false,
): boolean {
  return Boolean(
    live &&
    Number.isSafeInteger(expected.pid) &&
    expected.pid > 1 &&
    expected.pid === live.pid &&
    expected.uid === uid &&
    live.uid === uid &&
    expected.startedAt &&
    expected.startedAt === live.startedAt &&
    (expected.listen === live.listen || (allowOwnedStartupPromotion && expected.listen === null)) &&
    ((expected.serverId ?? null) === (live.serverId ?? null) ||
      (allowOwnedStartupPromotion && expected.serverId == null)),
  );
}
