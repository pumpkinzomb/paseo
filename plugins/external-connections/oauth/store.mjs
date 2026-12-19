import { spawn } from "node:child_process";
import path from "node:path";
import fs from "node:fs/promises";
import { provisionGoogleDevelopmentStore } from "../google/dev-helper.mjs";
import { resolveTrustedGoogleHelper } from "../google/helper-trust.mjs";
import { createGoogleKeychainStore } from "../google/keychain-store.mjs";

// Pass sensitive inputs only through an anonymous pipe.
function run(command, args, input = "", missing = false) {
  return new Promise((resolve, reject) => {
    const p = spawn(command, args, {
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
      timeout: 12000,
    });
    let out = "";
    p.stdout.setEncoding("utf8");
    p.stdout.on("data", (s) => {
      out += s;
      if (out.length > 65536) p.kill();
    });
    p.on("error", reject);
    p.stdin.on("error", reject);
    p.on("close", (code) => {
      if (code === 0) return resolve(out.trim());
      if (missing && code === 1) return resolve(null);
      reject(Error("Secure storage unavailable"));
    });
    p.stdin.end(input);
  });
}
function dpapi(directory) {
  const powershell = path.join(
    process.env.SystemRoot,
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  const transform = (op, input) =>
    run(
      powershell,
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String([Console]::In.ReadToEnd()); [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::" +
          op +
          "($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser))",
      ],
      input,
    );
  const file = (id) => path.join(directory, id + ".dpapi");
  return {
    async write(id, value) {
      const encrypted = await transform("Protect", Buffer.from(value).toString("base64"));
      if (!encrypted) throw Error("DPAPI unavailable");
      await fs.mkdir(directory, { recursive: true });
      const target = file(id);
      await fs.writeFile(target + ".tmp", encrypted, { mode: 0o600, flush: true });
      await fs.rename(target + ".tmp", target);
    },
    async read(id) {
      const encrypted = await fs.readFile(file(id), "utf8").catch((e) => {
        if (e.code === "ENOENT") return null;
        throw e;
      });
      return encrypted
        ? Buffer.from(await transform("Unprotect", encrypted), "base64").toString("utf8")
        : null;
    },
    delete: (id) => fs.rm(file(id), { force: true }),
  };
}
export async function createStore(host) {
  if (process.platform === "darwin") {
    if (host.runtimeMode === "development")
      return provisionGoogleDevelopmentStore({
        directory: path.join(host.stateDirectory, "native-helper"),
      });
    const helperPath = resolveTrustedGoogleHelper({ pluginDirectory: host.pluginDirectory });
    return createGoogleKeychainStore({
      helperPath,
      verifyHelper() {
        if (resolveTrustedGoogleHelper({ pluginDirectory: host.pluginDirectory }) !== helperPath)
          throw Error("Helper changed");
      },
    });
  }
  if (process.platform === "win32") return dpapi(path.join(host.stateDirectory, "mcp-oauth"));
  if (process.platform !== "linux") throw Error("Secure storage unavailable");
  const tool = "/usr/bin/secret-tool";
  const args = (id) => ["service", "NekoAgentMCP", "account", id];
  return {
    read: (id) => run(tool, ["lookup", ...args(id)], "", true),
    write: (id, value) => run(tool, ["store", "--label=Neko Agent MCP", ...args(id)], value),
    delete: (id) => run(tool, ["clear", ...args(id)], "", true),
  };
}
