import { execFileSync } from "node:child_process";
import { appendFile, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createPaseoApi } from "@getpaseo/client";
import { createHostClient } from "@getpaseo/client/node";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { expect, test } from "vitest";
import { listPassiveLeadNotes } from "../agent/passive-lead-notes.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
}

test(
  "a live Lead can manage verified connected tasks without individual grants while workers retain scoped delegation",
  { timeout: 130_000 },
  async () => {
    const a = await createTestPaseoDaemon();
    const b = await createTestPaseoDaemon();
    const openMcp: Client[] = [];
    const ca = createHostClient(`127.0.0.1:${a.port}`, { clientId: "cleanup-origin" });
    const cb = createHostClient(`127.0.0.1:${b.port}`, { clientId: "cleanup-destination" });
    const denied = createHostClient(`127.0.0.1:${b.port}`, {
      clientId: "cleanup-no-workspace-grant",
      sessionPermissions: ["daemon.read"],
    });
    const sourceOwner = new DaemonClient({
      url: `ws://127.0.0.1:${a.port}/ws`,
      clientId: "cleanup-local-owner-origin",
      socketPath: a.ownerEndpoint,
    });
    const destinationOwner = new DaemonClient({
      url: `ws://127.0.0.1:${b.port}/ws`,
      clientId: "cleanup-local-owner-destination",
      socketPath: b.ownerEndpoint,
    });
    const api = createPaseoApi(ca);
    async function mcp(agentId: string, bound = true) {
      const client = new Client({ name: "cleanup-preview-test", version: "1" });
      openMcp.push(client);
      const token = a.daemon.agentManager.getAgentMcpToken(agentId);
      if (!token) throw new Error("Missing test agent MCP registration");
      await client.connect(
        new StreamableHTTPClientTransport(
          new URL(`http://127.0.0.1:${a.port}/_internal/mcp/agents`),
          bound ? { requestInit: { headers: { Authorization: "Bearer " + token } } } : {},
        ),
      );
      return client;
    }
    try {
      await Promise.all([
        ca.connect(),
        cb.connect(),
        denied.connect(),
        sourceOwner.connect(),
        destinationOwner.connect(),
      ]);
      const serverId = cb.getLastServerInfoMessage()!.serverId;
      await api.hosts.add({ connection: `127.0.0.1:${b.port}`, expectedServerId: serverId });
      await expect
        .poll(async () => (await api.hosts.list()).hosts[0]?.status, { timeout: 12_000 })
        .toBe("online");
      const local = await api.workspaces.create({
        source: { kind: "directory", path: a.workDir },
      });
      const localOtherDir = join(a.workDir, "separate-project");
      await mkdir(localOtherDir);
      const localOther = await api.workspaces.create({
        source: { kind: "directory", path: localOtherDir },
      });
      const localOtherProject = (await ca.findWorkspace(localOther.id))!.projectId;
      const lead = await ca.createAgent({
        provider: "claude",
        cwd: a.workDir,
        workspaceId: local.id,
        labels: { "paseo.role": "assistant" },
      });
      const worker = await ca.createAgent({
        provider: "claude",
        cwd: a.workDir,
        workspaceId: local.id,
        title: "Cleanup Lead",
        labels: { "paseo.parent-agent-id": lead.id },
      });
      const [bound, workerMcp] = await Promise.all([
        mcp(lead.id),

        mcp(worker.id),
      ]);
      const preview = (client: Client, args: Record<string, string | number>) =>
        client.callTool({ name: "inspect_workspace_cleanup", arguments: args });

      const repo = join(b.workDir, "repository");
      await mkdir(repo);
      git(repo, "init", "-b", "main");
      await writeFile(join(repo, "README.md"), "disposable cleanup fixture\n");
      git(repo, "add", "README.md");
      git(
        repo,
        "-c",
        "user.email=fixture@example.invalid",
        "-c",
        "user.name=Fixture",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-m",
        "base",
      );
      const head = git(repo, "rev-parse", "HEAD");
      git(repo, "update-ref", "refs/remotes/origin/main", head);
      const source = (
        await cb.createWorkspace({
          source: { kind: "directory", path: repo },
        })
      ).workspace!;
      const projectId = (await cb.findWorkspace(source.id))!.projectId;
      const task = (
        await cb.createWorkspace({
          source: {
            kind: "worktree",
            cwd: repo,
            baseBranch: "main",
            worktreeSlug: "task-preview-fixture",
          },
        })
      ).workspace!;
      const args = { serverId, projectId, sourceWorkspaceId: source.id };
      const result = await preview(bound, args);
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        ...args,
        baseline: "local_remote_tracking_ref",
        candidates: [
          { workspaceId: task.id, status: "merged_clean", baseSha: head, headSha: head },
        ],
      });
      await writeFile(join(task.workspaceDirectory, "keep.txt"), "pending user data");
      expect((await preview(bound, args)).structuredContent).toMatchObject({
        candidates: [{ workspaceId: task.id, status: "dirty" }],
      });

      const localArgs = { projectId: localOtherProject, sourceWorkspaceId: localOther.id };
      expect((await preview(bound, localArgs)).structuredContent).toMatchObject({
        ...localArgs,
        candidates: [],
      });
      await expect(mcp(lead.id, false)).rejects.toThrow(/401|Unauthorized/i);
      expect((await preview(workerMcp, args)).structuredContent).toMatchObject({
        ...args,
        candidates: [{ workspaceId: task.id, status: "dirty" }],
      });
      expect((await preview(bound, { ...args, projectId: localOtherProject })).isError).toBe(true);
      expect((await preview(bound, { ...args, sourceWorkspaceId: task.id })).isError).toBe(true);
      expect((await preview(bound, { ...args, cwd: repo })).isError).toBe(true);
      expect((await preview(bound, { serverId })).isError).toBe(true);
      await expect(
        denied.previewWorkspaceCleanup({
          projectId,
          sourceWorkspaceId: source.id,
          limit: 8,
        }),
      ).rejects.toMatchObject({ code: "access_denied" });
      expect(
        (
          await bound.callTool({
            name: "archive_workspace_conversation",
            arguments: { serverId, workspaceId: task.id, headSha: head, baseSha: head },
          })
        ).isError,
      ).toBe(true);
      expect(await cb.findWorkspace(task.id)).not.toBeNull();
      expect(git(task.workspaceDirectory, "rev-parse", "HEAD")).toBe(head);
      await unlink(join(task.workspaceDirectory, "keep.txt"));
      const originServerId = ca.getLastServerInfoMessage()!.serverId;
      const scope = {
        action: "workspace.conversation.archive",
        subject: { originServerId, originAgentId: worker.id },
        target: {
          destinationServerId: serverId,
          projectId,
          sourceWorkspaceId: source.id,
          workspaceId: task.id,
        },
      } as const;
      const archive = (client: Client, sha = head) =>
        client.callTool({
          name: "archive_workspace_conversation",
          arguments: { ...args, workspaceId: task.id, headSha: sha, baseSha: head },
        });
      expect((await archive(workerMcp)).isError).toBe(true);
      const request = { kind: "issue", scope, durationMs: 60_000 } as const;
      const noAuthority = await cb.manageDelegatedOperation(request);
      expect(noAuthority.result).toBeNull();
      expect(noAuthority.error).toContain("Authenticated owner");
      const issued = await destinationOwner.manageDelegatedOperation(request);
      if (!issued.result || !("credential" in issued.result))
        throw Error("Fixture owner enrollment failed: " + issued.error);
      const { grant, credential } = issued.result;
      const adoption = await sourceOwner.manageDelegatedOperation({
        kind: "adopt",
        grant,
        credential,
      });
      expect(adoption.result).toMatchObject({ grantId: grant.grantId });
      expect((await archive(workerMcp, "e".repeat(40))).isError).toBe(true);
      expect((await archive(bound, "f".repeat(40))).isError).toBe(true);
      expect(await cb.findWorkspace(task.id)).not.toBeNull();
      expect(
        (
          await destinationOwner.manageDelegatedOperation({
            kind: "revoke",
            grantId: grant.grantId,
          })
        ).result,
      ).toEqual({ removed: true });
      expect((await archive(workerMcp)).isError).toBe(true);
      const reissued = (await destinationOwner.manageDelegatedOperation(request)).result;
      if (!reissued || !("credential" in reissued))
        throw Error("Fixture owner re-enrollment failed");
      const renewed = await sourceOwner.manageDelegatedOperation({ kind: "adopt", ...reissued });
      expect(renewed.error).toBeNull();
      await expect(
        cb.archiveCleanupConversation({
          credential: { kind: "managedSession" },
          originServerId,
          originAgentId: lead.id,
          projectId,
          sourceWorkspaceId: source.id,
          workspaceId: task.id,
          headSha: head,
          baseSha: head,
        }),
      ).rejects.toThrow();
      expect(await cb.findWorkspace(task.id)).not.toBeNull();
      const archived = await archive(bound);
      expect(archived.isError).not.toBe(true);
      expect(archived.structuredContent).toMatchObject({
        workspaceId: task.id,
        archived: true,
        removedDirectory: false,
      });
      expect(await cb.findWorkspace(task.id)).toBeNull();
      expect(git(task.workspaceDirectory, "rev-parse", "HEAD")).toBe(head);

      const disposable = (
        await cb.createWorkspace({
          source: {
            kind: "worktree",
            cwd: repo,
            baseBranch: "main",
            worktreeSlug: "task-checkout-archive",
          },
        })
      ).workspace!;
      const removeCheckout = (client: Client, sha = head) =>
        client.callTool({
          name: "archive_completed_workspace_checkout",
          arguments: { ...args, workspaceId: disposable.id, headSha: sha, baseSha: head },
        });
      // Even for the same origin Lead and destination task, conversation
      // archive authority does not authorize checkout removal.
      const conversationOnly = (
        await destinationOwner.manageDelegatedOperation({
          kind: "issue",
          scope: { ...scope, target: { ...scope.target, workspaceId: disposable.id } },
          durationMs: 60_000,
        })
      ).result;
      if (!conversationOnly || !("credential" in conversationOnly))
        throw Error("Conversation-only fixture grant could not be issued");
      expect(
        (await sourceOwner.manageDelegatedOperation({ kind: "adopt", ...conversationOnly })).error,
      ).toBeNull();
      expect((await removeCheckout(workerMcp)).isError).toBe(true);
      const checkoutGrant = (
        await destinationOwner.manageDelegatedOperation({
          kind: "issue",
          scope: {
            ...scope,
            action: "workspace.checkout.archive",
            target: { ...scope.target, workspaceId: disposable.id },
          },
          durationMs: 60_000,
        })
      ).result;
      if (!checkoutGrant || !("credential" in checkoutGrant))
        throw Error("Checkout enrollment failed");
      expect(
        (await sourceOwner.manageDelegatedOperation({ kind: "adopt", ...checkoutGrant })).error,
      ).toBeNull();
      expect((await removeCheckout(workerMcp, "e".repeat(40))).isError).toBe(true);
      expect((await removeCheckout(bound, "f".repeat(40))).isError).toBe(true);
      await appendFile(join(repo, ".git", "info", "exclude"), "\n.keep-secret-fixture\n");
      const ignored = join(disposable.workspaceDirectory, ".keep-secret-fixture");
      await writeFile(ignored, "private ignored data");
      expect((await removeCheckout(bound)).isError).toBe(true);
      expect(await readFile(ignored, "utf8")).toBe("private ignored data");
      await unlink(ignored);
      const remoteLead = await cb.createAgent({
        provider: "claude",
        cwd: repo,
        workspaceId: source.id,
        labels: { "paseo.role": "assistant" },
      });
      const note = {
        name: "post_passive_lead_note",
        arguments: {
          serverId,
          recipientId: remoteLead.id,
          noteId: "55555555-5555-4555-8555-555555555555",
          text: "An informational note only.",
        },
      };
      const workerNote = await workerMcp.callTool({
        ...note,
        arguments: { ...note.arguments, noteId: "55555555-5555-4555-8555-555555555556" },
      });
      expect(workerNote.structuredContent).toMatchObject({
        recipientId: remoteLead.id,
        startedAgent: false,
      });
      const delivered = await bound.callTool(note);
      expect(delivered.isError, JSON.stringify(delivered)).not.toBe(true);
      expect(delivered.structuredContent).toMatchObject({
        recipientId: remoteLead.id,
        startedAgent: false,
      });
      const retried = await bound.callTool(note);
      expect(retried.structuredContent).toEqual(delivered.structuredContent);
      const notes = await listPassiveLeadNotes(b.paseoHome, remoteLead.id);
      expect(notes).toHaveLength(2);
      expect(notes).toEqual(
        expect.arrayContaining(
          [worker.id, lead.id].map((sourceAgentId) =>
            expect.objectContaining({ sourceAgentId, text: note.arguments.text }),
          ),
        ),
      );
      const passiveState = (await cb.fetchAgent(remoteLead.id))!.agent;
      expect(passiveState.lastUserMessageAt).toBeNull();
      expect(passiveState.activeTurn ?? null).toBeNull();
      const remoteModel = (await cb.listProviderModels("claude", { cwd: repo })).models.find(
        (model) => model.isSelectable !== false && model.id !== remoteLead.model,
      )?.id;
      if (!remoteModel) throw Error("Fixture destination model missing");
      const update = {
        name: "update_delegated_remote_agent",
        arguments: { serverId, agentId: remoteLead.id, settings: { model: remoteModel } },
      };
      expect((await workerMcp.callTool(update)).isError).toBe(true);
      // The manager path needs no owner-chat credential. A Worker still uses the scoped route.
      const managed = await bound.callTool(update);
      expect(managed.isError, JSON.stringify(managed)).not.toBe(true);
      expect(managed.structuredContent).toMatchObject({
        agentId: remoteLead.id,
        model: remoteModel,
      });
      const modelScope = {
        action: "agent.model.update",
        subject: { originServerId, originAgentId: worker.id },
        target: {
          destinationServerId: serverId,
          projectId,
          workspaceId: source.id,
          agentId: remoteLead.id,
        },
      } as const;
      const modelIssue = (
        await destinationOwner.manageDelegatedOperation({
          kind: "issue",
          scope: modelScope,
          durationMs: 60_000,
        })
      ).result;
      if (!modelIssue || !("credential" in modelIssue))
        throw Error("Model grant enrollment failed");
      await sourceOwner.manageDelegatedOperation({ kind: "adopt", ...modelIssue });
      const changed = await workerMcp.callTool(update);
      expect(changed.isError).not.toBe(true);
      expect(changed.structuredContent).toMatchObject({
        agentId: remoteLead.id,
        provider: "claude",
        model: remoteModel,
      });
      expect((await cb.fetchAgent(remoteLead.id))!.agent.model).toBe(remoteModel);
      expect(
        (
          await destinationOwner.manageDelegatedOperation({
            kind: "revoke",
            grantId: modelIssue.grant.grantId,
          })
        ).result,
      ).toEqual({ removed: true });
      expect((await workerMcp.callTool(update)).isError).toBe(true);
      const codexModel = (await cb.listProviderModels("codex", { cwd: repo })).models.find(
        (candidate) => candidate.isSelectable !== false,
      )?.id;
      if (!codexModel) throw Error("Fixture Codex model missing");
      const switchInput = {
        name: "update_delegated_remote_agent",
        arguments: {
          serverId,
          agentId: remoteLead.id,
          provider: "codex",
          handoffPrompt: "Continue with this small test.",
          settings: { model: codexModel },
        },
      };
      expect((await workerMcp.callTool(switchInput)).isError).toBe(true);
      const switchScope = { ...modelScope, action: "agent.provider.switch" } as const;
      const switchIssue = (
        await destinationOwner.manageDelegatedOperation({
          kind: "issue",
          scope: switchScope,
          durationMs: 60_000,
        })
      ).result;
      if (!switchIssue || !("credential" in switchIssue))
        throw Error("Provider switch grant enrollment failed");
      await sourceOwner.manageDelegatedOperation({ kind: "adopt", ...switchIssue });
      const second = await cb.createAgent({
        provider: "claude",
        cwd: repo,
        workspaceId: source.id,
        labels: { "paseo.role": "assistant" },
      });
      const direct = {
        ...switchInput,
        arguments: { ...switchInput.arguments, agentId: second.id },
      };
      expect((await workerMcp.callTool(direct)).isError).toBe(true);
      const managedSwitch = await bound.callTool(direct);
      expect(managedSwitch.isError, JSON.stringify(managedSwitch)).not.toBe(true);
      expect((await cb.fetchAgent(second.id))!.agent).toMatchObject({
        id: second.id,
        provider: "codex",
        model: codexModel,
      });
      const switched = await workerMcp.callTool(switchInput);
      expect(switched.isError, JSON.stringify(switched)).not.toBe(true);
      expect(switched.structuredContent).toMatchObject({
        agentId: remoteLead.id,
        provider: "codex",
        model: codexModel,
      });
      expect((await cb.fetchAgent(remoteLead.id))!.agent).toMatchObject({
        id: remoteLead.id,
        provider: "codex",
      });
      // Creating the fixture can leave async setup or its Git subprocess winding down.
      let retired = await removeCheckout(bound);
      await expect
        .poll(
          async () => {
            if (
              retired.isError &&
              /setup is still running|open process or file consumer/.test(JSON.stringify(retired))
            )
              retired = await removeCheckout(bound);
            return retired.isError ? JSON.stringify(retired) : "retired";
          },
          { timeout: 10000 },
        )
        .toBe("retired");
      expect(retired.isError, JSON.stringify(retired)).not.toBe(true);
      expect(retired.structuredContent).toMatchObject({
        workspaceId: disposable.id,
        archived: true,
        removedDirectory: true,
      });
      expect(await cb.findWorkspace(disposable.id)).toBeNull();
      await expect(
        readFile(join(disposable.workspaceDirectory, "README.md")),
      ).rejects.toMatchObject({ code: "ENOENT" });
      expect(git(repo, "rev-parse", "HEAD")).toBe(head);
      expect(git(repo, "show-ref", "--verify", "refs/heads/main")).toContain(head);
    } finally {
      await Promise.allSettled(openMcp.map((client) => client.close()));
      await api.dispose();
      await Promise.allSettled([
        ca.close(),
        cb.close(),
        denied.close(),
        sourceOwner.close(),
        destinationOwner.close(),
      ]);
      await Promise.allSettled([a.close(), b.close()]);
    }
  },
);
