import path from "node:path";
import { expect, it, vi } from "vitest";
import { createVerifiedRendererGenerationResolver } from "./verified-renderer-generation.js";

const baseRuntime = "a".repeat(64);
const renderer = "b".repeat(64);
const bundleDigest = "c".repeat(64);
const offer = { schemaVersion: 1, baseRuntime, renderer, bundleDigest };
const root = path.resolve("/signed-renderer-fixture");
const evidence = {
  rendererValid: true,
  runtimeDigest: baseRuntime,
  rendererDigest: "d".repeat(64),
};

function fixture() {
  const readApproval = vi.fn(async (_key: string) => offer);
  const getCurrent = vi.fn(async () => ({
    digest: "e".repeat(64),
    rendererUpdateEvidence: evidence,
  }));
  const verifyCandidate = vi.fn(
    async (
      _bundle: string,
    ): Promise<{
      digest: string;
      rendererUpdateEvidence: typeof evidence;
      rendererArtifactBase?: string;
    }> => ({
      digest: bundleDigest,
      rendererUpdateEvidence: { ...evidence, rendererDigest: renderer },
    }),
  );
  const resolve = createVerifiedRendererGenerationResolver({
    artifactRoot: root,
    getCurrent,
    readApproval,
    verifyCandidate,
  });
  return { resolve, readApproval, getCurrent, verifyCandidate };
}

it("resolves only a native-verified and approved renderer with unchanged runtime", async () => {
  const f = fixture();
  const bundle = path.join(root, renderer, "Neko Agent.app");
  expect(await f.resolve({ renderer, baseRuntime })).toBe(
    path.join(bundle, "Contents", "Resources", "app-dist"),
  );
  expect(f.verifyCandidate).toHaveBeenCalledExactlyOnceWith(bundle);
  expect(f.readApproval).toHaveBeenCalledTimes(2);
});

it("refuses unsigned or changed artifacts, replaced approval and mismatched runtime", async () => {
  const f = fixture();
  await expect(f.resolve({ renderer: "..", baseRuntime })).rejects.toThrow();
  expect(f.verifyCandidate).not.toHaveBeenCalled();
  f.verifyCandidate.mockRejectedValueOnce(new Error("invalid signature"));
  await expect(f.resolve({ renderer, baseRuntime })).rejects.toThrow("invalid signature");
  f.verifyCandidate.mockResolvedValueOnce({
    digest: bundleDigest,
    rendererUpdateEvidence: {
      ...evidence,
      rendererDigest: renderer,
      runtimeDigest: "f".repeat(64),
    },
  });
  await expect(f.resolve({ renderer, baseRuntime })).rejects.toThrow("verification");
  f.readApproval
    .mockResolvedValueOnce(offer)
    .mockResolvedValueOnce({ ...offer, bundleDigest: "9".repeat(64) });
  await expect(f.resolve({ renderer, baseRuntime })).rejects.toThrow("verification");
});

it("accepts the exact signed renderer-only attestation but not an attestation for another base", async () => {
  const f = fixture();
  const wrapper = {
    digest: bundleDigest,
    rendererUpdateEvidence: {
      ...evidence,
      rendererDigest: renderer,
      runtimeDigest: "f".repeat(64),
    },
  };
  f.verifyCandidate.mockResolvedValueOnce({ ...wrapper, rendererArtifactBase: "9".repeat(64) });
  await expect(f.resolve({ renderer, baseRuntime })).rejects.toThrow("verification");
  f.verifyCandidate.mockResolvedValueOnce({ ...wrapper, rendererArtifactBase: baseRuntime });
  await expect(f.resolve({ renderer, baseRuntime })).resolves.toMatch(/app-dist$/);
});
