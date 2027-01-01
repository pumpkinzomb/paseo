import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import assert from "node:assert/strict";

function privateDir(dir) {
  const st = fs.lstatSync(dir);
  assert(
    st.isDirectory() &&
      st.uid === process.getuid() &&
      !(st.mode & 0o022) &&
      fs.realpathSync(dir) === dir,
  );
  return st.ino;
}
function record(file) {
  if (!fs.existsSync(file)) return null;
  const st = fs.lstatSync(file);
  assert(st.isFile() && st.nlink === 1 && st.uid === process.getuid() && st.size < 65536);
  return JSON.parse(fs.readFileSync(file, "utf8"));
}
function verify(app) {
  assert(fs.realpathSync(app) === app);
  execFileSync(
    "/usr/bin/codesign",
    [
      "--verify",
      "--strict",
      "--deep",
      "-R",
      '=anchor apple generic and identifier "sh.paseo.local" and certificate leaf[subject.OU] = "3S673N48Y4"',
      app,
    ],
    { timeout: 30000 },
  );
  return execFileSync(
    "/usr/libexec/PlistBuddy",
    ["-c", "Print :CFBundleVersion", path.join(app, "Contents/Info.plist")],
    { encoding: "utf8" },
  ).trim();
}
// Match signed-installed-bundle and renderer-update-compatibility in Desktop.
// Hash the entire physical tree. Never follow links inside a signed bundle.
export function evidence(app) {
  const runtime = createHash("sha256"),
    tree = createHash("sha256");
  function walk(dir) {
    for (const name of fs.readdirSync(dir).sort()) {
      const f = path.join(dir, name),
        relative = path.relative(app, f),
        st = fs.lstatSync(f);
      const entry = { path: relative, mode: st.mode & 511 };
      tree.update(JSON.stringify([relative, entry.mode]));
      if (st.isDirectory()) {
        entry.kind = "directory";
        tree.update("directory");
      } else if (st.isSymbolicLink()) {
        entry.kind = "link";
        entry.target = fs.readlinkSync(f);
        tree.update(JSON.stringify(["link", entry.target]));
      } else {
        assert(st.isFile());
        entry.kind = "file";
        entry.digest = createHash("sha256").update(fs.readFileSync(f)).digest("hex");
        tree.update(JSON.stringify(["file", entry.digest]));
      }
      if (
        relative !== "Contents/_CodeSignature/CodeResources" &&
        !/^Contents\/Resources\/app-dist(\/|$)/.test(relative)
      )
        runtime.update(JSON.stringify(entry) + "\n");
      if (st.isDirectory()) walk(f);
    }
  }
  walk(app);
  return { runtime: runtime.digest("hex"), bundle: tree.digest("hex") };
}
export function obsolete({ current, version, runtime, approval, id, bundle, state }) {
  const build = /^\d{8}\.\d+\.\d+$/;
  return (
    build.test(current) &&
    build.test(version) &&
    version.localeCompare(current, "en", { numeric: true }) < 0 &&
    state?.schemaVersion === 1 &&
    state.trial === null &&
    approval?.schemaVersion === 1 &&
    approval.renderer === id &&
    /^[a-f0-9]{64}$/.test(id) &&
    /^[a-f0-9]{64}$/.test(approval.baseRuntime) &&
    approval.baseRuntime !== runtime &&
    approval.bundleDigest === bundle &&
    !(state.active?.renderer === id && state.active.baseRuntime === runtime)
  );
}
function idle(dir) {
  const result = spawnSync("/usr/sbin/lsof", ["-nP", "-t", "+D", dir], { timeout: 20000 });
  return result.status === 1 && !result.stdout.length && !result.stderr.length;
}
export function retireIncompatibleRenderers(location = "book", apply = false) {
  assert(process.platform === "darwin" && ["book", "mini"].includes(location));
  const home = os.homedir(),
    root = path.join(home, ".paseo-installed/renderer-updates-v1"),
    artifacts = path.join(root, "artifacts");
  const live =
    location === "book" ? path.join(home, "Documents/Paseo/Neko Agent.app") : "/Applications/Neko Agent.app";
  if (!fs.existsSync(artifacts)) return [];
  privateDir(root);
  privateDir(artifacts);
  const ids = fs
    .readdirSync(artifacts)
    .filter(
      (id) => /^[a-f0-9]{64}$/.test(id) && fs.existsSync(path.join(artifacts, id, "Neko Agent.app")),
    );
  if (!ids.length) return [];
  const current = verify(live),
    runtime = evidence(live).runtime;
  const state = () => record(path.join(root, "renderer-generation-v1.json"));
  const retired = [];
  for (const id of ids) {
    const dir = path.join(artifacts, id),
      app = path.join(dir, "Neko Agent.app");
    const inode = privateDir(dir),
      appInode = privateDir(app);
    const approval = record(path.join(dir, "approval.json"));
    if (!approval || approval.baseRuntime === runtime) continue;
    const info = {
      id,
      current,
      runtime,
      version: verify(app),
      approval,
      bundle: evidence(app).bundle,
    };
    const safe = () =>
      obsolete({ ...info, state: state() }) &&
      verify(live) === current &&
      privateDir(dir) === inode;
    if (!safe() || !idle(dir)) continue;
    if (apply) {
      const held = path.join(dir, ".retiring-" + randomUUID());
      fs.renameSync(app, held);
      try {
        assert(
          privateDir(held) === appInode &&
            safe() &&
            idle(held) &&
            evidence(held).bundle === info.bundle,
        );
      } catch (error) {
        if (!fs.existsSync(app)) fs.renameSync(held, app);
        throw error;
      }
      fs.rmSync(held, { recursive: true });
    }
    retired.push(info.version);
  }
  return retired;
}
