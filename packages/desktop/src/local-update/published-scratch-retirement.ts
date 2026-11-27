// Read-only predecessor retention witness. Never grants retirement by itself.
import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { z } from "zod";
import { maintenancePrivateDirectory, maintenanceRecord } from "./installed-maintenance.js";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const identity = z
  .object({ dev: z.string().regex(/^\d+$/), ino: z.string().regex(/^\d+$/) })
  .strict();
const token = z.string().regex(/^[a-f0-9]{32}$/);
const artifact = z
  .object({
    token,
    version: z.string(),
    build: z.string(),
    revision: z.string().regex(/^[a-f0-9]{40}$/),
    sha256: hash,
    sha512: z.string().regex(/^[a-f0-9]{128}$/),
    bytes: z.number().int().positive(),
  })
  .strict();
const schema = z
  .object({
    schemaVersion: z.literal(1),
    kind: z.literal("published-scratch-retirement"),
    artifact,
    deploymentIdentity: identity,
    archiveIdentity: identity,
    reference: identity.extend({ sha256: hash }).strict(),
    publicationDigest: hash,
    producerProofDigest: hash,
    extractOwnerDigest: hash,
    journalDigest: hash,
  })
  .strict();
type Identity = z.infer<typeof identity>;
type Archive = {
  artifact: z.infer<typeof artifact>;
  archiveIdentity: Identity;
  assertReferenceUnchanged(): Promise<void>;
};
const identify = ({ dev, ino }: { dev: bigint; ino: bigint }) => ({
  dev: String(dev),
  ino: String(ino),
});

export async function hasPublishedScratchRetirement(updaterRoot: string, expectedToken: string) {
  try {
    const catalog = path.join(updaterRoot, "published-scratch-retirements-v1");
    const file = path.join(catalog, token.parse(expectedToken) + ".json");
    await maintenancePrivateDirectory(catalog);
    await maintenanceRecord(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export async function verifyPublishedScratchRetirement(
  updaterRoot: string,
  deploymentIdentity: Identity,
  archive: Archive,
) {
  const parsed = artifact.parse(archive.artifact);
  const catalog = path.join(updaterRoot, "published-scratch-retirements-v1");
  try {
    await maintenancePrivateDirectory(catalog);
    const root = await lstat(updaterRoot, { bigint: true });
    const parent = await lstat(catalog, { bigint: true });
    if (!equal(identify(root), deploymentIdentity) || root.dev !== parent.dev) return false;
    const target = path.join(catalog, parsed.token + ".json");
    const snapshot = await maintenanceRecord(target);
    const witness = schema.parse(JSON.parse(snapshot.bytes));
    if (
      !equal(witness.artifact, parsed) ||
      !equal(witness.archiveIdentity, archive.archiveIdentity) ||
      !equal(witness.deploymentIdentity, deploymentIdentity)
    )
      return false;
    const { bytes, dev, ino } = await maintenanceRecord(
      path.join(updaterRoot, "version-references-v1", parsed.token + ".json"),
    );
    const ref = {
      dev: String(dev),
      ino: String(ino),
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
    if (
      !equal(ref, witness.reference) ||
      !equal(JSON.parse(bytes), {
        schemaVersion: 1,
        kind: "installed-version-reference",
        artifact: parsed,
      })
    )
      return false;
    await archive.assertReferenceUnchanged();
    return (
      equal(await maintenanceRecord(target), snapshot) &&
      equal(identify(await lstat(catalog, { bigint: true })), identify(parent))
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
