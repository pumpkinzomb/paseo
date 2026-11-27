import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { maintenancePublish, maintenanceRecord } from "./installed-maintenance.js";
import { replaceStrandedActivation } from "./stranded-activation-transfer.js";

async function fixture() {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "held-activation-")));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  const control = path.join(home, "control");
  await mkdir(control, { mode: 0o700 });
  const activation = path.join(home, ".home-activation-lease-v1");
  const prior = { token: "a".repeat(32), digest: "a".repeat(64) };
  const successor = { token: "b".repeat(32), digest: "b".repeat(64) };
  const fields = {
    schemaVersion: 1,
    purpose: "installed-maintenance",
    home,
    serverId: "same-host",
    teamId: "3S673N48Y4",
    owner: { pid: 10, executable: "/fixture", startedAt: "fixture" },
    nonce: "c".repeat(64),
    publicKey: "not a private key",
  };
  await maintenancePublish(
    activation,
    JSON.stringify({
      ...fields,
      candidateToken: prior.token,
      planDigest: prior.digest,
      sourceRevision: "a".repeat(40),
      candidateAsarSha256: "a".repeat(64),
    }),
  );
  const nextMarkerBytes = JSON.stringify({
    ...fields,
    candidateToken: successor.token,
    planDigest: successor.digest,
    sourceRevision: "b".repeat(40),
    candidateAsarSha256: "b".repeat(64),
  });
  const options: Parameters<typeof replaceStrandedActivation>[0] = {
    home,
    control,
    reviewed: "f".repeat(64),
    prior,
    successor,
    nextMarkerBytes,
    previous: await maintenanceRecord(activation),
    assertOwned: async () => {},
  };
  return { options, activation, control };
}

it.each(["before-atomic-swap", "after-atomic-swap"] as const)(
  "retains a precise activation inode and resumes same authority after %s",
  async (point) => {
    const f = await fixture();
    f.options.checkpoint = async (step) => {
      const current = await maintenanceRecord(f.activation);
      expect(current.bytes).toBe(
        step === "before-atomic-swap" ? f.options.previous.bytes : f.options.nextMarkerBytes,
      );
      if (step === point) throw Error("interrupted");
    };
    await expect(replaceStrandedActivation(f.options)).rejects.toThrow("interrupted");
    f.options.checkpoint = undefined;
    const completed = await replaceStrandedActivation(f.options);
    expect(await maintenanceRecord(f.activation)).toEqual(completed);
    expect(completed.bytes).toBe(f.options.nextMarkerBytes);
    expect(await replaceStrandedActivation(f.options)).toEqual(completed);
    expect(
      JSON.parse((await maintenanceRecord(path.join(f.control, "activation-preimage.json"))).bytes),
    ).toEqual(f.options.previous);
  },
);

it("rejects unknown successor plan or revoked owner before replacing any activation", async () => {
  const f = await fixture();
  await expect(
    replaceStrandedActivation({
      ...f.options,
      successor: { ...f.options.successor, digest: "d".repeat(64) },
    }),
  ).rejects.toThrow("successor");
  f.options.assertOwned = async () => {
    throw Error("Fence changed");
  };
  await expect(replaceStrandedActivation(f.options)).rejects.toThrow("Fence changed");
  expect(await maintenanceRecord(f.activation)).toEqual(f.options.previous);
});

it("fails closed if the activation bytes change between staged intent and atomic replacement", async () => {
  const f = await fixture();
  f.options.checkpoint = async () => {
    await writeFile(f.activation, JSON.stringify({ foreign: true }));
  };
  await expect(replaceStrandedActivation(f.options)).rejects.toThrow(
    "changed at atomic replacement",
  );
  expect(JSON.parse((await maintenanceRecord(f.activation)).bytes)).toEqual({ foreign: true });
});
