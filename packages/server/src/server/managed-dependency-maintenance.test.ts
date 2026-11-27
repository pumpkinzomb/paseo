import { expect, it, vi } from "vitest";
import { reclaimManagedDependencies } from "./managed-dependency-maintenance.js";
import { createUpdateQuiescence, UpdateAdmissionFence } from "./update-quiescence.js";

const input = {
  daemonIdentity: "daemon",
  registryId: "a".repeat(64),
  evidence: {
    sourceRevision: "b".repeat(40),
    releaseDigest: "c".repeat(64),
  },
};
function fixture() {
  const fence = new UpdateAdmissionFence();
  const options = {
    identity: () => "daemon",
    fence,
    runtimes: () => [],
    missingIngressCoverage: () => [] as string[],
    blockers: () => [] as string[],
    stop: vi.fn(async () => {}),
  };
  const quiescence = createUpdateQuiescence(options);
  const commitSync = vi.fn(() => {
    expect(fence.enter()).toBeNull();
    return { transactionId: "retirement" };
  });
  const purge = vi.fn(async () => {
    const leave = fence.enter();
    expect(leave).not.toBeNull();
    leave?.();
  });
  const prepare = vi.fn(async () => ({
    root: "/managed/worktree",
    commitSync,
    purge,
    abortSync: vi.fn(),
  }));
  const deps = {
    daemonIdentity: "daemon",
    registry: "/private/registry",
    prepare,
    quiescence,
    assertNoTerminals: vi.fn(() => {}),
    onPurgeError: vi.fn(),
  };
  return { fence, options, quiescence, commitSync, purge, prepare, deps };
}
it("preflights before fencing and detaches synchronously, releases before purge", async () => {
  const f = fixture();
  expect(await reclaimManagedDependencies(input, f.deps)).toEqual({
    detached: true,
    transactionId: "retirement",
    root: "/managed/worktree",
    purgePending: true,
  });
  expect(f.commitSync).toHaveBeenCalledTimes(1);
  expect(f.purge).toHaveBeenCalledTimes(1);
  expect(f.options.stop).not.toHaveBeenCalled();
});
it("rejects caller paths and mismatched daemon before touching registered artifacts", async () => {
  const f = fixture();
  await expect(
    reclaimManagedDependencies({ ...input, registryId: "../../elsewhere" }, f.deps),
  ).rejects.toThrow();
  await expect(
    reclaimManagedDependencies({ ...input, daemonIdentity: "old" }, f.deps),
  ).rejects.toThrow();
  expect(f.prepare).not.toHaveBeenCalled();
});
it("rejects retained terminals and rechecks immediately before detach", async () => {
  const f = fixture();
  f.deps.assertNoTerminals
    .mockImplementationOnce(() => {})
    .mockImplementationOnce(() => {
      throw new Error("terminal");
    });
  await expect(reclaimManagedDependencies(input, f.deps)).rejects.toThrow("terminal");
  expect(f.commitSync).not.toHaveBeenCalled();
  expect(f.purge).not.toHaveBeenCalled();
  const leave = f.fence.enter();
  expect(leave).not.toBeNull();
  leave?.();
});
it("cannot overlap an existing renderer update", async () => {
  const f = fixture();
  const ticket = await f.quiescence.prepare({
    mode: "renderer",
    daemonIdentity: "daemon",
    candidateDigest: "d".repeat(64),
  });
  await expect(reclaimManagedDependencies(input, f.deps)).rejects.toThrow("already pending");
  expect(f.commitSync).not.toHaveBeenCalled();
  f.quiescence.abort(ticket);
});
it("does not detach when final lease is invalidated", async () => {
  const f = fixture();
  f.deps.assertNoTerminals.mockImplementationOnce(() => {
    f.fence.invalidate();
  });
  const original = f.quiescence.commit;
  f.quiescence.commit = async (ticket) => {
    const result = await original(ticket);
    f.fence.interrupt();
    return result;
  };
  await expect(reclaimManagedDependencies(input, f.deps)).rejects.toThrow("Stale");
  expect(f.commitSync).not.toHaveBeenCalled();
});
it("failed detach releases admission but never schedules purge", async () => {
  const f = fixture();
  f.commitSync.mockImplementation(() => {
    throw new Error("rolled back");
  });
  await expect(reclaimManagedDependencies(input, f.deps)).rejects.toThrow("rolled back");
  expect(f.purge).not.toHaveBeenCalled();
  const leave = f.fence.enter();
  expect(leave).not.toBeNull();
  leave?.();
});
it("reports asynchronous purge failure without misreporting detach failure", async () => {
  const f = fixture();
  f.purge.mockRejectedValue(new Error("disk busy"));
  expect((await reclaimManagedDependencies(input, f.deps)).detached).toBe(true);
  await Promise.resolve();
  expect(f.deps.onPurgeError).toHaveBeenCalled();
});

it("releases the setup lock if a competing update prevents lease acquisition", async () => {
  const f = fixture();
  const abortSync = vi.fn();
  f.prepare.mockResolvedValue({
    root: "/managed/worktree",
    commitSync: f.commitSync,
    purge: f.purge,
    abortSync,
  });
  const ticket = await f.quiescence.prepare({
    mode: "renderer",
    daemonIdentity: "daemon",
    candidateDigest: "d".repeat(64),
  });
  await expect(reclaimManagedDependencies(input, f.deps)).rejects.toThrow("already pending");
  expect(abortSync).toHaveBeenCalledTimes(1);
  expect(f.commitSync).not.toHaveBeenCalled();
  f.quiescence.abort(ticket);
});

it("receipt verifier requires a configured canonical helper and strict successful bounded output", async () => {
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const { inspectManagedReceiptWithHelper } = await import("./managed-dependency-maintenance.js");
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "managed-receipt-port-")));
  try {
    const helper = path.join(dir, "prepare-managed-worktree.mjs");
    const sibling = path.join(dir, "managed-worktree-retirement.mjs");
    await fs.writeFile(helper, "// trusted configured helper");
    const env = {
      ...process.env,
      PASEO_WORKTREE_SETUP_HELPER: helper,
      PASEO_MANAGED_DEPENDENCY_REGISTRY: path.join(dir, "managed-worktrees"),
    };
    await expect(inspectManagedReceiptWithHelper(dir, {})).rejects.toThrow("unavailable");
    await fs.writeFile(
      sibling,
      `console.log(JSON.stringify({root:process.argv[4],fingerprint:'a'.repeat(64)}))`,
    );
    await expect(inspectManagedReceiptWithHelper(dir, env)).resolves.toBe("a".repeat(64));
    await fs.writeFile(
      sibling,
      `console.log(JSON.stringify({root:process.argv[4],fingerprint:'a'.repeat(64),extra:true}))`,
    );
    await expect(inspectManagedReceiptWithHelper(dir, env)).rejects.toThrow();
    await fs.writeFile(
      sibling,
      `console.log(JSON.stringify({root:'/another',fingerprint:'a'.repeat(64)}))`,
    );
    await expect(inspectManagedReceiptWithHelper(dir, env)).rejects.toThrow("another root");
    await fs.writeFile(
      sibling,
      `console.log(JSON.stringify({root:process.argv[4],fingerprint:'a'.repeat(64)}));process.exit(2)`,
    );
    await expect(inspectManagedReceiptWithHelper(dir, env)).rejects.toThrow();
    await fs.writeFile(sibling, `console.log('x'.repeat(8192))`);
    await expect(inspectManagedReceiptWithHelper(dir, env)).rejects.toThrow();
    const alias = path.join(dir, "alias.mjs");
    await fs.symlink(helper, alias);
    await expect(
      inspectManagedReceiptWithHelper(dir, { ...env, PASEO_WORKTREE_SETUP_HELPER: alias }),
    ).rejects.toThrow("Invalid trusted");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it("accounting projection distinguishes real zero from unavailable and invalidates cache on host configuration change", async () => {
  const fs = await import("node:fs/promises"),
    os = await import("node:os"),
    path = await import("node:path");
  const { readManagedCleanupAccounting } = await import("./managed-dependency-maintenance.js");
  const dir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "cleanup-accounting-port-")),
  );
  try {
    const helper = path.join(dir, "prepare-managed-worktree.mjs"),
      sibling = path.join(dir, "managed-worktree-retirement.mjs");
    await fs.writeFile(helper, "// configured helper");
    await fs.writeFile(path.join(dir, "config.json"), "{}", { mode: 0o600 });
    const env = {
      ...process.env,
      PASEO_WORKTREE_SETUP_HELPER: helper,
      PASEO_MANAGED_DEPENDENCY_REGISTRY: path.join(dir, "managed-worktrees"),
    };
    await fs.writeFile(
      sibling,
      `console.log(JSON.stringify({state:'purged',logicalBytes:10,reclaimedRoots:1}))`,
    );
    expect(readManagedCleanupAccounting(dir, env).state).toBe("unavailable");
    await vi.waitFor(() => expect(readManagedCleanupAccounting(dir, env).logicalBytes).toBe(10));
    await fs.writeFile(path.join(dir, "config.json"), '{"changed":true}');
    await fs.writeFile(
      sibling,
      `console.log(JSON.stringify({state:'purged',logicalBytes:0,reclaimedRoots:0}))`,
    );
    expect(readManagedCleanupAccounting(dir, env).logicalBytes).toBe(10);
    await vi.waitFor(() => expect(readManagedCleanupAccounting(dir, env).logicalBytes).toBe(0), {
      timeout: 6500,
    });
    expect(await readManagedCleanupAccounting(dir, {})).toEqual({
      state: "unavailable",
      reason: "Managed cleanup accounting context is unavailable",
    });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}, 10000);

it("cold accounting demand returns immediately, deduplicates and bounds workers and pending roots", async () => {
  const { createManagedCleanupAccountingProjection } =
    await import("./managed-dependency-maintenance.js");
  let release!: () => void,
    active = 0,
    max = 0;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const load = vi.fn(async () => {
    active++;
    max = Math.max(max, active);
    await gate;
    active--;
    return { state: "purged" as const, logicalBytes: 10 };
  });
  const project = createManagedCleanupAccountingProjection({ token: () => "binding", load });
  const read = (root: string) =>
    project(root, {
      PASEO_WORKTREE_SETUP_HELPER: "/helper",
      PASEO_MANAGED_DEPENDENCY_REGISTRY: "/registry",
    });
  for (let i = 0; i < 40; i++) expect(read(`root-${i}`)).toMatchObject({ state: "unavailable" });
  for (let i = 0; i < 20; i++) expect(read("root-0")).not.toBeInstanceOf(Promise);
  await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
  expect(read("root-39").reason).toContain("queue is full");
  release();
  await vi.waitFor(() => expect(read("root-33").state).toBe("purged"));
  expect(max).toBe(2);
  expect(load).toHaveBeenCalledTimes(34);
});

it("accounting failures are negatively cached until demand after TTL", async () => {
  const { createManagedCleanupAccountingProjection } =
    await import("./managed-dependency-maintenance.js");
  let clock = 0;
  const load = vi.fn(async () => {
    throw Error("helper unavailable");
  });
  const project = createManagedCleanupAccountingProjection({
    now: () => clock,
    token: () => "binding",
    load,
  });
  const read = (root: string) =>
    project(root, {
      PASEO_WORKTREE_SETUP_HELPER: "/helper",
      PASEO_MANAGED_DEPENDENCY_REGISTRY: "/registry",
    });
  read("root");
  await vi.waitFor(() => expect(read("root").reason).toBe("helper unavailable"));
  for (let i = 0; i < 20; i++) read("root");
  clock = 4999;
  read("root");
  expect(load).toHaveBeenCalledTimes(1);
  clock = 5001;
  read("root");
  await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
});

it("a changed configuration discards stale inflight accounting publication", async () => {
  const { createManagedCleanupAccountingProjection } =
    await import("./managed-dependency-maintenance.js");
  let binding = "old",
    clock = 0;
  const resolves: Array<(value: { state: "purged"; logicalBytes: number }) => void> = [];
  const load = vi.fn(
    () =>
      new Promise<{ state: "purged"; logicalBytes: number }>((resolve) => resolves.push(resolve)),
  );
  const project = createManagedCleanupAccountingProjection({
    now: () => clock,
    token: () => binding,
    load,
  });
  const read = (root: string) =>
    project(root, {
      PASEO_WORKTREE_SETUP_HELPER: "/helper",
      PASEO_MANAGED_DEPENDENCY_REGISTRY: "/registry",
    });
  read("root");
  await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));
  binding = "new";
  resolves[0]!({ state: "purged", logicalBytes: 999 });
  await vi.waitFor(() => expect(read("root").reason).toContain("configuration changed"));
  clock = 6000;
  read("root");
  await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
  resolves[1]!({ state: "purged", logicalBytes: 0 });
  await vi.waitFor(() => expect(read("root").logicalBytes).toBe(0));
});

it("accounting cache evicts individual old entries without clearing hot results", async () => {
  const { createManagedCleanupAccountingProjection } =
    await import("./managed-dependency-maintenance.js");
  const load = vi.fn(async (_root: string, _env: NodeJS.ProcessEnv) => ({
    state: "purged" as const,
    logicalBytes: 10,
  }));
  const project = createManagedCleanupAccountingProjection({ token: () => "binding", load });
  const read = (root: string) =>
    project(root, {
      PASEO_WORKTREE_SETUP_HELPER: "/helper",
      PASEO_MANAGED_DEPENDENCY_REGISTRY: "/registry",
    });
  read("hot");
  await vi.waitFor(() => expect(read("hot").state).toBe("purged"));
  for (let i = 0; i < 130; i++) {
    read(`cold-${i}`);
    read("hot");
  }
  await vi.waitFor(() => expect(load).toHaveBeenCalledWith("cold-33", expect.anything()));
  expect(read("hot").logicalBytes).toBe(10);
  expect(load.mock.calls.filter(([root]) => root === "hot")).toHaveLength(1);
  read("cold-0");
  await vi.waitFor(() =>
    expect(load.mock.calls.filter(([root]) => root === "cold-0")).toHaveLength(2),
  );
});

it("workspace descriptor accounting projection never waits for a helper", async () => {
  const { taskAccountingProjection } = await import("./managed-dependency-maintenance.js");
  vi.stubEnv("PASEO_WORKTREE_SETUP_HELPER", "");
  vi.stubEnv("PASEO_MANAGED_DEPENDENCY_REGISTRY", "");
  try {
    const result = taskAccountingProjection({ cwd: "/fixture", workspacePurpose: "task" });
    expect(result).not.toBeInstanceOf(Promise);
    expect(result.taskCleanupAccounting?.state).toBe("unavailable");
  } finally {
    vi.unstubAllEnvs();
  }
});

it("normal queries slower than the refresh TTL still receive cached accounting immediately", async () => {
  const { createManagedCleanupAccountingProjection } =
    await import("./managed-dependency-maintenance.js");
  let clock = 0;
  const load = vi.fn(async () => ({ state: "purged" as const, logicalBytes: 10 }));
  const read = createManagedCleanupAccountingProjection({
    now: () => clock,
    token: () => "binding",
    load,
  });
  const env = {
    PASEO_WORKTREE_SETUP_HELPER: "/helper",
    PASEO_MANAGED_DEPENDENCY_REGISTRY: "/registry",
  };
  read("root", env);
  await vi.waitFor(() => expect(read("root", env).logicalBytes).toBe(10));
  clock = 10000;
  expect(read("root", env).logicalBytes).toBe(10);
  await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
});
