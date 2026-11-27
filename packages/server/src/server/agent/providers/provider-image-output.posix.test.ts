import { existsSync, rmSync, statSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { createProviderImageStore } from "./provider-image-output.js";

let testHome: string;
beforeEach(() => {
  testHome = realpathSync(mkdtempSync(path.join(tmpdir(), "provider-image-posix-")));
  vi.stubEnv("PASEO_HOME", testHome);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(testHome, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("materializeProviderImage", () => {
  test("writes image attachments under the private durable backend home", async () => {
    const materialized = await createProviderImageStore({
      cwd: testHome,
      workspaceId: "test-room",
    }).materialize({
      data: Buffer.from("89504e470d0a1a0a616263", "hex").toString("base64"),
      mimeType: "image/png",
    });
    const attachmentDir = path.dirname(materialized.path);

    try {
      expect(attachmentDir).toContain(path.join(testHome, ".paseo-task-artifacts"));
      expect(path.basename(attachmentDir)).toBe("paseo-attachments");
      expect(existsSync(materialized.path)).toBe(true);
      expect(statSync(attachmentDir).mode & 0o777).toBe(0o700);
      expect(statSync(materialized.path).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(attachmentDir, { recursive: true, force: true });
    }
  });
});
