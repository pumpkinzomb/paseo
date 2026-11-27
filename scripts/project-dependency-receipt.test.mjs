import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { execFileSync, fork } from "node:child_process";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { atomicJson, atomicText, hash, manifestDigest, scanRelease } from "./dev-update-store.mjs";
import { openProjectDependencyStage } from "./project-dependency-staging.mjs";
import { dependencyInputs, prepareDependencies } from "./dev-update-dependencies.mjs";
import {
  prepareProjectDependencies,
  verifyFailedProjectDependencyScratch,
  probeProjectDependencyFence,
  physicalPreparationProtection,
  projectDependencyFailureCode,
  projectReceiptMaxBytes,
  projectReceiptMaxEntries,
  readProjectDependencyReceipt,
  serializeProjectDependencyTransaction,
} from "./project-dependency-preparation.mjs";

const entry = { sha256: hash("entry"), executable: false };
const donor = { id: "base", digest: "a".repeat(64) };
const example = {
  schemaVersion: 1,
  root: "/project",
  donor,
  inputs: { "package.json": entry },
  entries: { "node_modules/example": entry },
  preparedAt: "2026-01-01T00:00:00.000Z",
  preparationId: "fixture",
  generation: 1,
};

async function directory(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "native-receipt-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test("only the installed server's exact virtual root maps to a physical protection fence", async (t) => {
  const root = await directory(t);
  const resources = path.join(root, "Contents", "Resources");
  await fs.mkdir(resources, { recursive: true });
  const archive = path.join(resources, "app.asar");
  await fs.writeFile(archive, "physical archive fixture");
  const exact = path.join(archive, "node_modules", "@getpaseo", "server", "dist", "server");
  assert.equal(await physicalPreparationProtection(exact, resources), resources);
  assert.equal(await physicalPreparationProtection(exact + path.sep, resources), resources);
  assert.equal(await physicalPreparationProtection(archive, resources), archive);
  assert.equal(await physicalPreparationProtection(root, resources), root);
  for (const unknown of [
    exact + path.sep + "other",
    path.join(archive, "dist"),
    exact + path.sep + path.sep,
    exact.replace("app.asar/", "app.asar/./"),
  ])
    await assert.rejects(physicalPreparationProtection(unknown, resources), { code: "ENOTDIR" });
  await assert.rejects(physicalPreparationProtection(exact), { code: "ENOTDIR" });

  const aliased = path.join(root, "all-resources-alias");
  await fs.symlink(resources, aliased);
  await assert.rejects(
    physicalPreparationProtection(exact.replace(resources, aliased), aliased),
    /not physical/,
  );
  await fs.unlink(archive);
  await assert.rejects(physicalPreparationProtection(exact, resources), { code: "ENOENT" });
  await fs.mkdir(archive);
  await assert.rejects(physicalPreparationProtection(exact, resources), /not physical/);
  assert.equal(
    projectDependencyFailureCode(new Error("Dependency protection path unavailable"), "context"),
    "protected_path_unavailable",
  );
});

test("classifies worker diagnostics without disclosing paths or raw output", async (t) => {
  assert.equal(
    projectDependencyFailureCode(
      Object.assign(new Error("internal build-path detail"), {
        code: "UNVERIFIED_PREPARATION_BUILD",
      }),
      "inputs",
    ),
    "preparation_build_unverified",
  );
  assert.equal(
    projectDependencyFailureCode(new Error("Task overlaps protected host data"), "context"),
    "task_path",
  );
  assert.equal(
    projectDependencyFailureCode(
      new Error("Dependency inputs changed; explicitly allow a necessary clean install"),
      "reuse",
    ),
    "inputs_changed",
  );
  assert.equal(
    projectDependencyFailureCode(
      new Error("Release contents changed after validation: secret"),
      "reuse",
    ),
    "donor_invalid",
  );
  assert.equal(
    projectDependencyFailureCode(new Error("Insufficient dependency clone disk reserve"), "reuse"),
    "disk_reserve",
  );
  assert.equal(
    projectDependencyFailureCode(new Error("Unexpected dependency data: secret"), "prior-tree"),
    "prior_tree",
  );
  assert.equal(
    projectDependencyFailureCode(new Error("Unknown message with identifier secret"), "publish"),
    "receipt_publish",
  );

  const root = await directory(t);
  const input = path.join(root, "do-not-disclose-this-path.json");
  const child = fork(new URL("./project-dependency-preparation.mjs", import.meta.url), [input], {
    silent: true,
  });
  const messages = [];
  let stderr = "";
  child.on("message", (message) => messages.push(message));
  child.stderr.on("data", (bytes) => {
    stderr += bytes;
  });
  const [code] = await once(child, "close");
  assert.equal(code, 1);
  assert.deepEqual(messages, [{ type: "dependency-failure", code: "task_path", stage: "context" }]);
  assert.equal(stderr, "");
});

test("reads and fingerprints private v1 receipts beyond the old native and generated-output limits", async (t) => {
  const root = await directory(t);
  const file = path.join(root, ".managed-dependencies.json");
  const entries = Object.fromEntries(
    Array.from({ length: 112_000 }, (_, index) => [
      `node_modules/example-${index}/${"nested-directory/".repeat(5)}index.js`,
      entry,
    ]),
  );
  const { receiptText, anchorText } = serializeProjectDependencyTransaction(
    {},
    { ...example, entries },
  );
  assert(Buffer.byteLength(receiptText) > 16 * 1024 ** 2);
  assert(Buffer.byteLength(anchorText) <= projectReceiptMaxBytes);
  await atomicText(file, receiptText);
  const original = await readProjectDependencyReceipt(file);
  assert.equal(original.sha256, hash(receiptText));
  assert.equal(Object.keys(original.value.entries).length, 112_000);
  await atomicText(file, receiptText.replace("fixture", "changed"));
  const replacement = await readProjectDependencyReceipt(file);
  assert.notEqual(replacement.sha256, original.sha256);
  assert.notEqual(replacement.ino, original.ino);
});

test("accepts the byte boundary and refuses a one-byte overflow before cloning or loading", async (t) => {
  const f = await project(t);
  const file = path.join(f.root, ".managed-dependencies.json");
  const { anchorText } = serializeProjectDependencyTransaction({ note: "" }, example);
  const allowedLength = projectReceiptMaxBytes - Buffer.byteLength(anchorText);
  const atLimit = serializeProjectDependencyTransaction(
    { note: "x".repeat(allowedLength) },
    example,
  );
  assert.equal(Buffer.byteLength(atLimit.anchorText), projectReceiptMaxBytes);
  await assert.rejects(
    prepareDependencies({
      source: f.root,
      ...f.context.recipe,
      beforeClone: () =>
        serializeProjectDependencyTransaction({ note: "x".repeat(allowedLength + 1) }, example),
      clone: async () => assert.fail("The byte limit must reject before cloning"),
    }),
    /retry anchor exceeds its byte budget/,
  );
  const handle = await fs.open(file, "wx", 0o600);
  await handle.truncate(projectReceiptMaxBytes + 1);
  await handle.close();
  await assert.rejects(readProjectDependencyReceipt(file), /Invalid preparation transaction/);
});

for (const change of ["growth", "same-inode rewrite", "replacement"]) {
  test(`rejects ${change} during the bounded read`, async (t) => {
    const root = await directory(t);
    const file = path.join(root, "receipt.json");
    const { receiptText } = serializeProjectDependencyTransaction({}, example);
    await atomicText(file, receiptText);
    const open = fs.open.bind(fs);
    t.mock.method(fs, "open", async (...args) => {
      const handle = await open(...args);
      if (args[0] !== file) return handle;
      if (change === "same-inode rewrite") {
        const stat = handle.stat.bind(handle);
        let snapshotCount = 0;
        handle.stat = async () => {
          const result = await stat();
          // Mutate after the final descriptor snapshot, before lstat of the name.
          if (++snapshotCount === 2)
            await fs.writeFile(file, receiptText.replace("fixture", "changed"));
          return result;
        };
        return handle;
      }
      const read = handle.read.bind(handle);
      handle.read = async (...readArgs) => {
        const result = await read(...readArgs);
        if (change === "growth") {
          await fs.appendFile(file, " ");
        } else {
          const replacement = path.join(root, "replacement.json");
          await fs.writeFile(replacement, receiptText.replace("fixture", "changed"), {
            mode: 0o600,
          });
          await fs.rename(replacement, file);
        }
        return result;
      };
      return handle;
    });
    await assert.rejects(readProjectDependencyReceipt(file), /changed during read/);
  });
}

async function project(t, { nested = false } = {}) {
  const base = await directory(t);
  const root = path.join(base, "worktree");
  const releases = path.join(base, "releases");
  const donorRoot = path.join(releases, donor.id);
  const contextFile = path.join(base, "context.json");
  await fs.mkdir(root);
  await fs.mkdir(path.join(donorRoot, "node_modules"), { recursive: true });
  for (const item of ["package.json", "package-lock.json"]) {
    await fs.writeFile(path.join(root, item), "{}");
    await fs.writeFile(path.join(donorRoot, item), "{}");
  }
  if (nested) {
    for (const baseRoot of [root, donorRoot]) {
      await fs.mkdir(path.join(baseRoot, "packages/app"), { recursive: true });
      await fs.writeFile(path.join(baseRoot, "packages/app/package.json"), "{}");
    }
    await fs.mkdir(path.join(donorRoot, "packages/app/node_modules"), { recursive: true });
    await fs.writeFile(path.join(donorRoot, "packages/app/node_modules/sealed"), "nested");
  }
  const git = (...args) => execFileSync("git", args, { cwd: root }).toString().trim();
  git("init", "-q");
  git("add", ".");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "fixture",
  );
  await fs.writeFile(path.join(donorRoot, "node_modules", "example"), "example");
  const manifest = {
    schemaVersion: 1,
    id: donor.id,
    sourceRevision: git("rev-parse", "HEAD"),
    stateCompatibility: "preserve",
    entries: await scanRelease(donorRoot),
  };
  await atomicJson(path.join(donorRoot, "release.json"), manifest);
  const stat = await fs.stat(root);
  const context = {
    preparation: {
      root,
      rootDev: stat.dev,
      rootIno: stat.ino,
      sourceRoot: base,
      preparationId: "59492fe8-299e-4b72-baa1-f537bdc9a941",
      writerState: "closed",
      generation: 1,
    },
    recipe: { releases, donor: { id: donor.id, digest: manifestDigest(manifest) } },
    protectedRoots: [releases],
  };
  await atomicJson(contextFile, context);
  return { root, releases, donorRoot, manifest, context, contextFile };
}

test("rejects a dependency table above the entry budget before opening a CoW writer", async (t) => {
  const f = await project(t);
  const entries = Object.assign(
    {},
    f.manifest.entries,
    Object.fromEntries(
      Array.from({ length: projectReceiptMaxEntries }, (_, i) => [
        `node_modules/over-limit-${i}`,
        entry,
      ]),
    ),
  );
  await assert.rejects(
    prepareDependencies({
      source: f.root,
      ...f.context.recipe,
      verify: async () => ({ root: f.donorRoot, manifest: { ...f.manifest, entries } }),
      beforeClone: (result, inputs) =>
        serializeProjectDependencyTransaction(f.context, {
          ...example,
          inputs,
          entries: result.entries,
        }),
      clone: async () => assert.fail("The entry limit must reject before cloning"),
    }),
    /exceeds its entry budget/,
  );
});

test("a v1 anchor restores only the same generation after exact donor and tree verification", async (t) => {
  const f = await project(t);
  const receiptFile = path.join(f.root, ".managed-dependencies.json");
  await prepareProjectDependencies(f.contextFile);
  const prepared = await readProjectDependencyReceipt(receiptFile);
  assert.equal(prepared.value.generation, 1);
  await fs.unlink(receiptFile);
  await prepareProjectDependencies(f.contextFile);
  assert.equal((await readProjectDependencyReceipt(receiptFile)).sha256, prepared.sha256);
  await fs.writeFile(path.join(f.donorRoot, "node_modules", "example"), "altered");
  await assert.rejects(prepareProjectDependencies(f.contextFile), /Release contents changed/);
  await fs.writeFile(path.join(f.donorRoot, "node_modules", "example"), "example");
  await atomicJson(f.contextFile, {
    ...f.context,
    preparation: { ...f.context.preparation, generation: 2 },
  });
  await assert.rejects(
    prepareProjectDependencies(f.contextFile),
    /retry context changed|fence inode was not enrolled/,
  );
  assert.equal((await readProjectDependencyReceipt(receiptFile)).sha256, prepared.sha256);
});

test(
  "registered kernel admission resumes its exact retained quarantine and publishes the original generation",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const f = await project(t);
    const issued = await fs.readFile(f.contextFile);
    const inputs = await dependencyInputs(f.root);
    const binding = {
      id: f.context.preparation.preparationId,
      generation: 1,
      contextDigest: hash(Buffer.concat([issued, Buffer.from("\0" + JSON.stringify(inputs))])),
      donorDigest: f.context.recipe.donor.digest,
    };
    const registry = path.join(path.dirname(f.contextFile), "owned-scratch-v1");
    const options = {
      root: f.root,
      registry,
      binding,
      donor: { root: f.donorRoot, digest: binding.donorDigest },
      entries: { "node_modules/example": f.manifest.entries["node_modules/example"] },
      previousWriterClosed: true,
    };
    const first = await openProjectDependencyStage(options);
    await fs.mkdir(path.join(first.scratch, "node_modules"));
    await fs.writeFile(path.join(first.scratch, "node_modules/example"), "example");
    await assert.rejects(
      openProjectDependencyStage({
        ...options,
        active: async (candidate) => candidate !== first.scratch,
      }),
      /in use/,
    );
    await prepareProjectDependencies(f.contextFile);
    const receipt = await readProjectDependencyReceipt(
      path.join(f.root, ".managed-dependencies.json"),
    );
    assert.equal(receipt.value.generation, 1);
    assert.equal(receipt.value.preparationId, binding.id);
    await assert.rejects(fs.lstat(path.join(registry, binding.id + ".reclaim.lock")), {
      code: "ENOENT",
    });
  },
);

test(
  "a real canceled clone leaves owned scratch only and the next exact invocation resumes",
  {
    skip: process.platform !== "darwin",
  },
  async (t) => {
    const f = await project(t);
    const controller = new AbortController();
    await assert.rejects(
      prepareProjectDependencies(f.contextFile, {
        signal: controller.signal,
        onWriter: async (state) => {
          if (state === "closed") controller.abort(Error("Exact test interruption"));
        },
      }),
      /Exact test interruption/,
    );
    await assert.rejects(fs.lstat(path.join(f.root, "node_modules")), { code: "ENOENT" });
    await assert.rejects(fs.lstat(path.join(f.root, ".managed-dependencies.json")), {
      code: "ENOENT",
    });
    const scratch = path.join(
      f.root,
      ".lab",
      `dependency-scratch-${f.context.preparation.preparationId}`,
    );
    assert.equal(
      await fs.readFile(path.join(scratch, "node_modules", "example"), "utf8"),
      "example",
    );
    await prepareProjectDependencies(f.contextFile);
    assert.equal(
      await fs.readFile(path.join(f.root, "node_modules", "example"), "utf8"),
      "example",
    );
    const ready = await readProjectDependencyReceipt(
      path.join(f.root, ".managed-dependencies.json"),
    );
    assert.equal(ready.value.preparationId, f.context.preparation.preparationId);
  },
);

test("an old unowned in-place partial tree is not adopted or reclaimed", async (t) => {
  const f = await project(t);
  const existing = path.join(f.root, "node_modules", "unknown");
  await fs.mkdir(path.dirname(existing));
  await fs.writeFile(existing, "unowned");
  await assert.rejects(
    prepareProjectDependencies(f.contextFile),
    /Existing dependencies need review/,
  );
  assert.equal(await fs.readFile(existing, "utf8"), "unowned");
  await assert.rejects(fs.lstat(path.join(f.root, ".lab")), { code: "ENOENT" });
});

test(
  "hard-dead disposable worker resumes only after exact kernel ownership closes",
  { skip: process.platform !== "darwin" },
  async (t) => {
    for (const hardDeathAfter of ["starting", "closed"]) {
      const f = await project(t);
      const source = path.join(f.root, "uncommitted-user-work.txt");
      await fs.writeFile(source, "preserve this uncommitted source");
      const wrapper = path.join(path.dirname(f.contextFile), "disposable-crash-worker.mjs");
      const importer = new URL("./project-dependency-preparation.mjs", import.meta.url).href;
      await fs.writeFile(
        wrapper,
        `import { prepareProjectDependencies } from ${JSON.stringify(importer)};
await prepareProjectDependencies(process.argv[2], {
  async onWriter(state) {
    if (state !== process.argv[3]) return;
    process.send({type:"crash-boundary", state});
    // Block the real prepare promise at the chosen boundary long enough for
    // the test parent to deliver SIGKILL; no test hook is exposed in production.
    await new Promise(() => { setInterval(() => {}, 1000); });
  },
});\n`,
        { mode: 0o600 },
      );
      const child = fork(wrapper, [f.contextFile, hardDeathAfter], {
        stdio: ["ignore", "ignore", "inherit", "ipc"],
      });
      const gone = once(child, "exit");
      try {
        const [notice] = await once(child, "message", { signal: AbortSignal.timeout(12_000) });
        assert.deepEqual(notice, { type: "crash-boundary", state: hardDeathAfter });
        await assert.rejects(probeProjectDependencyFence(f.contextFile), {
          code: "KERNEL_WRITER_BUSY",
        });
        assert.equal(child.kill("SIGKILL"), true);
        assert.deepEqual(await gone, [null, "SIGKILL"]);
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await gone;
      }

      const id = f.context.preparation.preparationId;
      const scratch = path.join(f.root, ".lab", `dependency-scratch-${id}`);
      const owner = path.join(path.dirname(f.contextFile), "owned-scratch-v1", id + ".json");
      const lock = path.join(f.root, ".managed-dependency-setup.lock");
      const physical = await fs.lstat(lock);
      assert.ok(physical.size > 0);
      const external = path.join(path.dirname(f.contextFile), "writer-kernel-v1", id + ".json");
      assert.equal(JSON.parse(await fs.readFile(external, "utf8")).ino, physical.ino);
      assert.equal(JSON.parse(await fs.readFile(owner, "utf8")).scratch, scratch);
      if (hardDeathAfter === "starting") {
        await assert.rejects(fs.lstat(path.join(scratch, "node_modules", "example")), {
          code: "ENOENT",
        });
      } else {
        assert.equal(
          await fs.readFile(path.join(scratch, "node_modules", "example"), "utf8"),
          "example",
        );
      }
      await probeProjectDependencyFence(f.contextFile);
      assert.equal((await fs.lstat(lock)).ino, physical.ino);
      await assert.rejects(fs.lstat(path.join(f.root, "node_modules")), { code: "ENOENT" });
      let continueWorker;
      const held = new Promise((resolve) => {
        continueWorker = resolve;
      });
      let started;
      const hasStarted = new Promise((resolve) => {
        started = resolve;
      });
      const resumed = prepareProjectDependencies(f.contextFile, {
        async onWriter(state) {
          if (state === "starting") {
            started();
            await held;
          }
        },
      });
      try {
        await hasStarted;
        await assert.rejects(prepareProjectDependencies(f.contextFile), {
          code: "KERNEL_WRITER_BUSY",
        });
      } finally {
        continueWorker();
      }
      await resumed;
      assert.equal(await fs.readFile(source, "utf8"), "preserve this uncommitted source");
      const ready = await readProjectDependencyReceipt(
        path.join(f.root, ".managed-dependencies.json"),
      );
      assert.equal(ready.value.preparationId, id);
      await assert.rejects(fs.lstat(lock), { code: "ENOENT" });
    }
  },
);

test(
  "legacy zero-byte fence is never modified or converted",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const f = await project(t);
    const lock = path.join(f.root, ".managed-dependency-setup.lock");
    await fs.writeFile(lock, "", { mode: 0o600 });
    const old = await fs.lstat(lock);
    await assert.rejects(probeProjectDependencyFence(f.contextFile), { code: "EEXIST" });
    await assert.rejects(prepareProjectDependencies(f.contextFile), { code: "EEXIST" });
    const current = await fs.lstat(lock);
    assert.equal(current.ino, old.ino);
    assert.equal(current.size, 0);
  },
);

for (const fullyMoved of [false, true])
  test(
    `hard death during publication reopens only all-promoted exact metadata (fully moved=${fullyMoved})`,
    {
      skip: process.platform !== "darwin",
    },
    async (t) => {
      const f = await project(t, { nested: true });
      const wrapper = path.join(path.dirname(f.contextFile), "disposable-publish-crash.mjs");
      const importer = new URL("./project-dependency-preparation.mjs", import.meta.url).href;
      await fs.writeFile(
        wrapper,
        `
import {prepareProjectDependencies} from ${JSON.stringify(importer)};
let closed=0;
await prepareProjectDependencies(process.argv[2],{async onWriter(state){
  if(state==="closed" && ++closed===${fullyMoved ? 3 : 2}){
    process.send("first published");
    await new Promise(()=>{setInterval(()=>{},1000);});
  }
}});
`,
        { mode: 0o600 },
      );
      const child = fork(wrapper, [f.contextFile], {
        stdio: ["ignore", "ignore", "inherit", "ipc"],
      });
      const gone = once(child, "exit");
      try {
        const [notice] = await once(child, "message", { signal: AbortSignal.timeout(12_000) });
        assert.equal(notice, "first published");
        child.kill("SIGKILL");
        assert.deepEqual(await gone, [null, "SIGKILL"]);
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await gone;
      }
      await assert.rejects(fs.lstat(path.join(f.root, ".managed-dependencies.json")), {
        code: "ENOENT",
      });
      if (fullyMoved) {
        await probeProjectDependencyFence(f.contextFile);
        await prepareProjectDependencies(f.contextFile);
        assert.equal(
          await fs.readFile(path.join(f.root, "packages/app/node_modules/sealed"), "utf8"),
          "nested",
        );
        assert.equal(
          (await readProjectDependencyReceipt(path.join(f.root, ".managed-dependencies.json")))
            .value.preparationId,
          f.context.preparation.preparationId,
        );
      } else {
        await assert.rejects(probeProjectDependencyFence(f.contextFile));
        await assert.rejects(
          prepareProjectDependencies(f.contextFile),
          /Interrupted dependency publication/,
        );
        await assert.rejects(fs.lstat(path.join(f.root, "packages/app/node_modules")), {
          code: "ENOENT",
        });
        await assert.rejects(fs.lstat(path.join(f.root, ".managed-dependencies.json")), {
          code: "ENOENT",
        });
      }
      assert.equal(await fs.readFile(path.join(f.root, "node_modules/example"), "utf8"), "example");
    },
  );

async function failedScratchInventoryFixture(t) {
  const f = await project(t);
  f.context.preparation.state = "issued";
  await atomicJson(f.contextFile, f.context);
  const controller = new AbortController();
  await assert.rejects(
    prepareProjectDependencies(f.contextFile, {
      signal: controller.signal,
      onWriter: async (state) => {
        if (state === "closed") controller.abort(Error("Inventory fixture interruption"));
      },
    }),
    /Inventory fixture interruption/,
  );
  return {
    ...f,
    scratch: path.join(f.root, ".lab", `dependency-scratch-${f.context.preparation.preparationId}`),
  };
}
test(
  "failed scratch inventory verifies original owner after subsequent source metadata changes",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const f = await failedScratchInventoryFixture(t);
    await fs.writeFile(path.join(f.root, "package.json"), '{"version":"2.0.0"}');
    await verifyFailedProjectDependencyScratch(f.contextFile, f.context.preparation);
    assert.equal(
      await fs.readFile(path.join(f.scratch, "node_modules/example"), "utf8"),
      "example",
    );
    await assert.rejects(fs.stat(path.join(f.root, ".managed-dependency-setup.lock")), {
      code: "ENOENT",
    });
    await assert.rejects(fs.stat(path.join(f.root, ".managed-dependencies.json")), {
      code: "ENOENT",
    });
  },
);
for (const change of ["context", "writer", "fence", "owner", "payload", "unknown", "publication"]) {
  test(
    `failed scratch inventory preserves ${change} mismatch`,
    { skip: process.platform !== "darwin" },
    async (t) => {
      const f = await failedScratchInventoryFixture(t);
      const expected = { ...f.context.preparation };
      if (change === "context") expected.generation++;
      if (change === "writer") expected.writerState = "unknown";
      if (change === "fence") {
        const file = path.join(
          f.root,
          ".lab/dependency-writer-fences-v1",
          expected.preparationId + ".json",
        );
        const value = JSON.parse(await fs.readFile(file, "utf8"));
        value.binding.contextDigest = "0".repeat(64);
        await fs.writeFile(file, JSON.stringify(value));
      }
      if (change === "owner") {
        const file = path.join(
          path.dirname(f.contextFile),
          "owned-scratch-v1",
          expected.preparationId + ".json",
        );
        const value = JSON.parse(await fs.readFile(file, "utf8"));
        value.binding.generation++;
        await fs.writeFile(file, JSON.stringify(value));
      }
      if (change === "payload")
        await fs.writeFile(path.join(f.scratch, "node_modules/example"), "changed");
      if (change === "unknown") await fs.writeFile(path.join(f.scratch, "keep.txt"), "user data");
      if (change === "publication")
        await fs.writeFile(path.join(f.root, ".lab/project-dependency-preparation.json"), "{}");
      await assert.rejects(verifyFailedProjectDependencyScratch(f.contextFile, expected));
      assert.ok(await fs.stat(f.scratch));
    },
  );
}
