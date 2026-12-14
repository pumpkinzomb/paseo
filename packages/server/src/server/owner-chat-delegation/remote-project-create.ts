import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { posix, win32 } from "node:path";
import { createHash } from "node:crypto";
import { resolveRequiredProviderModel } from "../agent/mcp-shared.js";
import { validateDirectoryName } from "../project-directory-service.js";

const command = /^\/remote-project(?:\s|$)/u;
const natural =
  /^"([\w.-]{1,128})" 호스트에서 "([^"\r\n]{1,1024})" 아래 "([^"\r\n]{1,60})" 새 프로젝트와 독립 리드를 만들어\s*줘[. ]*\s*\(([^()\s]{3,200})\)$/u;
export const isRemoteProjectCreateCommand = (text: string) =>
  command.test(text.trimStart()) || natural.test(text.trim());

export function parseRemoteProjectCreate(text: string) {
  const match =
    /^\/remote-project ([\w.-]{1,128}) "([^"\r\n]{1,1024})" "([^"\r\n]{1,60})" (\S{3,200})$/u.exec(
      text.trim(),
    ) ?? natural.exec(text.trim());
  if (!match)
    throw Error(
      '사용법: /remote-project HOST_ID "절대 부모폴더 경로" "새 폴더 이름" provider/model',
    );
  const [, serverId, parentPath, name, modelValue] = match;
  if (
    (!posix.isAbsolute(parentPath!) && !/^[a-z]:[\\/]/iu.test(parentPath!)) ||
    parentPath!.split(/[\\/]/u).some((part) => part === "." || part === "..") ||
    parentPath!.includes("\0")
  )
    throw Error("대상 호스트의 절대 부모 경로를 지정해 줘.");
  validateDirectoryName(name!);
  return {
    serverId: serverId!,
    parentPath: parentPath!,
    name: name!,
    ...resolveRequiredProviderModel(modelValue!),
  };
}

type Client = Pick<DaemonClient, "createProjectDirectory" | "createWorkspace" | "createAgent">;

export async function createExactRemoteProjectLead(
  client: Client,
  input: ReturnType<typeof parseRemoteProjectCreate>,
  owner: { assertCurrent(): void; requestIdentity: string },
) {
  const { parentPath, name, provider, model } = input;
  const pathFlavor = posix.isAbsolute(parentPath) ? posix : win32;
  const expected = pathFlavor.resolve(parentPath, name);
  owner.assertCurrent();
  const created = await client.createProjectDirectory({ parentPath, name });
  if (created.error || !created.directoryPath || !created.project)
    throw Error(created.error ?? "새 프로젝트 폴더를 만들지 못했어.");
  const { projectId, projectRootPath } = created.project;
  if (created.directoryPath !== expected || projectRootPath !== expected)
    throw Error("새 폴더와 등록된 프로젝트의 경로가 달라서 중단했어.");
  let workspaceId: string | undefined;
  try {
    owner.assertCurrent();
    const planned = await client.createWorkspace({
      source: { kind: "directory", path: expected, projectId },
      background: false,
      title: name,
    });
    const workspace = planned.workspace;
    if (
      planned.error ||
      !workspace ||
      workspace.projectId !== projectId ||
      workspace.workspaceDirectory !== expected ||
      workspace.background ||
      workspace.internal ||
      workspace.archivingAt
    )
      throw Error(planned.error ?? "등록한 프로젝트의 새 작업공간을 확인하지 못했어.");
    workspaceId = workspace.id;
    owner.assertCurrent();
    const snapshot = await client.createAgent({
      independentProjectLead: true,
      workspaceId,
      idempotencyKey:
        "owner-project:" + createHash("sha256").update(owner.requestIdentity).digest("hex"),
      config: { provider, model, cwd: expected, title: name },
      labels: { "paseo.role": "assistant" },
    });
    assertLeadWorkspace(snapshot.workspaceId, workspaceId);
    return {
      agentId: snapshot.id,
      workspaceId,
      projectId,
      directoryPath: expected,
      title: snapshot.title ?? name,
    };
  } catch (error) {
    throw Error(
      `새 폴더 ${expected}와 프로젝트 ${projectId}는 생성했어${workspaceId ? `; 작업공간: ${workspaceId}` : ""}. 다시 폴더를 만들지 말고 등록 결과를 확인해 줘. ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

function assertLeadWorkspace(actual: string | undefined | null, expected: string): void {
  if (actual !== expected) throw Error("생성된 리드의 작업공간을 확인하지 못했어.");
}
