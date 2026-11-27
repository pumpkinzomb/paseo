import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import {
  assertContinuationPlan,
  assertMaintenanceOwnerInvocation,
  INSTALLED_MAINTENANCE_TRUST,
  type InstalledMaintenanceMarker,
} from "./installed-maintenance-continuation.js";
import {
  installedMaintenanceMode,
  parseStrandedMaintenanceArgument,
} from "../../../desktop/src/local-update/maintenance-mode.js";

const executable = "/private/paseo fixture/candidate.app/Contents/MacOS/Paseo";
const sourceRevision = "a".repeat(40);
const candidateAsarSha256 = "b".repeat(64);
const candidateToken = "c".repeat(32);

async function fixture(
  precommit: unknown,
  stranded?: unknown,
  version?: { original: string; next: string; candidate?: string },
) {
  const home = await mkdtemp(path.join(os.tmpdir(), "continuation-kind-"));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  const serverId = "fixture-server";
  await writeFile(path.join(home, "server-id"), serverId, { mode: 0o600 });
  const plan = JSON.stringify({
    schemaVersion: 1,
    purpose: "installed-maintenance",
    ...(precommit === undefined ? {} : { precommit }),
    ...(stranded === undefined ? {} : { stranded }),
    approval: {
      teamId: INSTALLED_MAINTENANCE_TRUST.teamId,
      bundleId: INSTALLED_MAINTENANCE_TRUST.bundleId,
      capability: {
        token: candidateToken,
        nextRevision: sourceRevision,
        nextVersion: version?.next,
        original: { uid: process.getuid!(), home, serverId, version: version?.original },
      },
    },
    candidate: {
      revision: sourceRevision,
      asarSha256: candidateAsarSha256,
      version: version?.candidate ?? version?.next,
    },
  });
  const marker: InstalledMaintenanceMarker = {
    schemaVersion: 1,
    purpose: "installed-maintenance",
    home,
    serverId,
    sourceRevision,
    candidateAsarSha256,
    candidateToken,
    teamId: INSTALLED_MAINTENANCE_TRUST.teamId,
    nonce: "d".repeat(64),
    planDigest: createHash("sha256").update(plan).digest("hex"),
    owner: { pid: 123, startedAt: "fixture", executable },
    publicKey: "fixture-key",
  };
  return { plan, marker };
}

const evidence = {
  active: { dev: 1, ino: 2 },
  archived: { dev: 1, ino: 3 },
  finalization: "f".repeat(64),
  previousApproval: null,
  control: { dev: 1, ino: 4, bytes: "{}" },
};

it.skipIf(process.platform === "win32").each([
  ["completed", undefined, "completed"],
  ["abandoned precommit", evidence, "precommit"],
  ["finalized predecessor", { ...evidence, finalized: true }, "completed"],
] as const)(
  "matches desktop producer flags to the sealed child for an exact %s plan",
  async (_label, precommit, kind) => {
    const { plan, marker } = await fixture(precommit);
    const checked = await assertContinuationPlan(plan, marker);
    expect(checked).toBe(kind);
    const suffix = kind === "precommit" ? "-precommit" : "";
    const alternate = suffix ? "" : "-precommit";
    for (const operation of ["apply", "recover"]) {
      const flag = `--paseo-installed-maintenance=${operation}${suffix}:${marker.planDigest}`;
      const parsed = installedMaintenanceMode([executable, flag], {});
      expect(parsed?.operation).toBe(operation);
      if (parsed?.operation === "inspect" || !parsed) throw Error("Missing maintenance mode");
      expect(Boolean(parsed.precommit)).toBe(kind === "precommit");
      expect(() =>
        assertMaintenanceOwnerInvocation(
          `${executable} ${flag}`,
          executable,
          marker.planDigest,
          checked,
        ),
      ).not.toThrow();
      for (const args of [
        `${executable} --paseo-installed-maintenance=${operation}${alternate}:${marker.planDigest}`,
        `${executable} ${flag} --anything`,
        `${executable}.other ${flag}`,
        `${executable} ${flag.replace(marker.planDigest, "0".repeat(64))}`,
      ])
        expect(() =>
          assertMaintenanceOwnerInvocation(args, executable, marker.planDigest, checked),
        ).toThrow("invocation changed");
    }
  },
);

it.skipIf(process.platform === "win32")(
  "rejects malformed precommit evidence instead of changing the accepted owner mode",
  async () => {
    const { plan, marker } = await fixture({ active: evidence.active });
    await expect(assertContinuationPlan(plan, marker)).rejects.toThrow();
  },
);

it.skipIf(process.platform === "win32").each([false, null, "true", 1])(
  "rejects a noncanonical finalized flag (%j)",
  async (finalized) => {
    const { plan, marker } = await fixture({ ...evidence, finalized });
    await expect(assertContinuationPlan(plan, marker)).rejects.toThrow();
  },
);

it.skipIf(process.platform === "win32")(
  "does not allow finalized predecessor evidence to retain staged approval or claim stranded recovery",
  async () => {
    const scope = {
      interruptedToken: "e".repeat(32),
      interruptedDigest: "e".repeat(64),
      reviewedRecovery: "f".repeat(64),
    };
    const finalized = { ...evidence, finalized: true };
    for (const { marker, plan } of [
      await fixture({ ...finalized, previousApproval: evidence.control }),
      await fixture(finalized, scope),
    ])
      await expect(assertContinuationPlan(plan, marker)).rejects.toThrow("Finalized predecessor");
  },
);

it.skipIf(process.platform === "win32")(
  "requires exact incident scope and stranded owner invocation for a finalized recovery",
  async () => {
    const scope = {
      interruptedToken: "d3192819c69cda59579fca72ded72a66",
      interruptedDigest: "a0548a95d932eb8b58c803af9f7bcac9ef190763bb19e656d29f03202c41f081",
      reviewedRecovery: "f".repeat(64),
    };
    const versions = { original: "0.16.32", next: "0.16.33" };
    const finalized = { ...evidence, finalized: true };
    const { plan, marker } = await fixture(finalized, scope, versions);
    const kind = await assertContinuationPlan(plan, marker);
    expect(kind).toEqual({ stranded: scope });
    for (const verb of ["roll-forward-stranded", "recover-stranded"]) {
      const flag = `--paseo-installed-maintenance=${verb}:${Object.values(scope).join(":")}`;
      expect(parseStrandedMaintenanceArgument(flag)?.scope).toEqual(scope);
      expect(() =>
        assertMaintenanceOwnerInvocation(
          `${executable} ${flag}`,
          executable,
          marker.planDigest,
          kind,
        ),
      ).not.toThrow();
    }
    expect(() =>
      assertMaintenanceOwnerInvocation(
        `${executable} --paseo-installed-maintenance=recover:${marker.planDigest}`,
        executable,
        marker.planDigest,
        kind,
      ),
    ).toThrow("invocation changed");
    for (const [changedScope, changedVersions] of [
      [{ ...scope, interruptedToken: "e".repeat(32) }, versions],
      [{ ...scope, interruptedDigest: "e".repeat(64) }, versions],
      [scope, { ...versions, original: "0.16.31" }],
      [scope, { ...versions, next: "0.16.34" }],
      [scope, { ...versions, candidate: "0.16.32" }],
    ] as const) {
      const changed = await fixture(finalized, changedScope, changedVersions);
      await expect(assertContinuationPlan(changed.plan, changed.marker)).rejects.toThrow(
        "Finalized predecessor stranded continuation scope changed",
      );
    }
  },
);

it.skipIf(process.platform === "win32")(
  "never accepts a different plan that would change the allowed owner mode",
  async () => {
    const { marker, plan } = await fixture(undefined);
    const tampered = JSON.stringify({ ...JSON.parse(plan), precommit: evidence });
    await expect(assertContinuationPlan(tampered, marker)).rejects.toThrow("plan changed");
  },
);

it.skipIf(process.platform === "win32")(
  "demands the complete reviewed stranded tuple from the actual successor process",
  async () => {
    const scope = {
      interruptedToken: "e".repeat(32),
      interruptedDigest: "e".repeat(64),
      reviewedRecovery: "f".repeat(64),
    };
    const { marker, plan } = await fixture(evidence, scope);
    const kind = await assertContinuationPlan(plan, marker);
    expect(kind).toEqual({ stranded: scope });
    for (const verb of ["roll-forward-stranded", "recover-stranded"]) {
      const tuple = Object.values(scope).join(":");
      const flag = `--paseo-installed-maintenance=${verb}:${tuple}`;
      expect(parseStrandedMaintenanceArgument(flag)?.scope).toEqual(scope);
      expect(() =>
        assertMaintenanceOwnerInvocation(
          `${executable} ${flag}`,
          executable,
          marker.planDigest,
          kind,
        ),
      ).not.toThrow();
      expect(() =>
        assertMaintenanceOwnerInvocation(
          `${executable} ${flag.replace(scope.reviewedRecovery, "0".repeat(64))}`,
          executable,
          marker.planDigest,
          kind,
        ),
      ).toThrow("invocation changed");
      expect(() =>
        assertMaintenanceOwnerInvocation(
          `${executable} --paseo-installed-maintenance=recover-precommit:${marker.planDigest}`,
          executable,
          marker.planDigest,
          kind,
        ),
      ).toThrow("invocation changed");
    }
  },
);

it.skipIf(process.platform === "win32")(
  "refuses an alleged stranded tuple without precommit proof or with the same candidate",
  async () => {
    const scope = {
      interruptedToken: candidateToken,
      interruptedDigest: "e".repeat(64),
      reviewedRecovery: "f".repeat(64),
    };
    for (const precommit of [undefined, evidence]) {
      const { marker, plan } = await fixture(precommit, scope);
      await expect(assertContinuationPlan(plan, marker)).rejects.toThrow("scope changed");
    }
  },
);
