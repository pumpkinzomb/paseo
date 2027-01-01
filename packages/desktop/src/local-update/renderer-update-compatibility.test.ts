import { describe, expect, it } from "vitest";
import {
  classifyRendererUpdate,
  createRendererUpdateEvidence,
} from "./renderer-update-compatibility.js";

const root = "Contents/Resources/app-dist";
const index = root + "/index.html";

function evidence({
  entries = {},
  ui = "html",
  signature = "signature",
  withoutIndex = false,
  link = false,
  executable = false,
}: {
  entries?: Record<string, string>;
  ui?: string;
  signature?: string;
  withoutIndex?: boolean;
  link?: boolean;
  executable?: boolean;
} = {}) {
  const proof = createRendererUpdateEvidence();
  proof.record({ path: root, mode: 0o755, kind: "directory" });
  if (!withoutIndex) {
    proof.record({ path: index, mode: executable ? 0o755 : 0o644, kind: "file", digest: ui });
  }
  if (link)
    proof.record({ path: root + "/link", mode: 0o777, kind: "link", target: "../app.asar" });
  proof.record({
    path: "Contents/_CodeSignature/CodeResources",
    mode: 0o644,
    kind: "file",
    digest: signature,
  });
  for (const [path, digest] of Object.entries({
    "Contents/Resources/app.asar": "archive",
    ...entries,
  })) {
    proof.record({ path, mode: 0o644, kind: "file", digest });
  }
  return proof.finish();
}

describe("renderer-only update evidence", () => {
  it("isolates a change inside the signed renderer and ignores resource seal bytes", () => {
    expect(classifyRendererUpdate(evidence(), evidence({ ui: "new", signature: "new" }))).toBe(
      "renderer-only",
    );
    expect(classifyRendererUpdate(evidence(), evidence({ signature: "new" }))).toBe("unchanged");
  });

  it.each([
    "Contents/Resources/app.asar",
    "Contents/Resources/app.asar.unpacked/dist/daemon/node-entrypoint-runner.js",
    "Contents/Resources/builtin-plugins/connector.mjs",
    "Contents/Resources/bin/paseo",
    "Contents/Resources/app-dist-other/index.html",
    "Contents/MacOS/Neko Agent",
    "Contents/Info.plist",
  ])("requires a full update when %s changes alongside the UI", (path) => {
    expect(
      classifyRendererUpdate(evidence(), evidence({ ui: "new", entries: { [path]: "new" } })),
    ).toBe("full-update");
  });

  it.each([{ withoutIndex: true }, { link: true }, { executable: true }])(
    "refuses renderer mode when the UI payload is incomplete or contains a link/executable: %o",
    (option) => {
      expect(classifyRendererUpdate(evidence(), evidence({ ui: "new", ...option }))).toBe(
        "full-update",
      );
    },
  );
});
