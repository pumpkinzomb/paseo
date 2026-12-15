import { z } from "zod";

const pathInput = z.string().min(1).max(512);
const textInput = z.string().max(1536).refine((s) => !s.includes("\0"));
export const workspaceFileActionSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("list"), path: pathInput }),
  z.strictObject({ action: z.literal("read"), path: pathInput }),
  z.strictObject({ action: z.literal("create"), path: pathInput, text: textInput }),
  z.strictObject({ action: z.literal("replace"), path: pathInput, text: textInput }),
  z.strictObject({ action: z.literal("copy"), path: pathInput, destination: pathInput }),
  z.strictObject({ action: z.literal("delete"), path: pathInput }),
  z.strictObject({
    action: z.literal("deleteDirectory"),
    path: pathInput,
    recursive: z.boolean().optional(),
  }),
]);

const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";

function relativeOperand(value: string, allowRoot = false) {
  if (allowRoot && value === ".") return "'.'";
  if (value.startsWith("./")) value = value.slice(2);
  if (
    /[\\\u0000-\u001f]/u.test(value) ||
    value.split("/").some((part) => !part || part === "." || part === "..")
  ) throw new Error("Use an exact relative path inside the current authorized project.");
  return quote("./" + value);
}

/** Compile fixed file operations for the existing OS-confined workspace runner.
 * Provider input is only quoted data, never shell syntax or an executable name. */
export function compileWorkspaceFileAction(input: z.infer<typeof workspaceFileActionSchema>) {
  const file = relativeOperand(input.path, input.action === "list");
  const regular = `[ -f ${file} ] && [ ! -L ${file} ]`;
  switch (input.action) {
    case "list": return `[ -d ${file} ] && [ ! -L ${file} ] && /bin/ls -1A ${file}`;
    case "read": return `${regular} && /usr/bin/head -c 4200 ${file}`;
    case "create": return `[ ! -L ${file} ] && (set -C; printf '%s' ${quote(input.text)} > ${file})`;
    case "replace": return `${regular} && printf '%s' ${quote(input.text)} > ${file}`;
    case "copy": {
      const destination = relativeOperand(input.destination);
      return `${regular} && [ ! -e ${destination} ] && [ ! -L ${destination} ] && (set -C; /bin/cat ${file} > ${destination})`;
    }
    case "deleteDirectory": {
      // Enter each parent without following a symlink. Never select cwd itself.
      const parts = input.path.replace(/^\.\//u, "").split("/");
      if (parts.some(part => [".git", ".cursor", ".paseo", ".ssh"].includes(part.toLowerCase())))
        throw Error("Choose a regular project directory.");
      const leaf = relativeOperand(parts.pop()!);
      const steps = parts.map(part => {
        const dir = relativeOperand(part);
        return `[ ! -L ${dir} ] && cd -P ${dir}`;
      });
      const remove = input.recursive ? "/bin/rm -r" : "/bin/rmdir";
      return [...steps, `[ -d ${leaf} ] && [ ! -L ${leaf} ] && ${remove} ${leaf}`].join(" && ");
    }
    case "delete": return `${regular} && /bin/rm ${file}`;
  }
}
