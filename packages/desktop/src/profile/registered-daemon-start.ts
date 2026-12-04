import type { RegisteredDaemon } from "./registered-daemon.js";

type Instance = { uid: number; pid: number; startedAt: string; serverId?: string | null; listen: string | null };

export async function ensureRegisteredDaemon(
  registration: RegisteredDaemon,
  ports: {
    uid: number;
    readLive(): Promise<Instance | null>;
    verify(expected: RegisteredDaemon): Promise<void>;
    registerColdStart(
      previous: RegisteredDaemon,
      start: () => Promise<RegisteredDaemon>,
    ): Promise<RegisteredDaemon>;
    authorizeColdStart(): Promise<void>;
    start(): Promise<{ spawned: boolean; instance: Instance }>;
  },
): Promise<RegisteredDaemon> {
  if (await ports.readLive()) {
    await ports.verify(registration);
    return registration;
  }
  return ports.registerColdStart(registration, async () => {
    if (await ports.readLive()) throw Error("Another daemon appeared during Neko Agent startup");
    await ports.authorizeColdStart();
    const { spawned, instance } = await ports.start();
    if (
      !spawned || instance.uid !== ports.uid || instance.serverId !== registration.serverId ||
      instance.listen !== registration.listen || !Number.isSafeInteger(instance.pid) ||
      instance.pid <= 0 || !instance.startedAt ||
      (instance.pid === registration.pid && instance.startedAt === registration.startedAt)
    ) throw Error("The started daemon does not match the Neko Agent registered workspace");
    const next = { ...registration, pid: instance.pid, startedAt: instance.startedAt };
    await ports.verify(next);
    return next;
  });
}
