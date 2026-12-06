import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/** Isolates authority for new agent-bound mutations from legacy host-wide MCP access. */
export function createAgentMcpCallerBinding() {
  const key = randomBytes(32);
  const tokenFor = (agentId: string) =>
    createHmac("sha256", key)
      .update("paseo:mcp:own-task-recovery:v1\0")
      .update(agentId)
      .digest("hex");

  return {
    tokenFor,
    verifies(callerQuery: unknown, authorization: string | undefined): callerQuery is string {
      if (typeof callerQuery !== "string" || !callerQuery || callerQuery.length > 256) return false;
      const bearer = /^Bearer ([a-f0-9]{64})$/i.exec(authorization ?? "")?.[1];
      return Boolean(
        bearer && timingSafeEqual(Buffer.from(tokenFor(callerQuery)), Buffer.from(bearer)),
      );
    },
  };
}
