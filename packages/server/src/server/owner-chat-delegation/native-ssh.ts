import { spawn } from "node:child_process";
import {
  DelegatedOperationControlRequestSchema,
  DelegatedOperationControlResponseSchema,
} from "@getpaseo/protocol/messages";
import type { z } from "zod";
import type { ConnectedHosts } from "../connected-hosts/index.js";

type Operation = z.infer<typeof DelegatedOperationControlRequestSchema.shape.operation>;
type Request = Extract<
  Operation,
  { kind: "issue" | "issue-workspace-task" | "revoke" | "native_card" }
>;
const responseSchema = DelegatedOperationControlResponseSchema.shape.payload.shape.result;

// Fixed helper only. User text and credentials are not shell arguments.
// The remote local helper authenticates the destination account independently.
const macOwnerHelper =
  'if test -x "/Applications/Neko Agent.app/Contents/Resources/bin/paseo"; then exec "/Applications/Neko Agent.app/Contents/Resources/bin/paseo" permit delegation destination-stdin; elif test -x "$HOME/Documents/Paseo/Neko Agent.app/Contents/Resources/bin/paseo"; then exec "$HOME/Documents/Paseo/Neko Agent.app/Contents/Resources/bin/paseo" permit delegation destination-stdin; elif test -x /Applications/Paseo.app/Contents/Resources/bin/paseo; then exec /Applications/Paseo.app/Contents/Resources/bin/paseo permit delegation destination-stdin; elif test -x "$HOME/Documents/Paseo/Paseo.app/Contents/Resources/bin/paseo"; then exec "$HOME/Documents/Paseo/Paseo.app/Contents/Resources/bin/paseo" permit delegation destination-stdin; else exit 127; fi';

export async function exchangeOwnerDelegation(
  hosts: ConnectedHosts,
  serverId: string,
  operation: Request,
  ownerCurrent: () => boolean,
) {
  if (
    (operation.kind === "issue" && operation.scope.target.destinationServerId !== serverId) ||
    (operation.kind === "issue-workspace-task" &&
      operation.readScope.target.destinationServerId !== serverId)
  )
    throw Error("Owner delegation destination mismatch");
  const { target, assertCurrent } = await hosts.trustedOwnerSshRoute(serverId, ownerCurrent);
  assertCurrent();
  return new Promise<NonNullable<z.infer<typeof responseSchema>>>((resolve, reject) => {
    const child = spawn(
      "/usr/bin/ssh",
      [
        "-T",
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        "UpdateHostKeys=no",
        "-o",
        "ClearAllForwardings=yes",
        "-o",
        "ConnectTimeout=5",
        ...(target.sshPort ? ["-p", String(target.sshPort)] : []),
        "--",
        target.host,
        macOwnerHelper,
      ],
      { stdio: ["pipe", "pipe", "ignore"], timeout: 15_000, killSignal: "SIGKILL" },
    );
    let output = "";
    child.stdin.on("error", () => {});
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (output.length + chunk.length > 8192) {
        output = "";
        child.kill("SIGKILL");
      } else output += chunk;
    });
    const refuse = () =>
      reject(Error("The authenticated destination did not complete the delegation"));
    child.once("error", refuse);
    child.once("close", (code) => {
      if (code !== 0) return refuse();
      try {
        const parsed = responseSchema.parse(JSON.parse(output));
        const expected = {
          issue: "credential",
          "issue-workspace-task": "grants",
          native_card: "cardResolved",
        };
        const field = Object.hasOwn(expected, operation.kind)
          ? expected[operation.kind as keyof typeof expected]
          : "removed";
        if (!parsed || !(field in parsed)) return refuse();
        // The caller must recheck live owner authority and revoke if custody fails.
        resolve(parsed);
      } catch {
        refuse();
      }
    });
    child.stdin.end(JSON.stringify({ destinationServerId: serverId, operation }));
  });
}
