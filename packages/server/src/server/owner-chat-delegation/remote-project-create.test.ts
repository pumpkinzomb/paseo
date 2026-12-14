import { mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { createProjectDirectory } from "../project-directory-service.js";
import {
  createExactRemoteProjectLead,
  parseRemoteProjectCreate,
  resolveRemoteProjectHost,
} from "./remote-project-create.js";

test("explicit owner request creates folder, project, workspace and independent Lead without Git", async () => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), "paseo-project-path-")));
  const intent = parseRemoteProjectCreate(
    `/remote-project mini "${parent}" "New project" codex/gpt-5.4`,
  );
  expect(
    parseRemoteProjectCreate(
      `"mini" 호스트에서 "${parent}" 아래 "New project" 새 프로젝트와 독립 리드를 만들어줘 (codex/gpt-5.4)`,
    ),
  ).toEqual(intent);
  const directoryPath = join(parent, "New project");
  let authorized = true;
  const owner = {
    assertCurrent() {
      if (!authorized) throw Error("revoked");
    },
    requestIdentity: "one",
  };
  const createDir = vi.fn(async ({ parentPath, name }) => {
    const result = await createProjectDirectory(
      { parentPath, name },
      {
        registerProject: async () => ({ projectId: "project" }) as never,
      },
    );
    return {
      directoryPath: result.directoryPath,
      project: { projectId: "project", projectRootPath: result.directoryPath },
    };
  });
  const createWorkspace = vi.fn(async () => ({
    workspace: { id: "workspace", projectId: "project", workspaceDirectory: directoryPath },
  }));
  const createAgent = vi.fn(async () => ({ id: "lead", workspaceId: "workspace" }));
  const client = {
    createProjectDirectory: createDir,
    createWorkspace,
    createAgent,
  } as unknown as Parameters<typeof createExactRemoteProjectLead>[0];
  try {
    authorized = false;
    await expect(createExactRemoteProjectLead(client, intent, owner)).rejects.toThrow("revoked");
    expect(await readdir(parent)).toEqual([]);
    authorized = true;
    await expect(createExactRemoteProjectLead(client, intent, owner)).resolves.toMatchObject({
      agentId: "lead",
      workspaceId: "workspace",
      projectId: "project",
      directoryPath,
    });
    expect(await readdir(directoryPath)).toEqual([]);
    expect(createWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({
        background: false,
        source: { kind: "directory", path: directoryPath, projectId: "project" },
      }),
    );
    expect(createAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        independentProjectLead: true,
        workspaceId: "workspace",
        config: expect.objectContaining({ cwd: directoryPath }),
      }),
    );
    await expect(createExactRemoteProjectLead(client, intent, owner)).rejects.toThrow(
      "already exists",
    );
    expect(createWorkspace).toHaveBeenCalledTimes(1);
    expect(createAgent).toHaveBeenCalledTimes(1);
  } finally {
    await rm(parent, { recursive: true });
  }
});

test("rejects traversal, relative parents and pasted commands with trailing instructions", () => {
  for (const command of [
    '/remote-project mini "/root" "../different" codex/gpt-5.4',
    '/remote-project mini "relative" "new" codex/gpt-5.4',
    '/remote-project mini "/root/../another" "new" codex/gpt-5.4',
    '/remote-project mini "/root" "new" codex/gpt-5.4 extra',
  ])
    expect(() => parseRemoteProjectCreate(command)).toThrow();
});

test("after a confirmed creation, revocation stops subsequent writes and reports the registration", async () => {
  const intent = parseRemoteProjectCreate('/remote-project mini "/projects" "new" codex/gpt-5.4');
  let authorized = true;
  const client = {
    createProjectDirectory: async () => {
      authorized = false;
      return {
        directoryPath: "/projects/new",
        project: { projectId: "project", projectRootPath: "/projects/new" },
      };
    },
    createWorkspace: vi.fn(),
    createAgent: vi.fn(),
  };
  await expect(
    createExactRemoteProjectLead(
      client as unknown as Parameters<typeof createExactRemoteProjectLead>[0],
      intent,
      {
        assertCurrent() {
          if (!authorized) throw Error("revoked");
        },
        requestIdentity: "two",
      },
    ),
  ).rejects.toThrow(/\/projects\/new.*project.*revoked/);
  expect(client.createWorkspace).not.toHaveBeenCalled();
  expect(client.createAgent).not.toHaveBeenCalled();
});

test("accepts an exact connected host label but never guesses between two Minis", () => {
  const intent = parseRemoteProjectCreate(
    '"맥 미니" 호스트에서 "/Volumes/Work" 아래 "새 폴더" 새 프로젝트와 독립 리드를 만들어줘 (codex/gpt-5.4)',
  );
  const mini = { label: "맥 미니", serverId: "mini-id" };
  expect(resolveRemoteProjectHost(intent.serverId, [mini], "book")).toBe("mini-id");
  expect(resolveRemoteProjectHost("mini-id", [mini], "book")).toBe("mini-id");
  expect(() =>
    resolveRemoteProjectHost(intent.serverId, [mini, { ...mini, serverId: "mini-2" }], "book"),
  ).toThrow("여러 개");
  expect(() => resolveRemoteProjectHost("book", [], "book")).toThrow("연결 호스트");
});
