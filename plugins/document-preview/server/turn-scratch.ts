import { lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { inspectTaskArtifacts, prepareTaskArtifactDirectory } from "@getpaseo/plugin/server";

interface Agent {
  id: string;
  workspaceId: string | null;
  cwd: string;
}
interface Scratch {
  directory: string;
  dev: number;
  ino: number;
}
interface Turn {
  id: string;
  agent: Agent;
  folder?: Promise<Scratch>;
}

// Lifetime is opt-in. Never scan, adopt or expire arbitrary files in a conversation.
export class TurnScratch {
  private turns = new Map<string, Turn>();
  begin(agent: Agent, id: string | null) {
    if (!id || !agent.workspaceId) {
      this.turns.delete(agent.id);
      return;
    }
    if (this.turns.get(agent.id)?.id !== id)
      this.turns.set(agent.id, {
        id,
        agent: { id: agent.id, cwd: agent.cwd, workspaceId: agent.workspaceId },
      });
  }
  forget(agent: Agent) {
    this.turns.delete(agent.id);
  }
  async prepare(agent: Agent) {
    const turn = this.turns.get(agent.id);
    const workspaceId = agent.workspaceId;
    if (
      !turn ||
      !workspaceId ||
      workspaceId !== turn.agent.workspaceId ||
      turn.agent.cwd !== agent.cwd
    )
      throw Error(
        "No identified active turn. Use session storage and clean temporary files explicitly.",
      );
    turn.folder ??= (async () => {
      const parent = await prepareTaskArtifactDirectory({ cwd: agent.cwd, workspaceId });
      const directory = await mkdtemp(join(parent, "turn-"));
      const { dev, ino } = await lstat(directory);
      return { directory, dev, ino };
    })();
    const folder = await turn.folder;
    if (this.turns.get(agent.id) !== turn) throw Error("Turn ended before scratch preparation");
    return folder.directory;
  }
  async end(agent: Agent, id: string | null, completed: boolean) {
    const turn = this.turns.get(agent.id);
    if (!turn || turn.id !== id) return;
    this.turns.delete(agent.id);
    if (
      !completed ||
      !turn.folder ||
      !agent.workspaceId ||
      agent.workspaceId !== turn.agent.workspaceId ||
      agent.cwd !== turn.agent.cwd
    )
      return;
    const scratch = await turn.folder;
    const parent = await inspectTaskArtifacts({ cwd: agent.cwd, workspaceId: agent.workspaceId });
    if (!parent || !scratch.directory.startsWith(join(parent, "turn-"))) return;
    const current = await lstat(scratch.directory);
    if (
      current.isDirectory() &&
      current.dev === scratch.dev &&
      current.ino === scratch.ino &&
      (await realpath(scratch.directory)) === scratch.directory
    )
      await rm(scratch.directory, { recursive: true });
  }
}
