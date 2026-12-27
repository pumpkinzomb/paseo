import { workspaceLimits, workspaceRequestBytes } from "@getpaseo/protocol/workspace-limits";
import { workspaceEntryAllowed, containsBinaryControls } from "./workspace-entry-policy.js";
import { spawn } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import type { z } from "zod";
import type {
  LinkedWorkspaceEditRequestSchema,
  DelegatedWorkspaceEditQuerySchema,
  DelegatedWorkspaceEditResultSchema,
} from "@getpaseo/protocol/messages";
import { captureDelegatedWorkspaceReadPin } from "./delegated-workspace-files.js";

type Query = z.output<typeof DelegatedWorkspaceEditQuerySchema>;
type Result = z.output<typeof DelegatedWorkspaceEditResultSchema>;
type PinnedWorkspace = Parameters<typeof captureDelegatedWorkspaceReadPin>;
type NativeInput = Pick<Query, "before" | "after" | "expectedSha256"> & {
  action?: ProjectFileAction["action"];
  destination?: string[];
  root: string;
  rootDev: string;
  rootIno: string;
  parts: string[];
};
type NativeEditor = (
  input: NativeInput,
  beforeCommit: () => Promise<void>,
  signal: AbortSignal,
) => Promise<string>;

const sha = /^[a-f0-9]{64}$/u;
const editInFlight = new Set<string>();

/** Resolve against the outer native bundle, never the nested Electron Helper's Contents. */
export function editorPathForBundledExecutable(execPath: string): string | null {
  if (!path.isAbsolute(execPath) || path.normalize(execPath) !== execPath) return null;
  const daemonHelper =
    /^(.+\.app\/Contents)\/Frameworks\/[^/]+\.app\/Contents\/MacOS\/[^/]+$/u.exec(execPath);
  const main = /^(.+\.app\/Contents)\/MacOS\/[^/]+$/u.exec(execPath);
  const contents = daemonHelper?.[1] ?? main?.[1];
  if (!contents) return null;
  return path.join(contents, "Helpers", "paseo-delegated-workspace-edit");
}

async function packagedEditorPath() {
  const candidate =
    process.platform === "darwin" ? editorPathForBundledExecutable(process.execPath) : null;
  if (!candidate)
    throw Error("Safe file editing is available only in an updated macOS desktop build.");
  const entry = await lstat(candidate).catch(() => null);
  if (!entry?.isFile() || entry.mode & 0o022 || (await realpath(candidate)) !== candidate)
    throw Error("The bundled safe file editor is unavailable. Update this destination host.");
  return candidate;
}

/** An immutable bundled helper, fixed args, no shell. Commit requires a second
 * owner-grant check after staging; cancellation cannot be used to guess at the
 * disposition of an already-admitted edit. */
export function nativeWorkspaceFileEditor(executable?: string): NativeEditor {
  return async (request, beforeCommit, signal) => {
    const binary = executable ?? (await packagedEditorPath());
    signal.throwIfAborted();
    return new Promise<string>((resolve, reject) => {
      const child = spawn(binary, [], {
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          PATH: "/usr/bin:/bin",
          LANG: "C",
          NEKO_FILE_BYTES: String(workspaceLimits.fileBytes),
          NEKO_SNIPPET_BYTES: String(workspaceLimits.snippetBytes),
          NEKO_PATH_DEPTH: String(workspaceLimits.pathDepth),
          NEKO_REQUEST_BYTES: String(workspaceRequestBytes),
        },
      });
      let output = "";
      let error = "";
      let phase: "staging" | "ready" | "commit" = "staging";
      let failure: unknown;
      const stop = (why: unknown) => {
        if (phase === "commit") return;
        failure ??= why;
        child.stdin.end();
      };
      const abort = () => stop(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      child.stdin.on("error", () => {});
      child.on("error", (cause) => {
        failure ??= cause;
      });
      child.stderr.setEncoding("utf8").on("data", (data: string) => {
        if (error.length < 1024) error += data.slice(0, 1024 - error.length);
      });
      child.stdout.setEncoding("utf8").on("data", (data: string) => {
        output += data;
        if (output.length > 128) return stop(Error("Unexpected file editor response."));
        if (phase !== "staging" || !output.includes("\n")) return;
        if (output !== "ready\n") return stop(Error("Unexpected file editor response."));
        phase = "ready";
        void beforeCommit()
          .then(() => {
            signal.throwIfAborted();
            if (failure) throw failure;
            phase = "commit";
            return child.stdin.end("commit\n");
          })
          .catch(stop);
      });
      child.once("close", (code) => {
        signal.removeEventListener("abort", abort);
        const match = /^ready\n([a-f0-9]{64})\n$/u.exec(output);
        if (code === 0 && phase === "commit" && !failure && match) return resolve(match[1]!);
        reject(
          failure ??
            Error(
              error.trim() ||
                (phase === "commit"
                  ? "Edit outcome could not be verified; inspect the file before retrying."
                  : "The safe file editor could not stage this edit."),
            ),
        );
      });
      if (signal.aborted) {
        abort();
        return;
      }
      child.stdin.write(JSON.stringify(request) + "\n");
    });
  };
}

type ProjectFileAction = z.output<typeof LinkedWorkspaceEditRequestSchema>["query"];

export async function applyProjectFileAction(
  deps: Parameters<typeof editDelegatedWorkspaceFile>[0],
  scope: PinnedWorkspace[1],
  query: ProjectFileAction,
) {
  if (query.action === "patch") {
    const { sha256 } = await editDelegatedWorkspaceFile(deps, scope, {
      relativePath: query.path,
      expectedSha256: query.expectedSha256,
      before: query.before,
      after: query.after,
    });
    return { action: query.action, path: query.path, sha256 };
  }
  const pin = deps.assertGrant();
  const verify = async () => {
    deps.signal.throwIfAborted();
    if ((await captureDelegatedWorkspaceReadPin(deps, scope)) !== pin || deps.assertGrant() !== pin)
      throw Error("The destination project changed.");
  };
  await verify();
  const [, root, dev, ino] = JSON.parse(pin) as [string, string, number, number];
  const parts = (relativePath: string) => {
    const names = relativePath.split("/");
    if (
      names.length > workspaceLimits.pathDepth ||
      names.some((name) => !workspaceEntryAllowed(name, deps.managed, true))
    )
      throw Error("Use an ordinary project-relative file.");
    return names;
  };
  const sha256 = await (deps.nativeEdit ?? nativeWorkspaceFileEditor())(
    {
      root,
      rootDev: String(dev),
      rootIno: String(ino),
      action: query.action,
      parts: parts(query.path),
      destination: query.action === "copy" ? parts(query.destination) : undefined,
      expectedSha256: query.action === "create" ? "0".repeat(64) : query.expectedSha256,
      before: "",
      after: "text" in query ? query.text : "",
    },
    verify,
    deps.signal,
  );
  return { action: query.action, path: query.path, sha256 };
}

export async function editDelegatedWorkspaceFile(
  deps: PinnedWorkspace[0] & {
    assertGrant: () => string;
    signal: AbortSignal;
    managed?: boolean;
    nativeEdit?: NativeEditor;
    assertCallerCurrent?: () => Promise<boolean>;
  },
  scope: PinnedWorkspace[1],
  query: Query,
): Promise<Result> {
  const parts = query.relativePath.split("/");
  if (
    Buffer.byteLength(query.relativePath) > workspaceLimits.pathBytes ||
    parts.length > workspaceLimits.pathDepth ||
    parts.some((part) => !workspaceEntryAllowed(part, deps.managed, true)) ||
    !sha.test(query.expectedSha256) ||
    !query.before ||
    query.before === query.after ||
    [query.before, query.after].some(
      (text) =>
        Buffer.byteLength(text) > workspaceLimits.snippetBytes ||
        containsBinaryControls(text) ||
        Buffer.from(text).toString() !== text,
    )
  )
    throw Error(
      "Select an existing, visible project text file and a bounded, unique source snippet.",
    );
  const approved = deps.assertGrant();
  async function assertCurrent() {
    deps.signal.throwIfAborted();
    if (
      (deps.assertCallerCurrent && !(await deps.assertCallerCurrent())) ||
      deps.assertGrant() !== approved ||
      (await captureDelegatedWorkspaceReadPin(deps, scope)) !== approved ||
      deps.assertGrant() !== approved
    )
      throw Error("The exact owner grant or pinned workspace changed.");
  }
  await assertCurrent();
  const parsed: unknown = JSON.parse(approved);
  if (
    !Array.isArray(parsed) ||
    parsed.length !== 4 ||
    typeof parsed[1] !== "string" ||
    !path.isAbsolute(parsed[1]) ||
    !Number.isSafeInteger(parsed[2]) ||
    !Number.isSafeInteger(parsed[3])
  )
    throw Error("Invalid pinned workspace.");
  const [, root, dev, ino] = parsed as [string, string, number, number];
  const identity = JSON.stringify([dev, ino, parts]);
  if (editInFlight.has(identity)) throw Error("Another edit is already pending for this file.");
  editInFlight.add(identity);
  try {
    const sha256 = await (deps.nativeEdit ?? nativeWorkspaceFileEditor())(
      {
        root,
        rootDev: String(dev),
        rootIno: String(ino),
        parts,
        before: query.before,
        after: query.after,
        expectedSha256: query.expectedSha256,
      },
      assertCurrent,
      deps.signal,
    );
    if (!sha.test(sha256)) throw Error("The edit outcome could not be verified.");
    return { relativePath: query.relativePath, sha256, replacements: 1 };
  } finally {
    editInFlight.delete(identity);
  }
}
