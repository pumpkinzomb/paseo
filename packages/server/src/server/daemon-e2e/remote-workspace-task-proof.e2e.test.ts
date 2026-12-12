import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHostClient } from "@getpaseo/client/node";
import { expect, test } from "vitest";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { ConnectedHosts } from "../connected-hosts/index.js";
import { createToolHosts } from "../agent/host-operations/index.js";

test("remote task proof verifies only on exact protected linked daemon route", { timeout: 60_000 }, async () => {
  const agentClients = createTestAgentClients();
  const book = await createTestPaseoDaemon({ agentClients });
  const mini = await createTestPaseoDaemon({ agentClients });
  const direct = (daemon: TestPaseoDaemon) => createHostClient(`127.0.0.1:${daemon.port}`, {
    clientId: randomUUID(),
    reconnect: { enabled: false },
    localCredential: async () => (await readFile(join(daemon.paseoHome, "local-credential"), "utf8")).trim(),
  });
  const a = direct(book);
  const b = direct(mini);
  const destination = mini.daemon.getServerId();
  const origin = book.daemon.getServerId();
  const connection = `127.0.0.1:${mini.port}`;
  const directory = await mkdtemp(join(tmpdir(), "paseo-task-proof-route-"));
  const transport = new ConnectedHosts(directory, { serverId: origin, label: "Book", version: "0.21.1" });
  try {
    await Promise.all([a.connect(), b.connect()]);
    await a.addHost({ connection, expectedServerId: destination });
    await transport.add({ connection, expectedServerId: destination }, { sourceId: "owner", manageSources: true });
    const hosts = createToolHosts(transport);
    await expect.poll(async () => [
      (await a.listHosts()).hosts[0]?.status,
      (await hosts.directory()).hosts[0]?.status,
    ], { timeout: 15000 }).toEqual(["online", "online"]);
    const manager = await a.createAgent({
      cwd: book.staticDir, provider: "codex", labels: { "paseo.role": "assistant" },
    });
    const lead = await b.createAgent({
      cwd: mini.staticDir, provider: "claude", labels: { "paseo.role": "assistant" },
    });
    const workspaceId = (await b.fetchAgent(lead.id))!.agent.workspaceId!;
    const projectId = (await b.findWorkspace(workspaceId))!.projectId;
    await a.updateAgent(manager.id, { projectLeadLink: { projectLeadId: lead.id, serverId: destination, linked: true } });
    const readScope = {
      subject: { originServerId: origin, originAgentId: manager.id },
      target: { destinationServerId: destination, workspaceId, projectId },
      action: "workspace.files.read" as const,
    };
    const response = await b.manageDelegatedOperation({
      kind: "issue-workspace-task", readScope, durationMs: 60000, taskObservation: true,
    });
    if (!response.result || !("grants" in response.result)) throw Error(response.error ?? "No test grant");
    const { grant, credential } = response.result.grants.find(({ grant }) => grant.scope.action === "workspace.task.observe")!;
    const linkedBindingId = async () => {
      const result = await readFile(join(mini.paseoHome, "project-lead-reports.json"), "utf8").catch(() => '{"bindings":[]}');
      return (JSON.parse(result) as { bindings: Array<{ bindingId: string; coordinatorId: string; subordinateId: string }> }).bindings
        .find((binding) => binding.coordinatorId === manager.id && binding.subordinateId === lead.id)?.bindingId;
    };
    await expect.poll(linkedBindingId, { timeout: 15000 }).toBeTruthy();
    const bindingId = (await linkedBindingId())!;
    const request = { scope: grant.scope, credential, bindingId, leadAgentId: lead.id };
    const prove = (input = request) => hosts.useConfidential!(
      destination, (client) => client.proveRemoteWorkspaceTask(input), undefined, ["workspace.read"],
    );
    await expect(b.proveRemoteWorkspaceTask(request)).rejects.toMatchObject({ code: "permission_denied" });
    await expect(prove({ ...request, bindingId: randomUUID() })).rejects.toMatchObject({ code: "permission_denied" });
    await expect(prove({ ...request, scope: readScope })).rejects.toMatchObject({ code: "permission_denied" });
    await expect(prove()).resolves.toMatchObject({ verified: true });
    await b.manageDelegatedOperation({ kind: "revoke", grantId: grant.grantId });
    await expect(prove()).rejects.toMatchObject({ code: "permission_denied" });
  } finally {
    await Promise.allSettled([a.close(), b.close(), transport.close()]);
    await Promise.allSettled([book.close(), mini.close(), rm(directory, { recursive: true, force: true })]);
  }
});
