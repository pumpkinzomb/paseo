import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  isPersonalProvider,
  personalConnections,
  supportedMethod,
  type PersonalConnectionRequest,
  type PersonalMethod,
} from "./personal-chat.js";

export async function personalPreference(
  home: string,
  { provider, method }: PersonalConnectionRequest,
): Promise<PersonalMethod> {
  if (!isPersonalProvider(provider)) throw Error("Unknown personal assistant");
  const dir = join(home, "external-agents-v1");
  const path = join(dir, provider + "-method");
  if (method !== undefined) {
    if (!supportedMethod(provider, method)) throw Error("Unsupported personal connection");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = path + "." + randomUUID();
    await writeFile(tmp, method, { flag: "wx", mode: 0o600 });
    await rename(tmp, path);
    return method;
  }
  const value = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return personalConnections[provider].methods[0];
  });
  if (!supportedMethod(provider, value)) throw Error("Choose a supported connection in Settings");
  return value;
}
