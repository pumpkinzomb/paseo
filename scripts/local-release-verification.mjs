// Local-only release checks. This module does not sign, publish or install.
import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { execFile as callbackExec, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { verifyPackagedLocalReleaseVersions } from "./local-release-version.mjs";

const execFile = promisify(callbackExec);
const require = createRequire(import.meta.url);
const policy = require("./signing/developer-id-policy.cjs");
// pnpm links the server to its actual consumer instead of hoisting it to root.
const desktopRequire = createRequire(new URL("../packages/desktop/package.json", import.meta.url));

async function readPhysical(file, verify) {
  const before = await fs.lstat(file, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || (await fs.realpath(file)) !== file)
    throw Error("Expected an independent physical release file");
  const fd = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await fd.stat({ bigint: true });
    if (opened.dev !== before.dev || opened.ino !== before.ino)
      throw Error("Release file changed while opening");
    const result = await verify(fd, opened);
    const after = await fs.lstat(file, { bigint: true });
    if (
      after.dev !== opened.dev ||
      after.ino !== opened.ino ||
      after.size !== opened.size ||
      after.mtimeNs !== opened.mtimeNs ||
      after.ctimeNs !== opened.ctimeNs
    )
      throw Error("Release file changed during verification");
    return result;
  } finally {
    await fd.close();
  }
}
export const readReleaseArchiveProof = (file) =>
  readPhysical(file, async (fd, info) => {
    if (info.size === 0n || info.size > 512n * 1024n * 1024n)
      throw Error("Archive exceeds local updater bounds");
    const sha256 = createHash("sha256"),
      sha512 = createHash("sha512");
    for await (const data of fd.createReadStream({ start: 0, autoClose: false })) {
      sha256.update(data);
      sha512.update(data);
    }
    return {
      archive: {
        sha256: sha256.digest("hex"),
        sha512: sha512.digest("hex"),
        bytes: Number(info.size),
      },
      identity: { dev: String(info.dev), ino: String(info.ino) },
    };
  });
export const archiveDigests = async (file) => (await readReleaseArchiveProof(file)).archive;
const hashFile = (file) =>
  readPhysical(file, async (fd) => {
    const digest = createHash("sha256");
    for await (const data of fd.createReadStream({ start: 0, autoClose: false }))
      digest.update(data);
    return digest.digest("hex");
  });

function within(root, file) {
  const relative = path.relative(root, file);
  return Boolean(
    relative &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative),
  );
}

async function inventory(root) {
  if ((await fs.realpath(root)) !== root || !(await fs.lstat(root)).isDirectory())
    throw Error("Bundle inventory needs a physical root");
  const entries = [];
  async function walk(file, relative) {
    const info = await fs.lstat(file);
    const mode = info.mode & 0o7777;
    if (info.isSymbolicLink()) {
      const link = await fs.readlink(file);
      if (path.isAbsolute(link) || !within(root, await fs.realpath(file)))
        throw Error("Bundle link leaves physical tree");
      entries.push([relative, "link", mode, link]);
    } else if (info.isDirectory()) {
      entries.push([relative, "dir", mode]);
      for (const name of (await fs.readdir(file)).sort())
        await walk(path.join(file, name), path.join(relative, name));
    } else if (info.isFile()) {
      entries.push([relative, "file", mode, info.size, await hashFile(file)]);
    } else throw Error("Unexpected physical bundle entry");
  }
  await walk(root, ".");
  return entries;
}

export async function verifyPhysicalBundleParity(original, extracted) {
  const [before, after] = await Promise.all([inventory(original), inventory(extracted)]);
  if (!before.length || JSON.stringify(before) !== JSON.stringify(after))
    throw Error("ZIP extraction differs from the complete physical signed bundle");
  return before.length;
}

function signatureOutput(command, args) {
  const result = spawnSync(command, args, {
    timeout: 30000,
    maxBuffer: 256 * 1024,
    encoding: "utf8",
  });
  if (result.error || result.status !== 0)
    throw Error("Strict Developer ID signature check failed");
  return result.stdout + result.stderr;
}

export async function verifyLocalBundle(app, request) {
  const asarFile = path.join(app, "Contents/Resources/app.asar");
  const asar = require("@electron/asar");
  const settings = policy.readSettings(process.env);
  const requirement = `=anchor apple generic and identifier "sh.paseo.local" and certificate leaf[subject.OU] = "${settings.teamId}"`;
  signatureOutput("/usr/bin/codesign", ["--verify", "--deep", "--strict", "-R", requirement, app]);
  let mainTimestamp;
  let nestedMachOCount = 0;
  policy.verifyBundle(app, settings, (command, args) => {
    const output = signatureOutput(command, args);
    if (args[0] === "-d") {
      const file = args.at(-1);
      const leaf = `=anchor apple generic and certificate leaf[subject.OU] = "${settings.teamId}"`;
      signatureOutput(command, ["--verify", "--strict", "-R", leaf, file]);
      const secureTimestamp = output.split("\n").find((line) => /^Timestamp=\S/.test(line));
      if (!secureTimestamp) throw Error("Code object has no Apple timestamp");
      ++nestedMachOCount;
      if (file === path.join(app, "Contents/MacOS/Neko Agent")) mainTimestamp = secureTimestamp;
    }
    return output;
  });
  const readManifest = (name) => JSON.parse(asar.extractFile(asarFile, name).toString("utf8"));
  const metadata = readManifest("package.json");
  const p = metadata.paseoDistribution;
  if (
    metadata.version !== request.nextVersion ||
    p?.schemaVersion !== 1 ||
    p.channel !== "local" ||
    p.updatePolicy !== "local-only" ||
    p.sourceRevision !== request.nextRevision ||
    p.preparation?.schemaVersion !== 1 ||
    p.preparation.predecessorRevision !== request.predecessorRevision
  )
    throw Error("Signed ASAR metadata is not the exact local successor");
  const plist = {};
  for (const key of ["CFBundleIdentifier", "CFBundleShortVersionString", "CFBundleVersion"]) {
    const { stdout } = await execFile(
      "/usr/libexec/PlistBuddy",
      ["-c", `Print :${key}`, path.join(app, "Contents/Info.plist")],
      { timeout: 10000 },
    );
    plist[key] = stdout.trim();
  }
  if (plist.CFBundleIdentifier !== "sh.paseo.local") throw Error("Signed app identifier differs");
  const packagedVersion = await verifyPackagedLocalReleaseVersions({
    expectedVersion: request.nextVersion,
    buildVersion: request.buildVersion,
    plist,
    readManifest,
    readBuiltinManifest: () =>
      readPhysical(
        path.join(app, "Contents/Resources/builtin-plugins/package.json"),
        async (fd, info) => {
          if (info.size > 64n * 1024n) throw Error("Oversized builtin plugin manifest");
          return JSON.parse(await fd.readFile("utf8"));
        },
      ),
  });
  if (asar.listPackage(asarFile).some((name) => /\/(?:\.vite(?:-temp)?|\.cache)(\/|$)/.test(name)))
    throw Error("Development cache unexpectedly packaged");
  if (!mainTimestamp || nestedMachOCount < 2)
    throw Error("No independently timestamped main and nested Mach-O payloads");
  return { asarSha256: await hashFile(asarFile), nestedMachOCount, mainTimestamp, packagedVersion };
}

export async function createZip(original, zip) {
  if ((await fs.realpath(original)) !== original)
    throw Error("Release bundle aliases another path");
  const fd = await fs.open(zip, "wx", 0o600);
  await fd.close();
  await execFile("/usr/bin/ditto", ["-c", "-k", "--keepParent", original, zip], {
    timeout: 240000,
    env: { PATH: "/usr/bin:/bin", TMPDIR: path.dirname(zip) },
  });
}
export async function extractZip(zip, extracted) {
  if ((await fs.readdir(extracted)).length) throw Error("Expected a freshly owned empty extract");
  await execFile("/usr/bin/ditto", ["-x", "-k", zip, extracted], {
    timeout: 240000,
    env: { PATH: "/usr/bin:/bin", TMPDIR: path.dirname(extracted) },
  });
  if (JSON.stringify(await fs.readdir(extracted)) !== JSON.stringify(["Neko Agent.app"]))
    throw Error("Unexpected extraneous ZIP payload");
}

export async function smokeLocalBundle(app, parent, expectedAsar) {
  await fs.mkdir(parent, { mode: 0o700 });
  const logPath = path.join(parent, "runtime-smoke.log");
  const childOut = await execFile(
    path.join(app, "Contents/MacOS/Neko Agent"),
    [`--paseo-runtime-smoke=${parent}`],
    {
      env: { HOME: parent, TMPDIR: parent, PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
      cwd: parent,
      timeout: 120000,
      maxBuffer: 512 * 1024,
    },
  ).catch(async (error) => {
    await fs.writeFile(logPath, String(error.stdout ?? "") + String(error.stderr ?? ""), {
      flag: "wx",
      mode: 0o600,
    });
    throw Error("Windowless isolated release smoke failed", { cause: error });
  });
  await fs.writeFile(logPath, childOut.stdout + childOut.stderr, { flag: "wx", mode: 0o600 });
  const runtimes = childOut.stdout
    .split("\n")
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    })
    .filter((value) => value?.mode === "runtime-smoke");
  if (runtimes.length !== 1 || typeof runtimes[0].root !== "string")
    throw Error("Expected one owned runtime smoke result");
  const smokeRoot = runtimes[0].root;
  if (
    path.dirname(smokeRoot) !== parent ||
    !path.basename(smokeRoot).startsWith("paseo-runtime-smoke-") ||
    (await fs.realpath(smokeRoot)) !== smokeRoot
  )
    throw Error("Smoke result is outside its owned parent");
  const result = await readPhysical(path.join(smokeRoot, "result.json"), async (fd, info) => {
    if (info.size > 16384n) throw Error("Unexpected smoke result size");
    return JSON.parse(await fd.readFile("utf8"));
  });
  const { readDaemonInstance } = await import(
    pathToFileURL(desktopRequire.resolve("@getpaseo/server/daemon-control")).href
  );
  const daemon = await readDaemonInstance(path.join(smokeRoot, "daemon"));
  // execFile resolves only after the dedicated child exits. Runtime entry
  // waits for its exact isolated daemon to stop before reporting success.
  if (
    result.ok !== true ||
    daemon !== null ||
    (await hashFile(path.join(app, "Contents/Resources/app.asar"))) !== expectedAsar
  )
    throw Error("Isolated smoke, cleanup, or signed ASAR verification failed");
  signatureOutput("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
  const workerTest = fileURLToPath(
    new URL("./packaged-project-dependency-worker.test.mjs", import.meta.url),
  );
  const workerLog = path.join(parent, "packaged-dependency-worker.log");
  const resultOut = await execFile(process.execPath, ["--test", workerTest], {
    env: {
      HOME: parent,
      TMPDIR: parent,
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      PASEO_TEST_SIGNED_APP: app,
      PASEO_TEST_PROJECT_WORKER: "packaged",
    },
    cwd: parent,
    timeout: 150000,
    maxBuffer: 512 * 1024,
  }).catch(async (error) => {
    await fs.writeFile(workerLog, String(error.stdout ?? "") + String(error.stderr ?? ""), {
      flag: "wx",
      mode: 0o600,
    });
    throw Error("Signed Helper dependency preparation smoke failed", { cause: error });
  });
  await fs.writeFile(workerLog, resultOut.stdout + resultOut.stderr, { flag: "wx", mode: 0o600 });
}
