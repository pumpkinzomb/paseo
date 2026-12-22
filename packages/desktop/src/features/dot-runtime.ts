import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chmod, mkdir, readFile, writeFile, rename, rm, mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

export const credentials = z.object({
  tunnel: z
    .string()
    .trim()
    .regex(/^tunnel_[A-Za-z0-9_-]{12,128}$/),
  key: z
    .string()
    .trim()
    .regex(/^sk-[A-Za-z0-9_-]{24,512}$/),
});
const hashes: Record<string, string> = {
  "darwin-arm64": "945de1baef2786169f61ea487e6ba5d97ceaa675fa4d4be6f96908eba70232e7",
  "darwin-amd64": "26de56db159b428c583e29ddeaf5fdce29847c42bf9cd3b2e05c33ff9fdf11ee",
  "linux-arm64": "eb2613d8d6dbcfdb6ed1babf9e7cedb031a4294e9ebddeead74b59621a06787a",
  "linux-amd64": "efec9415c4a565f569d93cb535782428bf53d0ec9566afbb80a352e8525c192f",
  "windows-amd64": "9a6916c05318ec1eca4caeb2b1706e6f888560476633784aa93b887519bc5e36",
  "windows-arm64": "29e8c117560d0ec4b81c0ae4ce99d9469a4070a6c842ce18af8f46a0c7270ba1",
};
export async function installClient(dir: string) {
  const win = process.platform === "win32";
  const target =
    (win ? "windows" : process.platform) + "-" + (process.arch === "x64" ? "amd64" : process.arch);
  const expected = hashes[target];
  if (!expected) throw Error("Unsupported platform");
  const name = "tunnel-client-v0.0.23-" + target + ".zip";
  const file = join(dir, name);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const valid = (data: Buffer) => createHash("sha256").update(data).digest("hex") === expected;
  if (!(await readFile(file).then(valid, () => false))) {
    const res = await fetch(
      "https://github.com/openai/tunnel-client/releases/download/v0.0.23/" + name,
      { signal: AbortSignal.timeout(90000) },
    );
    if (!res.ok) throw Error("Download failed");
    const data = Buffer.from(await res.arrayBuffer());
    if (!valid(data)) throw Error("Invalid archive");
    const tmp = file + "." + randomUUID();
    await writeFile(tmp, data, { mode: 0o600, flag: "wx" });
    await rename(tmp, file);
  }
  const tmp = await mkdtemp(join(dir, "client-"));
  const exe = win ? "tunnel-client.exe" : "tunnel-client";
  try {
    if (win)
      await promisify(execFile)(
        join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe"),
        ["-xf", file, "-C", tmp],
        { windowsHide: true },
      );
    else await promisify(execFile)("/usr/bin/unzip", ["-q", file, "-d", tmp]);
    const bin = join(tmp, exe);
    await chmod(bin, 0o700);
    return bin;
  } catch (e) {
    await rm(tmp, { recursive: true, force: true });
    throw e;
  }
}
export async function ready(file: string) {
  try {
    const url = (await readFile(file, "utf8")).trim();
    if (!/^http:\/\/127\.0\.0\.1:\d{1,5}\/?$/.test(url)) return false;
    return (
      await fetch(new URL("/readyz", url), { signal: AbortSignal.timeout(1200), redirect: "error" })
    ).ok;
  } catch {
    return false;
  }
}
