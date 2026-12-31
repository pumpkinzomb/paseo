import { execFileSync } from "node:child_process";
import { load } from "js-yaml";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const rootPackagePath = path.join(rootDir, "package.json");

const rootPackage = JSON.parse(readFileSync(rootPackagePath, "utf8"));
let rootVersion = rootPackage.version;
if (process.argv[2] === "--from-tag") {
  const tag = process.argv[3];
  if (!/^v\d+\.\d+\.\d+$/.test(tag ?? "")) throw Error("Expected a stable upstream tag");
  const tagged = JSON.parse(
    execFileSync("git", ["show", "refs/tags/" + tag + ":package.json"], {
      cwd: rootDir,
      encoding: "utf8",
    }),
  );
  if (tag !== "v" + tagged.version || tagged.name !== rootPackage.name)
    throw Error("Unexpected upstream package or version");
  rootVersion = tagged.version;
}
const { packages: workspacePaths } = load(
  readFileSync(path.join(rootDir, "pnpm-workspace.yaml"), "utf8"),
);
const sharedMetadata = {
  homepage: rootPackage.homepage,
  repository: rootPackage.repository,
  author: rootPackage.author,
  license: rootPackage.license,
};

if (typeof rootVersion !== "string" || rootVersion.length === 0) {
  throw new Error('Root package.json must contain a valid "version"');
}

const dependencySections = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
];

// Packages with independent semver lifecycles stay on their own version until
// folded into the main Paseo release train.
const INDEPENDENT_VERSION_WORKSPACES = new Set(["@getpaseo/workflows"]);

const touched = [];

for (const workspacePath of [".", ...workspacePaths]) {
  const packagePath = path.join(rootDir, workspacePath, "package.json");
  if (!existsSync(packagePath)) {
    continue;
  }

  const pkg = JSON.parse(readFileSync(packagePath, "utf8"));
  if (INDEPENDENT_VERSION_WORKSPACES.has(pkg.name)) {
    continue;
  }
  let changed = false;

  if (pkg.version !== rootVersion) {
    pkg.version = rootVersion;
    changed = true;
  }

  if (pkg.name === "@getpaseo/desktop") {
    for (const [field, value] of Object.entries(sharedMetadata)) {
      const currentValue = JSON.stringify(pkg[field]);
      const nextValue = JSON.stringify(value);
      if (currentValue !== nextValue) {
        pkg[field] = value;
        changed = true;
      }
    }
  }

  // pnpm resolves workspace pins when packing publishable packages.
  const internalDepRange =
    "workspace:" + (workspacePath !== "." && pkg.private === true ? "*" : rootVersion);

  for (const section of dependencySections) {
    const deps = pkg[section];
    if (!deps || typeof deps !== "object") {
      continue;
    }

    for (const name of Object.keys(deps)) {
      if (!name.startsWith("@getpaseo/") || !deps[name].startsWith("workspace:")) {
        continue;
      }
      if (name === pkg.name) {
        continue;
      }
      if (deps[name] !== internalDepRange) {
        deps[name] = internalDepRange;
        changed = true;
      }
    }
  }

  if (changed) {
    writeFileSync(packagePath, `${JSON.stringify(pkg, null, 2)}\n`);
    touched.push(path.relative(rootDir, packagePath));
  }
}

if (touched.length === 0) {
  console.log(`Workspace versions and internal deps already synced to ${rootVersion}`);
} else {
  console.log(`Synced to ${rootVersion}:`);
  for (const file of touched) {
    console.log(`- ${file}`);
  }
}
