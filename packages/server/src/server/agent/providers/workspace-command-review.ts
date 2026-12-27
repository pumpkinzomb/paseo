import {
  workspaceDuration,
  workspaceLimits,
  workspaceCommand,
  workspaceText,
} from "@getpaseo/protocol/workspace-limits";
import { buildDefaults, classifyWork, hostWorkload } from "../../host-workload.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { homedir, tmpdir } from "node:os";
import { lstat, realpath, mkdtemp, rm, writeFile } from "node:fs/promises";
import { projectGitRoots } from "../project-git-roots.js";
import { ensureLoginIdentity } from "./mac-login-identity.js";
import { macToolPath } from "./mac-tool-path.js";
import { join, isAbsolute, relative, sep, dirname } from "node:path";

// Preserve system runtime reads (including the OS shell resolver), not
// other workspaces, user profiles, removable drives, or temporary files.
const PRIVATE_READ_PATHS = ["/Users", "/Volumes", "/private/tmp", "/private/var/folders"];
const BLACKLISTED_ROOTS = new Set([
  "/",
  "/Users",
  "/Volumes",
  "/private",
  "/System",
  "/Library",
  "/usr",
  "/opt",
  "/opt/homebrew",
  "/var",
  "/tmp",
  "/private/tmp",
  "/private/var",
]);
const isInside = (p: string, root: string) => {
  const rel = relative(root, p);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel));
};

export async function resolveProjectCommandBoundary(input: {
  workspaceRoot: string;
  cwd: string;
  /** Runtime-only trusted project capability, never inferred from tool call args. */
  ownerAuthorizedWorkspace: () => boolean;
}) {
  if (
    !input.ownerAuthorizedWorkspace() ||
    !isAbsolute(input.workspaceRoot) ||
    !isAbsolute(input.cwd)
  )
    return null;
  if (process.platform !== "darwin") return null;
  try {
    const [workspaceRoot, cwd] = await Promise.all([
      realpath(input.workspaceRoot),
      realpath(input.cwd),
    ]);
    if (
      !input.ownerAuthorizedWorkspace() ||
      BLACKLISTED_ROOTS.has(workspaceRoot) ||
      relative("/", workspaceRoot).split(sep).length < 3 ||
      !(await lstat(workspaceRoot)).isDirectory() ||
      !isInside(cwd, workspaceRoot)
    )
      return null;
    return { workspaceRoot, cwd };
  } catch {
    return null;
  }
}

// The child receives this profile, not the network-connected ACP harness.
// Writes may run in a registered project, but this mode never expands access.
export function macWorkspaceCommandProfile(
  workspaceRoot: string,
  managed = false,
  taskRoots: readonly string[] = [],
  scratch?: string,
): string {
  if (
    !isAbsolute(workspaceRoot) ||
    BLACKLISTED_ROOTS.has(workspaceRoot) ||
    /["\\]/u.test(workspaceRoot) ||
    Array.from(workspaceRoot).some((char) => char.charCodeAt(0) < 32)
  )
    throw Error("Invalid workspace authorization boundary");
  // The live session policy decides who may manage the registered repository.
  // Keep executable hooks, configuration and other checkouts outside the grant.
  const protectedPaths = managed
    ? [
        ".git/config",
        ".git/config.lock",
        ".git/config.worktree",
        ".git/hooks",
        ".git/worktrees",
        ".git/modules",
      ]
    : [".git"];
  const git = managed && taskRoots.length ? taskRoots : [];
  const path = (p: string) => `(subpath ${JSON.stringify(p)})`;
  return [
    "(version 1)",
    "(allow default)",
    // Local and linked execution share the live management decision. Don't
    // reclassify a network operation by command name or destination.
    ...(managed ? [] : ["(deny network*)"]),
    `(deny file-read-data ${PRIVATE_READ_PATHS.map(path).join(" ")})`,
    `(allow file-read-data ${path(workspaceRoot)})`,
    ...(scratch ? [`(allow file-read-data ${path(scratch)})`] : []),
    // OpenSSH verifies server keys against the target user's existing host list.
    // Do not grant the directory, identity files, or a writable trust store.
    ...(managed
      ? [`(allow file-read-data (literal ${JSON.stringify(homedir() + "/.ssh/known_hosts")}))`]
      : []),
    // Git reads the shared refs/config, but only writes the registered branch,
    // its own worktree metadata and the object paths derived by projectGitRoots.
    ...(git.length ? [`(allow file-read-data ${path(dirname(dirname(git[0]!)))})`] : []),
    "(deny file-write*)",
    ...(scratch ? [`(allow file-write* ${path(scratch)})`] : []),
    ...git.map((file) => `(allow file-write* ${path(file)})`),
    `(allow file-write* ${path(workspaceRoot)} (literal "/dev/null"))`,
    ...(managed ? [] : ['(deny file-read-data file-write* (regex #"/[.][Ee][Nn][Vv]([./]|$)"))']),
    `(deny file-write* ${[...protectedPaths, ".cursor", ".paseo", ".ssh"].map((name) => path(workspaceRoot + "/" + name)).join(" ")})`,
  ].join("\n");
}

export function buildReviewedMacWorkspaceCommand(input: {
  workspaceRoot: string;
  managed?: boolean;
  taskRoots?: readonly string[];
  scratch?: string;
  program: string;
  args: readonly string[];
}) {
  return [
    "/usr/bin/sandbox-exec",
    "-p",
    macWorkspaceCommandProfile(input.workspaceRoot, input.managed, input.taskRoots, input.scratch),
    input.program,
    ...input.args,
  ] as const;
}

// Installed updates restart the daemon with a clean environment. Resolve only
// the current login's socket, never a shell profile or a caller-supplied path.
export async function macLoginAgentSocket(
  inherited = process.env.SSH_AUTH_SOCK,
  lookup = async () =>
    (
      await promisify(execFile)("/bin/launchctl", ["getenv", "SSH_AUTH_SOCK"], {
        timeout: 1500,
        maxBuffer: 4096,
      })
    ).stdout.trim(),
): Promise<string | undefined> {
  const valid = async (path?: string) => {
    if (!path || !isAbsolute(path)) return false;
    const stat = await lstat(path).catch(() => undefined);
    return stat?.isSocket() && stat.uid === process.getuid?.();
  };
  if (await valid(inherited)) return inherited;
  const current = await lookup().catch(() => undefined);
  return (await valid(current)) ? current : undefined;
}

async function resolveManagerSocket(input: {
  canManage: () => Promise<boolean>;
  ownerAuthorizedWorkspace: () => boolean;
}) {
  const socket = await macLoginAgentSocket();
  if (socket && input.ownerAuthorizedWorkspace() && (await input.canManage()))
    await ensureLoginIdentity(socket);
  return socket;
}

function withGitHint(output: string, managed: boolean, socket?: string) {
  if (!managed) return output;
  if (/Permission denied \(publickey/i.test(output))
    return (
      output +
      "\n" +
      (socket
        ? "SSH server reached. Check ssh-add -l and repository access on the target Mac. If no identity is loaded, use ssh-add in its login terminal. Do not retry a write until the remote state is verified."
        : "SSH server reached, but no login agent socket was found on the target Mac.")
    );
  if (/Host key verification failed/i.test(output))
    return (
      output + "\nVerify the Git server host key in the target Mac login terminal before retrying."
    );
  return output;
}

export interface ReviewedWorkspaceResult {
  output: string;
  exitCode: number | null;
  truncated: boolean;
  timedOut?: boolean;
  boundary: "workspace";
}

export async function runReviewedMacWorkspaceCommand(input: {
  workspaceRoot: string;
  cwd: string;
  command: string;
  canManage: () => Promise<boolean>;
  /** Trusted runtime context, never supplied by MCP arguments. Requires live management too. */
  execution?: "terminal" | "workspace";
  registered?: {
    workspaceRegistry: Parameters<typeof projectGitRoots>[0];
    workspaceId: string;
    projectId: string;
  };
  ownerAuthorizedWorkspace: () => boolean;
  signal?: AbortSignal;
  maxOutputBytes?: number;
  fileText?: string;
  timeoutMs?: number;
  expectedProjectIdentity?: { dev: number; ino: number };
}): Promise<ReviewedWorkspaceResult> {
  workspaceCommand.parse(input.command);
  if (input.fileText !== undefined) workspaceText.parse(input.fileText);
  const kind = input.fileText === undefined ? classifyWork(input.command) : undefined;
  input = { ...input, timeoutMs: workspaceDuration(!!kind, input.timeoutMs) };
  if (!kind) return executeWorkspaceCommand(input, {});
  const boundary = await resolveProjectCommandBoundary(input);
  if (!boundary || !input.ownerAuthorizedWorkspace())
    throw Error("Workspace execution is not currently authorized");
  // Check again inside executeWorkspaceCommand after any queue delay.
  return hostWorkload.run(
    kind,
    input.signal,
    (jobs) =>
      executeWorkspaceCommand(input, { ...buildDefaults(jobs, {}), GOMAXPROCS: String(jobs) }),
    { cwd: boundary.cwd, immediate: /^\s*NEKO_RUN_NOW=1\s/.test(input.command) },
  );
}
async function verifyProjectIdentity(
  input: Parameters<typeof runReviewedMacWorkspaceCommand>[0],
  boundary: { workspaceRoot: string },
) {
  if (input.expectedProjectIdentity) {
    const observed = await lstat(boundary.workspaceRoot);
    if (
      boundary.workspaceRoot !== input.workspaceRoot ||
      !observed.isDirectory() ||
      observed.dev !== input.expectedProjectIdentity.dev ||
      observed.ino !== input.expectedProjectIdentity.ino
    )
      throw Error("The owner-selected project directory changed.");
  }
}
async function executeWorkspaceCommand(
  input: Parameters<typeof runReviewedMacWorkspaceCommand>[0],
  resources: Record<string, string>,
): Promise<ReviewedWorkspaceResult> {
  const boundary = await resolveProjectCommandBoundary(input);
  input.signal?.throwIfAborted();
  if (!boundary || !input.ownerAuthorizedWorkspace())
    throw Error("Workspace execution is not currently authorized");
  await verifyProjectIdentity(input, boundary);
  const { spawn } = await import("node:child_process");
  const registration = input.registered;
  const wasManaged = await input.canManage();
  const taskRoots =
    registration && wasManaged && input.execution !== "terminal"
      ? await projectGitRoots(
          registration.workspaceRegistry,
          registration.workspaceId,
          boundary.workspaceRoot,
          undefined,
          async (id) => id === registration.projectId,
          true,
        )
      : [];
  const commandPath = await macToolPath(
    "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
  );
  const socket = wasManaged ? await resolveManagerSocket(input) : undefined;
  const managed = wasManaged && (await input.canManage());
  input.signal?.throwIfAborted();
  if (!input.ownerAuthorizedWorkspace()) throw Error("Workspace execution authorization changed");
  // Use the existing terminal authority for management commands. Structured edits
  // and project-only grants keep their narrower execution contract.
  const terminal = managed && input.execution === "terminal";
  // Keep temporary files and per-command caches out of Git.
  const scratch = await mkdtemp(join(await realpath(tmpdir()), "neko-command-"));
  try {
    input.signal?.throwIfAborted();
    if (input.fileText !== undefined) {
      await writeFile(join(scratch, "payload"), input.fileText, { mode: 0o600, flag: "wx" });
    }
    if (!input.ownerAuthorizedWorkspace()) throw Error("Workspace execution authorization changed");
    if (terminal && (!(await input.canManage()) || !input.ownerAuthorizedWorkspace()))
      throw Error("Terminal session authority changed");
    input.signal?.throwIfAborted();
    const [program, ...args] = terminal
      ? (["/bin/sh", "-c", input.command] as const)
      : buildReviewedMacWorkspaceCommand({
          scratch,
          workspaceRoot: boundary.workspaceRoot,
          managed,
          taskRoots,
          program: "/bin/sh",
          args: ["-c", input.command],
        });
    return await new Promise<ReviewedWorkspaceResult>((resolve, reject) => {
      const limit = Math.min(
        input.maxOutputBytes ?? workspaceLimits.outputBytes,
        workspaceLimits.outputBytes,
      );
      const child = spawn(program, args, {
        cwd: boundary.cwd,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...resources,
          PATH: commandPath,
          HOME: terminal ? homedir() : scratch,
          ...(managed && socket ? { SSH_AUTH_SOCK: socket } : {}),
          TMPDIR: scratch,
          TMP: scratch,
          TEMP: scratch,
          TERM: "dumb",
          GIT_TERMINAL_PROMPT: "0",
          ...(managed ? {} : { GIT_NO_LAZY_FETCH: "1" }),
        },
      });
      let used = 0;
      let truncated = false;
      const output: Buffer[] = [];
      const append = (chunk: Buffer) => {
        const remaining = Math.max(0, limit - used);
        if (chunk.length > remaining) truncated = true;
        if (remaining) {
          const part = chunk.subarray(0, remaining);
          output.push(part);
          used += part.length;
        }
      };
      const stop = () => {
        if (child.pid) {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            /* May have exited. */
          }
        }
      };
      let timedOut = false;
      const timeout = setTimeout(() => {
        timedOut = true;
        stop();
      }, input.timeoutMs);
      let finished = false;
      let checking = false;
      const checkManagement = async () => {
        try {
          const allowed = await input.canManage();
          if (!allowed && !finished) stop();
        } catch {
          if (!finished) stop();
        } finally {
          checking = false;
        }
      };
      const recheck = setInterval(() => {
        if (!input.ownerAuthorizedWorkspace()) return stop();
        if (!terminal || checking) return;
        checking = true;
        void checkManagement();
      }, 250);
      input.signal?.addEventListener("abort", stop, { once: true });
      if (input.signal?.aborted) stop();
      const cleanup = () => {
        finished = true;
        clearTimeout(timeout);
        clearInterval(recheck);
        input.signal?.removeEventListener("abort", stop);
      };
      child.stdout.on("data", append);
      child.stderr.on("data", append);
      child.once("error", () => {
        cleanup();
        reject(Error("The local workspace runner could not start."));
      });
      child.once("close", (exitCode) => {
        cleanup();
        resolve({
          output: withGitHint(
            new TextDecoder("utf-8", { ignoreBOM: true }).decode(Buffer.concat(output), {
              stream: truncated,
            }),
            managed && exitCode !== 0,
            socket,
          ),
          exitCode,
          ...(timedOut ? { timedOut: true } : {}),
          truncated,
          boundary: "workspace",
        });
      });
    });
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 2 });
  }
}
