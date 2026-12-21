import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import {
  MemoryLookupSchema,
  DelegatedOperationControlRequestSchema,
  DelegatedOperationControlResponseSchema,
} from "@getpaseo/protocol/messages";
import { Command } from "commander";
import type { z } from "zod";
import { connectToDaemon } from "../../utils/client.js";
import { selectDaemonTarget } from "../../utils/daemon-target.js";

const operationSchema = DelegatedOperationControlRequestSchema.shape.operation;
type Operation = z.infer<typeof operationSchema>;
type Adopt = Extract<Operation, { kind: "adopt" }>;
type OwnerClient = Awaited<ReturnType<typeof connectToDaemon>>;

function operation(input: unknown): Operation {
  const parsed = operationSchema.safeParse(input);
  // Never format a Zod issue: it may contain a credential supplied through stdin.
  if (!parsed.success) throw Error("Invalid delegated operation or scope");
  return parsed.data;
}

function json(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw Error("Invalid delegation JSON");
  }
}

function zDestinationEnvelope(input: unknown) {
  if (
    !input ||
    typeof input !== "object" ||
    !("destinationServerId" in input) ||
    !("operation" in input) ||
    typeof input.destinationServerId !== "string" ||
    !/^[A-Za-z0-9_.:@-]{1,128}$/.test(input.destinationServerId)
  )
    throw Error("Invalid destination owner envelope");
  const op = operation(input.operation);
  if (
    op.kind !== "issue" &&
    op.kind !== "issue-workspace-task" &&
    op.kind !== "revoke" &&
    op.kind !== "native_card"
  )
    throw Error("Unexpected destination operation");
  return { destinationServerId: input.destinationServerId, operation: op };
}

async function ownerClient(home?: string) {
  return connectToDaemon({
    target: selectDaemonTarget({ home }, process.env, true),
    requireOwnerEndpoint: true,
  });
}

function requireDaemon(client: OwnerClient, expected: string) {
  if (client.getLastServerInfoMessage()?.serverId !== expected)
    throw Error("Connected daemon does not match the requested server ID");
}

function sshOrigin(target: string, adoption: Adopt): Promise<void> {
  // Do not accept shell syntax, SSH options or arbitrary remote commands here.
  // OpenSSH can still resolve a normal configured host alias.
  if (!/^(?:[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}@)?[A-Za-z0-9_][A-Za-z0-9_.-]{0,252}$/.test(target))
    throw Error("Use an existing SSH host alias or user@host");
  return new Promise<void>((resolve, reject) => {
    const child = spawn(
      "/usr/bin/ssh",
      [
        "-T",
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        "ClearAllForwardings=yes",
        "--",
        target,
        "paseo",
        "permit",
        "delegation",
        "accept-stdin",
      ],
      { stdio: ["pipe", "pipe", "ignore"], timeout: 30_000, killSignal: "SIGKILL" },
    );
    // When the peer disconnects before reading: close/exit determines success, not stdin alone.
    child.stdin.on("error", () => {});
    child.once("error", () => {});
    let acknowledgment = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      acknowledgment += chunk;
      if (acknowledgment.length > 256) {
        acknowledgment = "";
        child.kill("SIGKILL");
      }
    });
    child.once("close", (code) => {
      if (code !== 0 || acknowledgment !== `adopted:${adoption.grant.grantId}\n`) {
        reject(Error("Origin did not confirm custody over SSH"));
        return;
      }
      resolve();
    });
    child.stdin.end(JSON.stringify(adoption));
  });
}

function requireIssuedScope(op: Adopt, expected: Adopt["grant"]["scope"], durationMs: number) {
  const now = Date.now();
  const actual = op.grant.scope;
  if (
    actual.action !== expected.action ||
    actual.subject.originServerId !== expected.subject.originServerId ||
    actual.subject.originAgentId !== expected.subject.originAgentId ||
    actual.target.destinationServerId !== expected.target.destinationServerId ||
    actual.target.projectId !== expected.target.projectId ||
    actual.target.workspaceId !== expected.target.workspaceId ||
    actual.target.sourceWorkspaceId !== expected.target.sourceWorkspaceId ||
    actual.target.agentId !== expected.target.agentId ||
    op.grant.expiresAt <= now ||
    op.grant.expiresAt > now + durationMs
  )
    throw Error("Destination returned a different scope");
}

async function manage(client: OwnerClient, op: Operation) {
  const payload = await client.manageDelegatedOperation(op);
  const parsed = DelegatedOperationControlResponseSchema.shape.payload.safeParse(payload);
  if (!parsed.success) throw Error("Invalid delegation response");
  return parsed.data;
}

export async function issueAndAdopt(
  client: OwnerClient,
  issue: Extract<Operation, { kind: "issue" }>,
  adoptAtOrigin: (adoption: Adopt) => Promise<void>,
) {
  requireDaemon(client, issue.scope.target.destinationServerId);
  let result: Awaited<ReturnType<typeof manage>>;
  try {
    result = await manage(client, issue);
  } catch {
    throw Error("Destination did not confirm grant issuance");
  }
  if (result.error || !result.result || !("grant" in result.result))
    throw Error("Destination refused scoped grant issuance");
  const grantId = result.result.grant.grantId;
  try {
    const op = operation({ kind: "adopt", ...result.result });
    if (op.kind !== "adopt") throw Error("Invalid origin handoff");
    requireIssuedScope(op, issue.scope, issue.durationMs);
    await adoptAtOrigin(op);
    return { grantId, expiresAt: op.grant.expiresAt };
  } catch {
    const rollback = await manage(client, { kind: "revoke", grantId }).catch(() => null);
    if (rollback && !rollback.error && rollback.result && "removed" in rollback.result)
      throw Error("Origin custody failed. Destination grant is not active.");
    throw Error(
      `Origin custody and automatic revocation could not be verified. Revoke grant ${grantId} on this destination.`,
    );
  }
}

async function readStdin() {
  if (process.stdin.isTTY) throw Error("This command requires a private stdin pipe");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 8192) throw Error("Delegation envelope is too large");
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function createDelegationCommand(): Command {
  const command = new Command("delegation").description(
    "Manage exact agent delegation as a local owner",
  );
  command
    .command("grant")
    .description("Grant from this destination and enroll on a trusted origin over SSH")
    .requiredOption(
      "--origin <ssh-alias>",
      "Existing strict known-host SSH alias for the origin owner",
    )
    .requiredOption(
      "--scope <json>",
      "Exact scope using registered daemon, project, workspace and agent IDs",
    )
    .option("--minutes <number>", "Grant validity in minutes (1–480)", "60")
    .option("--home <path>", "This destination's local Paseo home")
    .action(async (options: { origin: string; scope: string; minutes: string; home?: string }) => {
      const issue = operation({
        kind: "issue",
        scope: json(options.scope),
        durationMs: /^\d+$/.test(options.minutes) ? Number(options.minutes) * 60_000 : NaN,
      });
      if (issue.kind !== "issue") throw Error("Invalid issuance request");
      const client = await ownerClient(options.home);
      try {
        const result = await issueAndAdopt(client, issue, (adopt) =>
          sshOrigin(options.origin, adopt),
        );
        process.stdout.write(JSON.stringify(result) + "\n");
      } finally {
        await client.close();
      }
    });
  command
    .command("revoke")
    .description("Revoke a grant on its local destination daemon")
    .argument("<grant-id>")
    .requiredOption("--server <id>", "Expected destination server ID")
    .option("--home <path>", "This destination's local Paseo home")
    .action(async (grantId: string, options: { home?: string; server: string }) => {
      const revoke = operation({ kind: "revoke", grantId });
      const client = await ownerClient(options.home);
      try {
        requireDaemon(client, options.server);
        const result = await manage(client, revoke);
        if (result.error || !result.result || !("removed" in result.result))
          throw Error("Destination did not confirm revocation");
        process.stdout.write(JSON.stringify({ grantId, removed: result.result.removed }) + "\n");
      } finally {
        await client.close();
      }
    });
  command
    .command("memory-stdin", { hidden: true })
    .description("Read-only local notebook lookup on a verified owner connection")
    .action(async () => {
      if (process.stdin.isTTY) throw Error("Private input required");
      const client = await ownerClient();
      try {
        if (!client.getLastServerInfoMessage()?.features?.linkedMemory)
          throw Error("Update the destination daemon");
        const lines = createInterface({ input: process.stdin });
        for await (const line of lines) {
          const reply = await answerMemoryLookup(client, line);
          process.stdout.write(JSON.stringify(reply) + "\n");
        }
      } finally {
        await client.close();
      }
    });
  command
    .command("destination-stdin", { hidden: true })
    .description("Internal destination owner endpoint for a trusted chat handoff")
    .action(async () => {
      const raw = zDestinationEnvelope(json(await readStdin()));
      const client = await ownerClient();
      try {
        requireDaemon(client, raw.destinationServerId);
        if (
          (raw.operation.kind === "issue" &&
            raw.operation.scope.target.destinationServerId !== raw.destinationServerId) ||
          (raw.operation.kind === "issue-workspace-task" &&
            raw.operation.readScope.target.destinationServerId !== raw.destinationServerId)
        )
          throw Error("Destination scope mismatch");
        const result = await manage(client, raw.operation);
        if (result.error || !result.result) throw Error("Destination declined the handoff");
        process.stdout.write(JSON.stringify(result.result) + "\n");
      } catch {
        throw Error("Destination owner did not complete the chat handoff");
      } finally {
        await client.close();
      }
    });
  command
    .command("accept-stdin", { hidden: true })
    .description("Internal owner-to-owner SSH handoff")
    .action(async () => {
      const adopt = operation(json(await readStdin()));
      if (adopt.kind !== "adopt") throw Error("Invalid custody envelope");
      const client = await ownerClient();
      try {
        requireDaemon(client, adopt.grant.scope.subject.originServerId);
        const result = await manage(client, adopt);
        if (
          result.error ||
          !result.result ||
          !("grantId" in result.result) ||
          result.result.grantId !== adopt.grant.grantId ||
          result.result.expiresAt !== adopt.grant.expiresAt
        )
          throw Error("Origin refused custody");
        process.stdout.write(`adopted:${adopt.grant.grantId}\n`);
      } catch {
        // The raw daemon/transport error may reflect protocol contents.
        throw Error("Origin did not confirm custody");
      } finally {
        await client.close();
      }
    });
  return command;
}

export async function answerMemoryLookup(client: OwnerClient, line: string) {
  if (line.length > 4096) throw Error("Invalid lookup");
  const { id, search, serverId } = JSON.parse(line);
  if (typeof id !== "string" || id.length !== 36 || typeof serverId !== "string")
    throw Error("Invalid lookup");
  requireDaemon(client, serverId);
  const result = await client.manageOwnerMemory({
    kind: "read",
    localOnly: true,
    search: MemoryLookupSchema.parse(search),
  });
  return { id, result: result.linked ?? { hits: [], more: false, unavailable: [] } };
}
