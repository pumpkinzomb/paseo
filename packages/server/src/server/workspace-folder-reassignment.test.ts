import { mkdtemp, mkdir, realpath, rm, symlink, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createTestLogger } from "../test-utils/test-logger.js";
import { AgentStorage, type StoredAgentRecord } from "./agent/agent-storage.js";
import { reassignWorkspaceFolder } from "./workspace-folder-reassignment.js";
import {
  createPersistedProjectRecord,
  createPersistedWorkspaceRecord,
  FileBackedProjectRegistry,
  FileBackedWorkspaceRegistry,
} from "./workspace-registry.js";

const tmpPaths: string[] = [];
afterEach(async () => {
  await Promise.all(tmpPaths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "neko-folder-recovery-")));
  tmpPaths.push(root);
  const logger = createTestLogger();
  const projectsPath = join(root, "projects.json");
  const workspacesPath = join(root, "workspaces.json");
  const agentDirectory = join(root, "agents");
  const projects = new FileBackedProjectRegistry(projectsPath, logger);
  const workspaces = new FileBackedWorkspaceRegistry(workspacesPath, logger);
  const agents = new AgentStorage(agentDirectory, logger);
  const timestamp = "2026-01-01T00:00:00.000Z";
  const oldPath = join(root, "missing-project");
  const nextPath = join(root, "existing-project");
  const project = createPersistedProjectRecord({
    projectId: "project-id",
    rootPath: oldPath,
    kind: "non_git",
    displayName: "Project",
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  const workspace = createPersistedWorkspaceRecord({
    workspaceId: "workspace-id",
    projectId: project.projectId,
    cwd: oldPath,
    kind: "directory",
    displayName: "Workspace",
    title: "My title",
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  const record: StoredAgentRecord = {
    id: "session-id",
    provider: "codex",
    workspaceId: workspace.workspaceId,
    cwd: oldPath,
    createdAt: timestamp,
    updatedAt: timestamp,
    lastStatus: "closed",
    title: "Original conversation",
    labels: {},
    metadata: { preserved: "value" },
  };
  await mkdir(nextPath);
  await writeFile(join(nextPath, "untouched"), "keep");
  await projects.upsert(project);
  await workspaces.upsert(workspace);
  await agents.upsert(record);
  const input = {
    projects,
    workspaces,
    agents,
    workspaceId: workspace.workspaceId,
    expectedCwd: oldPath,
    directory: nextPath,
    serverId: "same-host",
    hasLiveAgent: () => false,
    hasTerminal: async () => false,
  };
  return {
    root,
    oldPath,
    nextPath,
    input,
    project,
    workspace,
    record,
    readProject: () => new FileBackedProjectRegistry(projectsPath, logger).get(project.projectId),
    readWorkspace: () =>
      new FileBackedWorkspaceRegistry(workspacesPath, logger).get(workspace.workspaceId),
    readAgent: () => new AgentStorage(agentDirectory, logger).get(record.id),
  };
}

describe("workspace folder reassignment", () => {
  test("updates the dedicated directory project, workspace and closed app record without touching files or IDs", async () => {
    const f = await fixture();
    await expect(reassignWorkspaceFolder(f.input)).resolves.toBe(f.nextPath);
    expect(await f.readProject()).toMatchObject({
      projectId: f.project.projectId,
      rootPath: f.nextPath,
      displayName: f.project.displayName,
    });
    expect(await f.readWorkspace()).toMatchObject({
      workspaceId: f.workspace.workspaceId,
      projectId: f.project.projectId,
      cwd: f.nextPath,
      title: f.workspace.title,
    });
    expect(await f.readAgent()).toMatchObject({ ...f.record, cwd: f.nextPath });
    expect(await readFile(join(f.nextPath, "untouched"), "utf8")).toBe("keep");
    await expect(realpath(f.oldPath)).rejects.toMatchObject({ code: "ENOENT" });
  });
  test("does not change a provider-backed session with a native resume handle", async () => {
    const f = await fixture();
    const persistence = { provider: "codex", sessionId: "provider-session" };
    await f.input.agents.upsert({ ...f.record, persistence });
    await expect(reassignWorkspaceFolder(f.input)).rejects.toThrow("provider sessions");
    expect(await f.readAgent()).toMatchObject({ cwd: f.oldPath, persistence });
    expect(await f.readWorkspace()).toMatchObject({ cwd: f.oldPath });
  });
  test("does not reassign Git worktrees or an existing original folder", async () => {
    const f = await fixture();
    await f.input.workspaces.update(f.workspace.workspaceId, (current) => ({
      ...current,
      kind: "worktree",
    }));
    await expect(reassignWorkspaceFolder(f.input)).rejects.toThrow("Git");
    await f.input.workspaces.upsert(f.workspace);
    await mkdir(f.oldPath);
    await expect(reassignWorkspaceFolder(f.input)).rejects.toThrow("still exists");
    expect(await f.readProject()).toMatchObject({ rootPath: f.oldPath });
  });
  test("refuses an active session, a relative target, and an alias already in use", async () => {
    const f = await fixture();
    await expect(reassignWorkspaceFolder({ ...f.input, hasLiveAgent: () => true })).rejects.toThrow(
      "Close",
    );
    await expect(reassignWorkspaceFolder({ ...f.input, directory: "./other" })).rejects.toThrow(
      "absolute",
    );
    const alias = join(f.root, "alias");
    await symlink(f.nextPath, alias, "dir");
    await f.input.projects.upsert({ ...f.project, rootPath: alias, projectId: "other-project" });
    await expect(reassignWorkspaceFolder(f.input)).rejects.toThrow("already registered");
    expect(await f.readWorkspace()).toMatchObject({ cwd: f.oldPath });
  });
  test("rolls back project and agent records if the workspace write fails", async () => {
    const f = await fixture();
    vi.spyOn(f.input.workspaces, "update").mockRejectedValueOnce(new Error("disk write failed"));
    await expect(reassignWorkspaceFolder(f.input)).rejects.toThrow("disk write failed");
    expect(await f.readProject()).toMatchObject({
      rootPath: f.oldPath,
      projectKey: f.project.projectKey,
    });
    expect(await f.readWorkspace()).toMatchObject({ cwd: f.oldPath });
    expect(await f.readAgent()).toMatchObject({ cwd: f.oldPath });
  });
});
