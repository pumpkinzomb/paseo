import { Command } from "commander";
import { isSameDaemonInstance, readDaemonInstance } from "@getpaseo/server/daemon-control";
import { addJsonOption, addLocalDaemonOptions } from "../../utils/command-options.js";
import { connectToDaemon } from "../../utils/client.js";
import { withOutput, type CommandOptions } from "../../output/index.js";

/** Read only; storage selection and authorization remain with the installed daemon. */
export function projectStorageInspectCommand(): Command {
  return addJsonOption(
    addLocalDaemonOptions(
      new Command("project-storage-inspect")
        .description("Inspect the local daemon and registered release storage for one project")
        .requiredOption("--project-id <id>", "Registered project ID"),
    ),
  ).action(withOutput(inspectStorage));
}

async function inspectStorage(options: CommandOptions & { projectId?: string }, _command: Command) {
  if (!options.projectId) throw Error("An exact project ID is required");
  const target = options.daemonTarget;
  if (target.kind !== "instance") throw Error("A local daemon home is required");
  const initial = await readDaemonInstance(target.home);
  if (!initial?.listen || !initial.serverId) throw Error("No registered local daemon");
  const client = await connectToDaemon({ target });
  try {
    const status = await client.getDaemonStatus({ includeProviders: false });
    const info = client.getLastServerInfoMessage();
    if (initial.serverId !== info?.serverId || info.version !== status.version)
      throw Error("Connected daemon does not match the registered instance");
    const { projects } = await client.listProjects();
    const project = projects.find((p) => p.projectId === options.projectId);
    if (project?.projectKind !== "git") throw Error("Active Git project not found");
    const { snapshot, error } = await client.manageProjectStorage(project.projectId, {
      kind: "list",
    });
    if (!snapshot || error) throw Error(error ?? "Project storage inspection failed");
    const current = await readDaemonInstance(target.home);
    if (
      !current ||
      !isSameDaemonInstance(initial, current) ||
      current.listen !== initial.listen ||
      current.serverId !== info.serverId ||
      !client.isConnected
    )
      throw Error("Daemon changed during project inspection");
    const data = {
      daemon: {
        pid: initial.pid,
        startedAt: initial.startedAt,
        listen: initial.listen,
        version: status.version,
        serverId: info.serverId,
      },
      project: {
        projectId: project.projectId,
        repository: project.projectRootPath,
        settingsRevision: snapshot.revision,
        preferredLocationId: snapshot.preferredLocationId,
        locations: snapshot.locations.map(({ id, placement }) => ({ id, placement })),
      },
    };
    return {
      type: "single" as const,
      data,
      schema: {
        idField: () => project.projectId,
        columns: [],
        renderHuman: () => JSON.stringify(data, null, 2),
      },
    };
  } finally {
    await client.close();
  }
}
