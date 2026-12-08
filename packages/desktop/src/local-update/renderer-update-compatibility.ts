import { createHash } from "node:crypto";

const rendererRoot = "Contents/Resources/app-dist";

type BundleEntry =
  | { path: string; mode: number; kind: "directory" }
  | { path: string; mode: number; kind: "link"; target: string }
  | { path: string; mode: number; kind: "file"; digest: string };

export type RendererUpdateEvidence = Readonly<{
  runtimeDigest: string;
  rendererDigest: string;
  rendererValid: boolean;
}>;

/**
 * Used during an existing physical, signed bundle walk. Only app-dist can be
 * taken from the candidate. Frameworks and other runtime files must come from
 * the current installation, never from this evidence alone.
 */
export function createRendererUpdateEvidence() {
  const runtime = createHash("sha256");
  const renderer = createHash("sha256");
  let foundRoot = false;
  let foundIndex = false;
  let invalid = false;
  return {
    record(entry: BundleEntry) {
      const relative = entry.path;
      if (relative === rendererRoot || relative.startsWith(rendererRoot + "/")) {
        if (relative === rendererRoot) {
          foundRoot = entry.kind === "directory";
        }
        if (relative === rendererRoot + "/index.html") {
          foundIndex = entry.kind === "file";
        }
        if (entry.kind === "link" || (entry.kind === "file" && (entry.mode & 0o111) !== 0)) {
          invalid = true;
        }
        renderer.update(JSON.stringify(entry) + "\n");
        return;
      }
      // Not copied or executed by a renderer overlay. The enclosing codesign
      // verification checks the real resource seal, even though it is not a
      // compatibility input.
      if (relative === "Contents/_CodeSignature/CodeResources" && entry.kind === "file") {
        return;
      }
      runtime.update(JSON.stringify(entry) + "\n");
    },
    finish(): RendererUpdateEvidence {
      return {
        runtimeDigest: runtime.digest("hex"),
        rendererDigest: renderer.digest("hex"),
        rendererValid: foundRoot && foundIndex && !invalid,
      };
    },
  };
}

export function classifyRendererUpdate(
  current: RendererUpdateEvidence,
  candidate: RendererUpdateEvidence,
): "renderer-only" | "unchanged" | "full-update" {
  if (!current.rendererValid || !candidate.rendererValid) return "full-update";
  if (current.runtimeDigest !== candidate.runtimeDigest) return "full-update";
  if (current.rendererDigest === candidate.rendererDigest) return "unchanged";
  return "renderer-only";
}
