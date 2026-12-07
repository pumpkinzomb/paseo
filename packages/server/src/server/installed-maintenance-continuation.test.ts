import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { assertContinuationPlan, INSTALLED_MAINTENANCE_TRUST } from "./installed-maintenance-continuation.js";

it("validates the exact signed legacy finalized-control continuation, not a foreign predecessor", async () => {
  const home = await mkdtemp(join(tmpdir(), "maintenance-continuation-"));
  const serverId = "fixture-host";
  const oldRevision = "212754dfedb49d7b933aa7c63618a04fad96360d";
  const installedAsar = "6de6511857d283abaed563321a5b1e20cd59451455ef959b69700a262836bebb";
  const nextRevision = "a".repeat(40);
  const snapshot = { dev: 1, ino: 2 };
  const plan = {
    schemaVersion: 1, purpose: "installed-maintenance",
    precommit: { finalized: true, legacyFinalizedControl: true, active: snapshot, archived: snapshot,
      finalization: "b".repeat(64), previousApproval: null, control: { ...snapshot, bytes: "{}" } },
    installed: { revision: oldRevision, asarSha256: installedAsar, version: "0.19.1" },
    approval: { teamId: INSTALLED_MAINTENANCE_TRUST.teamId, bundleId: INSTALLED_MAINTENANCE_TRUST.bundleId,
      capability: { token: "c".repeat(32), oldRevision, nextRevision, nextVersion: "0.19.3",
        original: { uid: process.getuid!(), home, serverId, version: "0.19.1" } } },
    candidate: { revision: nextRevision, asarSha256: "d".repeat(64), version: "0.19.3" },
  };
  const check = (input: unknown) => {
    const bytes = JSON.stringify(input);
    return assertContinuationPlan(bytes, {
      schemaVersion: 1, purpose: "installed-maintenance", home, serverId,
      candidateToken: plan.approval.capability.token, sourceRevision: nextRevision,
      planDigest: createHash("sha256").update(bytes).digest("hex"), nonce: "a".repeat(64),
      candidateAsarSha256: plan.candidate.asarSha256, teamId: INSTALLED_MAINTENANCE_TRUST.teamId,
      publicKey: "fixture-only", owner: { pid: 1, startedAt: "fixture", executable: "/fixture" },
    });
  };
  try {
    await writeFile(join(home, "server-id"), serverId, { mode: 0o600 });
    await expect(check(plan)).resolves.toBe("completed");
    const scope = {
      interruptedToken: "2566a6eb30f6bbd96700039a76c2fb57",
      interruptedDigest: "89ab6fc3e9cdff50e0840ced65c3cfeaffcd22bcfece5940c5fb16956de1f6dd",
      reviewedRecovery: "f".repeat(64),
    };
    await expect(check({ ...plan, stranded: scope })).resolves.toEqual({ stranded: scope });
    await expect(check({ ...plan, stranded: { ...scope, interruptedDigest: "0".repeat(64) } }))
      .rejects.toThrow("Legacy finalized control continuation scope changed");
    await expect(check({ ...plan, stranded: scope,
      precommit: { ...plan.precommit, legacyFinalizedControl: undefined } }))
      .rejects.toThrow("Atomic stranded continuation requires the exact legacy finalized control proof");

    await expect(check({ ...plan, precommit: { ...plan.precommit, finalized: undefined } }))
      .rejects.toThrow("Legacy finalized control continuation scope changed");
    await expect(check({ ...plan, installed: { ...plan.installed, asarSha256: "e".repeat(64) } }))
      .rejects.toThrow("Legacy finalized control continuation scope changed");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
