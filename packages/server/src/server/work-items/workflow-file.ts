import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { writeJsonFileAtomic } from "../atomic-file.js";
import type { WorkflowPersistence } from "./dispatch-journal.js";

const id = z.string().min(1).max(256);
const scope = z.object({
  projectId: id,
  workflowId: id,
  ownerAgentId: id.optional(),
  workspaceId: id.optional(),
});
const claim = z.object({ scope, nodeId: id, launchKey: id });
const agent = z.object({ serverId: id, agentId: id });
const blocker = z.string().min(1).max(4000);
const node = z.object({
  id,
  dependsOn: z.array(id).max(100),
  state: z.enum(["queued", "claimed", "running", "blocked", "accepted"]),
  notBeforeMs: z.number().finite().optional(),
  claim: claim.optional(),
  launchStarted: z.boolean().optional(),
  agent: agent.optional(),
  blocker: blocker.optional(),
  failedAttempts: z
    .array(z.object({ claim, agent, reason: blocker }))
    .max(2)
    .optional(),
  review: z.string().min(1).max(4000).optional(),
  worker: z
    .object({
      title: z.string().min(1).max(60),
      provider: z.string().min(1).max(256),
      prompt: z.string().min(1).max(12000),
    })
    .optional(),
});
const schema = z.object({
  version: z.literal(1),
  workflows: z.array(
    z.object({
      scope,
      maxConcurrent: z.number().int().min(1).max(100),
      paused: z.boolean().default(false),
      nodes: z.array(node).min(1).max(100),
    }),
  ),
});

export function createWorkflowFile(paseoHome: string): WorkflowPersistence {
  const path = join(paseoHome, "coordinator-workflows.json");
  return {
    async read() {
      try {
        return schema.parse(JSON.parse(await readFile(path, "utf8"))).workflows;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      }
    },
    async write(workflows) {
      await writeJsonFileAtomic(path, schema.parse({ version: 1, workflows }));
    },
  };
}
