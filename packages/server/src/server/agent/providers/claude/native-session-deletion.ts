import { realpath, lstat, readdir } from "node:fs/promises";
import path from "node:path";
import { deleteSession } from "@anthropic-ai/claude-agent-sdk";
import type { AgentPersistenceHandle } from "../../agent-sdk-types.js";
import { claudeConfigDir, claudeTranscriptPath } from "./project-dir.js";

/** Fail closed when the SDK's process-wide config differs from this provider profile.
 * Never change process.env to delete a session belonging to a different profile.
 */
async function resolveExactClaudeDeletion(handle: AgentPersistenceHandle, configDir: string) {
  if (
    handle.provider !== "claude" ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(handle.sessionId) ||
    (handle.nativeHandle != null && handle.nativeHandle !== handle.sessionId)
  )
    throw new Error("Native deletion requires an exact Claude session ID");
  const cwd = handle.metadata?.cwd;
  if (typeof cwd !== "string" || !path.isAbsolute(cwd))
    throw new Error("Native deletion requires the recorded project directory");
  const root = await realpath(configDir);
  if (root !== (await realpath(claudeConfigDir(process.env))))
    throw new Error("Claude SDK config differs from the recorded provider profile");
  const projects = path.join(root, "projects");
  if ((await realpath(projects)) !== projects)
    throw new Error("Claude projects directory must not be an alias");
  const transcript = await claudeTranscriptPath({
    cwd,
    sessionId: handle.sessionId,
    configDir: root,
  });
  const info = await lstat(transcript);
  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    info.nlink !== 1 ||
    (await realpath(transcript)) !== transcript ||
    !transcript.startsWith(projects + path.sep)
  )
    throw new Error("Untrusted Claude transcript path");
  return { cwd, transcript };
}

async function listClaudeChildren(transcript: string): Promise<string[]> {
  const session = transcript.slice(0, -".jsonl".length);
  const directory = path.join(session, "subagents");
  try {
    const owner = await lstat(session);
    if (!owner.isDirectory() || (await realpath(session)) !== session)
      throw new Error("Untrusted Claude subagent session directory");
    const info = await lstat(directory);
    if (!info.isDirectory() || (await realpath(directory)) !== directory)
      throw new Error("Untrusted Claude subagent tree");
    const entries = await readdir(directory, { withFileTypes: true });
    if (entries.length > 512)
      throw new Error("Claude native task tree exceeds the inventory limit");
    const ids: string[] = [];
    for (const entry of entries) {
      const match = /^(agent-[a-f0-9-]+)\.jsonl$/i.exec(entry.name);
      if (!entry.isFile() || (!match && !/^agent-[a-f0-9-]+\.meta\.json$/i.test(entry.name)))
        throw new Error("Claude native task tree contains an unrecognized entry");
      if (match) ids.push(match[1]!, match[1]!.slice("agent-".length));
    }
    return ids.sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export async function inspectClaudeNativeTaskDeletion(
  handle: AgentPersistenceHandle,
  configDir: string,
  cwd: string,
): Promise<string[]> {
  const exact = await resolveExactClaudeDeletion(handle, configDir);
  if (exact.cwd !== cwd) throw new Error("Claude native task directory changed");
  return listClaudeChildren(exact.transcript);
}

export async function deleteClaudeNativeSession(
  handle: AgentPersistenceHandle,
  configDir: string,
  remove: typeof deleteSession = deleteSession,
  task?: { cwd: string; validateDescendants(ids: string[]): Promise<void> },
): Promise<void> {
  const { cwd, transcript } = await resolveExactClaudeDeletion(handle, configDir);
  if (task) {
    if (cwd !== task.cwd) throw new Error("Claude native task directory changed");
    await task.validateDescendants(await listClaudeChildren(transcript));
  }
  // The SDK removes both the transcript and its exact subagent-transcript directory.
  await remove(handle.sessionId, { dir: cwd });
}
