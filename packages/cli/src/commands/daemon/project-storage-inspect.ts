import { isDeepStrictEqual } from "node:util";
import path from "node:path";
import { Command } from "commander";
import {
  readDaemonInstance,
  isSameDaemonInstance,
} from "@getpaseo/server/daemon-control";
import { connectToDaemon } from "../../utils/client.js";
import {
  addJsonOption,
  addLocalDaemonOptions,
} from "../../utils/command-options.js";
import { withOutput, type CommandOptions } from "../../output/index.js";

type ReadClient = Awaited<ReturnType<typeof connectToDaemon>>;

export async function readExactProjectStorage(
  client: ReadClient,
  projectId: string
) {
  if (!/^prj_[A-Za-z0-9_-]{1,128}$/.test(projectId))
    throw Error("Exact project ID required");
  const read = async () => {
    const payload = await client.listProjects();
    const projects = (payload.projects ?? []).filter(
      (project) => project.projectId === projectId
    );
    if (
      projects.length !== 1 ||
      projects[0].projectKind !== "git" ||
      !path.isAbsolute(projects[0].projectRootPath)
    )
      throw Error("An exact active native Git project is required");
    const { snapshot, error } = await client.manageProjectStorage(projectId, {
      kind: "list",
    });
    if (error || !snapshot)
      throw Error("Authenticated project storage inspection unavailable");
    return {
      projectId,
      repository: projects[0].projectRootPath,
      settingsRevision: snapshot.revision,
      preferredLocationId: snapshot.preferredLocationId,
      locations: snapshot.locations.map(({ id, placement }) => ({
        id,
        placement,
      })),
    };
  };
  const before = await read();
  if (!isDeepStrictEqual(before, await read()))
    throw Error("Native project storage changed");
  return before;
}

export function daemonProjectStorageInspectCommand() {
  return addJsonOption(
    addLocalDaemonOptions(
      new Command("project-storage-inspect")
        .description("Read an exact local Git project's saved storage settings")
        .requiredOption("--project-id <id>", "Exact native project ID")
    )
  ).action(withOutput(runProjectStorageInspection));
}

async function runProjectStorageInspection(
  options: CommandOptions,
  command: Command
) {
  const { projectId } = command.opts<{ projectId: string }>();
  const target = options.daemonTarget;
  if (target.kind !== "instance")
    throw Error("An exact local daemon is required");
  const instance = await readDaemonInstance(target.home);
  if (!instance) throw Error("Local daemon is not running");
  const client = await connectToDaemon({
    target,
    instance,
    requireLocalCredential: true,
  });
  try {
    const info = client.getLastServerInfoMessage();
    if (!info?.serverId || info.serverId !== instance.serverId || !info.version)
      throw Error("Authenticated daemon does not match the local daemon");
    const project = await readExactProjectStorage(client, projectId);
    const after = await readDaemonInstance(target.home);
    if (!after || !isSameDaemonInstance(instance, after) || !client.isConnected)
      throw Error("Local daemon changed during storage inspection");
    const data = {
      daemon: {
        pid: instance.pid,
        startedAt: instance.startedAt,
        listen: instance.listen,
        version: info.version,
        serverId: info.serverId,
      },
      project,
    };
    return {
      type: "single" as const,
      data,
      schema: {
        idField: () => project.projectId,
        columns: [],
        renderHuman: () => JSON.stringify(data),
      },
    };
  } finally {
    await client.close();
  }
}
