import { workspaceText, workspaceLimits } from "@getpaseo/protocol/workspace-limits";
import { z } from "zod";

const pathInput = z.string().min(1).max(workspaceLimits.pathBytes);
const line = z
  .number()
  .int()
  .min(1)
  .max(workspaceLimits.readBytes + 1);
const readAction = z
  .strictObject({
    action: z.literal("read"),
    path: pathInput,
    startLine: line.optional(),
    startColumn: line.optional(),
    endLine: line.optional(),
  })
  .refine(({ startLine = 1, endLine }) => endLine === undefined || endLine >= startLine, {
    message: "endLine must be at least startLine.",
  });
const listAction = z.strictObject({
  action: z.literal("list"),
  path: pathInput,
  offset: z.number().int().min(0).max(workspaceLimits.directoryEntries).optional(),
});
export const workspaceFileActionSchema = z.discriminatedUnion("action", [
  listAction,
  readAction,
  z.strictObject({
    action: z.literal("patch"),
    path: pathInput,
    before: z.string().min(1).max(workspaceLimits.snippetBytes),
    after: z.string().max(workspaceLimits.snippetBytes),
  }),
  z.strictObject({ action: z.literal("create"), path: pathInput, text: workspaceText }),
  z.strictObject({ action: z.literal("replace"), path: pathInput, text: workspaceText }),
  z.strictObject({ action: z.literal("copy"), path: pathInput, destination: pathInput }),
  z.strictObject({ action: z.literal("delete"), path: pathInput }),
  z.strictObject({
    action: z.literal("deleteDirectory"),
    path: pathInput,
    recursive: z.boolean().optional(),
  }),
]);

const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";

export function workspaceRelativePath(value: string, allowRoot = false) {
  if (allowRoot && (value === "." || value === "./")) return ".";
  if (value.startsWith("./")) value = value.slice(2);
  if (
    Array.from(value).some((char) => char === "\\" || char.charCodeAt(0) < 32) ||
    value.split("/").some((part) => !part || part === "." || part === "..")
  )
    throw new Error("Use an exact relative path inside the current authorized project.");
  return value;
}
function relativeOperand(value: string, allowRoot = false) {
  const path = workspaceRelativePath(value, allowRoot);
  return quote(path === "." ? path : "./" + path);
}

/** Compile fixed file operations for the existing OS-confined workspace runner.
 * Provider input is only quoted data, never shell syntax or an executable name. */
export function compileWorkspaceFileAction(input: z.infer<typeof workspaceFileActionSchema>) {
  const file = relativeOperand(input.path, input.action === "list");
  const regular = `[ -f ${file} ] && [ ! -L ${file} ]`;
  switch (input.action) {
    case "list": {
      const { offset = 0 } = listAction.parse(input);
      const skip = offset ? " | /usr/bin/tail -n +" + (offset + 1) : "";
      return "[ -d " + file + " ] && [ ! -L " + file + " ] && /bin/ls -1A " + file + skip;
    }
    case "read": {
      // Validate even direct compiler calls before interpolating numbers.
      const { startLine = 1, endLine, startColumn } = readAction.parse(input);
      if ((startColumn ?? 1) > 1)
        throw Error("Select a registered workspace to continue within a line.");
      const stages = [];
      if (startLine > 1) stages.push("/usr/bin/tail -n +" + startLine);
      if (endLine !== undefined) stages.push("/usr/bin/head -n " + (endLine - startLine + 1));
      stages.push("/usr/bin/head -c " + (workspaceLimits.outputBytes + 1));
      return regular + " && ( " + stages.join(" | ") + " ) < " + file;
    }
    case "create":
    case "replace":
      return stagedWrite(input.path, input.action);
    case "patch":
      throw Error("Select a registered workspace for exact edits.");
    case "copy": {
      relativeOperand(input.destination);
      return regular + " && ( " + stagedWrite(input.destination, "copy") + " ) < " + file;
    }
    case "deleteDirectory": {
      // Enter each parent without following a symlink. Never select cwd itself.
      const parts = input.path.replace(/^\.\//u, "").split("/");
      if (parts.some((part) => [".git", ".cursor", ".paseo", ".ssh"].includes(part.toLowerCase())))
        throw Error("Choose a regular project directory.");
      const leaf = relativeOperand(parts.pop()!);
      const steps = parts.map((part) => {
        const dir = relativeOperand(part);
        return `[ ! -L ${dir} ] && cd -P ${dir}`;
      });
      const remove = input.recursive ? "/bin/rm -r" : "/bin/rmdir";
      return [...steps, `[ -d ${leaf} ] && [ ! -L ${leaf} ] && ${remove} ${leaf}`].join(" && ");
    }
    case "delete":
      return `${regular} && /bin/rm ${file}`;
  }
}

// The shell sees only paths. Stage beside the target so commit never exposes
// a partial file, even across volumes. A create must never overwrite a race.
function stagedWrite(path: string, action: "create" | "replace" | "copy") {
  const parts = path.replace(/^\.\//u, "").split("/");
  const leaf = relativeOperand(parts.pop()!);
  const steps = parts.map((part) => {
    const dir = relativeOperand(part);
    return "[ ! -L " + dir + " ] && cd -P " + dir;
  });
  const existing = '[ -f "$file" ] && [ ! -L "$file" ]';
  return [
    ...steps,
    "file=" + leaf,
    action === "replace" ? existing : '[ ! -e "$file" ] && [ ! -L "$file" ]',
    "stage=$(/usr/bin/mktemp ./.neko-write.XXXXXXXX)",
    "trap '/bin/rm -f \"$stage\"' EXIT",
    action === "copy" ? '/bin/cat > "$stage"' : '/bin/cat "$TMPDIR/payload" > "$stage"',
    action === "replace"
      ? existing +
        ' && /bin/chmod "$(/usr/bin/stat -f %Lp "$file")" "$stage" && /bin/mv -f "$stage" "$file"'
      : '/bin/ln "$stage" "$file"',
  ].join(" && ");
}
export function workspaceFileInvocation(input: z.infer<typeof workspaceFileActionSchema>) {
  return {
    command: compileWorkspaceFileAction(input),
    ...("text" in input ? { fileText: input.text } : {}),
  };
}
