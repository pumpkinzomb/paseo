import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";

async function absoluteCommand(command, env) {
  const options = path.isAbsolute(command)
    ? [command]
    : (env.PATH ?? "")
        .split(path.delimiter)
        .filter(path.isAbsolute)
        .map((dir) => path.join(dir, command));
  for (const file of options) {
    try {
      if ((await fs.stat(file)).isFile()) {
        await fs.access(file, constants.X_OK);
        return file;
      }
    } catch {
      // Probe the next executable from the same PATH.
    }
  }
  throw Error("Pinned release package manager launcher is unavailable");
}

// Corepack pins the first invocation only. Nested package scripts find
// pnpm via PATH, which can still point to an older global installation.
export async function withPinnedPnpmPath(pinned, tempDirectory, run) {
  const executable = await absoluteCommand(pinned.command, pinned.env);
  const shimDirectory = await fs.mkdtemp(path.join(tempDirectory, "paseo-pnpm-"));
  try {
    const shim = path.join(shimDirectory, "pnpm");
    await fs.writeFile(
      shim,
      "#!/bin/sh\nexec " + [executable, ...pinned.prefix].map(quote).join(" ") + ' "$@"\n',
      {
        mode: 0o700,
        flag: "wx",
      },
    );
    return await run({
      ...pinned.env,
      PATH: shimDirectory + path.delimiter + (pinned.env.PATH ?? ""),
    });
  } finally {
    await fs.rm(shimDirectory, { recursive: true, force: true });
  }
}
