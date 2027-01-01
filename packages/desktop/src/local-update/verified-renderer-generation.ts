import path from "node:path";
import { z } from "zod";
import type { RendererGeneration } from "./renderer-generation-store.js";
import {
  classifyRendererUpdate,
  type RendererUpdateEvidence,
} from "./renderer-update-compatibility.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const rendererArtifactApprovalSchema = z
  .object({
    schemaVersion: z.literal(1),
    baseRuntime: digest,
    renderer: digest,
    bundleDigest: digest,
  })
  .strict();

interface VerifiedBundle {
  digest: string;
  rendererUpdateEvidence: RendererUpdateEvidence;
  rendererArtifactBase?: string | null;
}

/**
 * Strict lane for a signed renderer-only artifact. The artifact resolver is main
 * process only; it accepts no path from the renderer or the on-disk pointer.
 * The existing verifier must check native ownership, code signature and tree.
 * A signed renderer-only wrapper may attest its base runtime. Its non-renderer files are never executed.
 */
export function createVerifiedRendererGenerationResolver({
  artifactRoot,
  getCurrent,
  readApproval,
  verifyCandidate,
}: {
  artifactRoot: string;
  getCurrent(): Promise<VerifiedBundle>;
  readApproval(rendererDigest: string): Promise<unknown>;
  verifyCandidate(bundle: string): Promise<VerifiedBundle>;
}) {
  if (!path.isAbsolute(artifactRoot)) throw new Error("Renderer artifact root must be absolute");
  return async (generation: RendererGeneration): Promise<string> => {
    const renderer = digest.parse(generation.renderer);
    const baseRuntime = digest.parse(generation.baseRuntime);
    const approval = rendererArtifactApprovalSchema.parse(await readApproval(renderer));
    if (approval.baseRuntime !== baseRuntime || approval.renderer !== renderer) {
      throw new Error("Renderer update approval does not match the requested generation");
    }
    const current = await getCurrent();
    const bundle = path.join(artifactRoot, renderer, "Neko Agent.app");
    const candidate = await verifyCandidate(bundle);
    const eligible = candidate.rendererArtifactBase
      ? candidate.rendererArtifactBase === baseRuntime &&
        current.rendererUpdateEvidence.rendererValid &&
        candidate.rendererUpdateEvidence.rendererValid &&
        current.rendererUpdateEvidence.rendererDigest !== renderer
      : classifyRendererUpdate(current.rendererUpdateEvidence, candidate.rendererUpdateEvidence) ===
        "renderer-only";
    if (
      (await readApproval(renderer).then((raw) =>
        JSON.stringify(rendererArtifactApprovalSchema.parse(raw)),
      )) !== JSON.stringify(approval) ||
      current.rendererUpdateEvidence.runtimeDigest !== baseRuntime ||
      candidate.digest !== approval.bundleDigest ||
      candidate.rendererUpdateEvidence.rendererDigest !== renderer ||
      !eligible
    ) {
      throw new Error("Renderer update failed signed runtime or artifact verification");
    }
    return path.join(bundle, "Contents", "Resources", "app-dist");
  };
}
