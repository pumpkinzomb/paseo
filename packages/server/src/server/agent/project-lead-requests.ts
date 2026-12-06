import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { writePrivateFileAtomic } from "../private-files.js";

export const ProjectLeadDirectionSchema = z.enum(["supervisor", "subordinate"]);
export type ProjectLeadDirection = z.infer<typeof ProjectLeadDirectionSchema>;
const requestSchema = z
  .object({
    id: z.uuid(),
    requesterId: z.string().min(1),
    recipientId: z.string().min(1),
    coordinatorId: z.string().min(1),
    projectLeadId: z.string().min(1),
    expiresAt: z.number().int().nonnegative(),
  })
  .strict();
type LinkRequest = z.infer<typeof requestSchema>;

const REQUEST_TTL = 7 * 24 * 60 * 60 * 1000;

export function projectLeadPair(
  callerId: string,
  otherId: string,
  direction: ProjectLeadDirection,
) {
  return direction === "supervisor"
    ? { coordinatorId: otherId, projectLeadId: callerId }
    : { coordinatorId: callerId, projectLeadId: otherId };
}

export function parseOwnerProjectLeadCommand(text: string) {
  if (!/^\s*\/lead-link(?:\s|$)/u.test(text)) return undefined;
  const [command, direction, agentId, ...rest] = text.trim().split(/\s+/u);
  const parsed = ProjectLeadDirectionSchema.safeParse(direction);
  if (
    command !== "/lead-link" ||
    !parsed.success ||
    !agentId ||
    !/^[A-Za-z0-9_-]{1,256}$/.test(agentId) ||
    rest.length
  )
    throw new Error(
      "Use /lead-link supervisor <exact lead ID> or /lead-link subordinate <exact lead ID>.",
    );
  return { direction: parsed.data, agentId };
}

/** A durable inbox. Links are written separately by the host's serialized graph mutation. */
export class ProjectLeadRequests {
  private tail: Promise<unknown> = Promise.resolve();

  constructor(private readonly file: string) {}

  private async load() {
    const body = await readFile(this.file, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "[]";
      throw error;
    });
    return z
      .array(requestSchema)
      .max(512)
      .parse(JSON.parse(body))
      .filter((request) => request.expiresAt > Date.now());
  }

  private mutate<T>(action: (requests: LinkRequest[]) => Promise<T>): Promise<T> {
    const result = this.tail.then(async () => {
      const requests = await this.load();
      const output = await action(requests);
      await writePrivateFileAtomic(this.file, JSON.stringify(requests));
      return output;
    });
    this.tail = result.catch(() => undefined);
    return result;
  }

  async list(actorId: string) {
    await this.tail;
    return (await this.load()).filter(
      (entry) => entry.requesterId === actorId || entry.recipientId === actorId,
    );
  }

  request(
    requesterId: string,
    recipientId: string,
    direction: ProjectLeadDirection,
    validate: (pair: { coordinatorId: string; projectLeadId: string }) => Promise<boolean>,
  ) {
    return this.mutate(async (requests) => {
      const pair = projectLeadPair(requesterId, recipientId, direction);
      if (await validate(pair))
        return { status: "already_linked" as const, created: false, request: null };
      const existing = requests.find(
        (entry) =>
          entry.requesterId === requesterId &&
          entry.recipientId === recipientId &&
          entry.coordinatorId === pair.coordinatorId,
      );
      if (existing) return { status: "pending" as const, created: false, request: existing };
      if (
        requests.length >= 512 ||
        requests.filter(
          (entry) => entry.requesterId === requesterId || entry.recipientId === recipientId,
        ).length >= 32
      )
        throw Error(
          "There are too many pending lead link requests. Resolve existing requests first.",
        );
      const request = {
        ...pair,
        id: randomUUID(),
        requesterId,
        recipientId,
        expiresAt: Date.now() + REQUEST_TTL,
      };
      requests.push(request);
      return { status: "pending" as const, created: true, request };
    });
  }

  respond(
    actorId: string,
    requestId: string,
    decision: "accept" | "decline" | "withdraw",
    authorized: () => boolean,
    accept: (request: LinkRequest) => Promise<void>,
  ) {
    return this.mutate(async (requests) => {
      const index = requests.findIndex((request) => request.id === requestId);
      const request = requests[index];
      if (
        !request ||
        (decision === "withdraw" ? request.requesterId : request.recipientId) !== actorId
      )
        throw Error("No pending lead link request for this action.");
      if (!authorized()) throw Error("The lead session is no longer available.");
      if (decision === "accept") await accept(request);
      requests.splice(index, 1);
      return {
        status:
          decision === "accept"
            ? ("linked" as const)
            : decision === "decline"
              ? ("declined" as const)
              : ("withdrawn" as const),
        coordinatorId: request.coordinatorId,
        projectLeadId: request.projectLeadId,
      };
    });
  }
}
