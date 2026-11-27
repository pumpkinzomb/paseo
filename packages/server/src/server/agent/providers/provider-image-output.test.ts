import {
  existsSync,
  rmSync,
  statSync,
  readFileSync,
  mkdtempSync,
  realpathSync,
  writeFileSync,
  symlinkSync,
  linkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import path from "node:path";
import MarkdownIt from "markdown-it";
import { projectTimelineRows } from "../timeline-projection.js";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  MAX_PROVIDER_IMAGE_BYTES,
  createProviderImageStore,
  isProviderImageMarkdown,
  materializeProviderImage,
  renderProviderImageOutputAsAssistantMarkdown,
} from "./provider-image-output.js";

const durability = vi.hoisted(() => ({ events: [] as string[], failSync: "", record: false }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      return new Proxy(handle, {
        get(target, key) {
          if (key === "sync")
            return async () => {
              const name = String(args[0]);
              if (durability.record) durability.events.push(`sync:${name}`);
              if (durability.failSync === name)
                throw new Error("Injected attachment directory sync interruption");
              await target.sync();
            };
          const value = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
    rm: async (...args: Parameters<typeof actual.rm>) => {
      await actual.rm(...args);
      if (durability.record) durability.events.push(`removed:${String(args[0])}`);
    },
  };
});
let testHome: string;
beforeEach(() => {
  testHome = realpathSync(mkdtempSync(path.join(tmpdir(), "provider-image-test-")));
  vi.stubEnv("PASEO_HOME", testHome);
  vi.stubEnv("TMPDIR", testHome);
});
afterEach(() => {
  durability.record = false;
  durability.failSync = "";
  durability.events.length = 0;
  vi.unstubAllEnvs();
  rmSync(testHome, { recursive: true, force: true });
});
const PNG_HEADER = Buffer.from("89504e470d0a1a0a", "hex");
function imageBytes(text: string): Buffer {
  return Buffer.concat([PNG_HEADER, Buffer.from(text)]);
}
const HASH = "a".repeat(64);

async function renderImageMarkdown(imagePath: string): Promise<string> {
  const item = await renderProviderImageOutputAsAssistantMarkdown({ path: imagePath });
  if (!item || item.type !== "assistant_message") {
    throw new Error("Expected provider image output to render as assistant markdown.");
  }
  return item.text;
}

describe("isProviderImageMarkdown", () => {
  test("matches the markdown emitted for a materialized attachment", () => {
    expect(isProviderImageMarkdown(`![Image](/tmp/paseo-attachments/${HASH}.png)`)).toBe(true);
    expect(isProviderImageMarkdown(`![Image](/tmp/paseo-attachments-a1B2c3/${HASH}.png)`)).toBe(
      true,
    );
    expect(isProviderImageMarkdown(`![Image](/tmp/paseo-attachments/user-1000/${HASH}.png)`)).toBe(
      true,
    );
    expect(isProviderImageMarkdown(`![shot](/var/folders/x/paseo-attachments/${HASH}.webp)`)).toBe(
      true,
    );
    // Windows: backslash path separators are doubled by escapeMarkdownImageSource.
    expect(
      isProviderImageMarkdown(
        `![Image](C:\\\\Users\\\\me\\\\AppData\\\\Local\\\\Temp\\\\paseo-attachments\\\\${HASH}.png)`,
      ),
    ).toBe(true);
  });

  test("emits Windows file paths as file URIs", async () => {
    const markdown = await renderImageMarkdown(
      `C:\\Users\\me\\AppData\\Local\\Temp\\paseo-attachments\\${HASH}.png`,
    );

    expect(markdown).toBe(
      `\n\n![Image](file:///C:/Users/me/AppData/Local/Temp/paseo-attachments/${HASH}.png)\n\n`,
    );
    expect(isProviderImageMarkdown(markdown)).toBe(true);
  });

  test("emits POSIX file paths with spaces as valid file URI markdown", async () => {
    const markdown = await renderImageMarkdown(
      "/home/user/Projects/Project With Spaces/screenshot.png",
    );

    expect(markdown).toBe(
      "\n\n![Image](file:///home/user/Projects/Project%20With%20Spaces/screenshot.png)\n\n",
    );
  });

  test("encodes URI-significant characters in POSIX file paths", async () => {
    const markdown = await renderImageMarkdown("/tmp/screenshot#1?draft.png");

    expect(markdown).toBe("\n\n![Image](file:///tmp/screenshot%231%3Fdraft.png)\n\n");
  });

  test("preserves double-leading slashes in POSIX file paths", async () => {
    const markdown = await renderImageMarkdown("//tmp/screenshot#1.png");

    expect(markdown).toBe("\n\n![Image](file:////tmp/screenshot%231.png)\n\n");
  });

  test.each([
    ["UNC", "\\\\server\\share\\shot#1.png", "file://server/share/shot%231.png"],
    [
      "extended UNC",
      "\\\\?\\UNC\\server\\share\\shot?draft.png",
      "file://server/share/shot%3Fdraft.png",
    ],
  ])("encodes %s image paths as file URIs", async (_label, imagePath, expectedSource) => {
    expect(await renderImageMarkdown(imagePath)).toBe(`\n\n![Image](${expectedSource})\n\n`);
  });

  test("rejects user-authored markdown that is not a materialized attachment", () => {
    // No content hash — a hand-written path, not something the writer produced.
    expect(isProviderImageMarkdown("![diagram](./paseo-attachments/notes.png)")).toBe(false);
    expect(isProviderImageMarkdown("![logo](https://example.com/logo.png)")).toBe(false);
    // Image markdown that does not start the text.
    expect(isProviderImageMarkdown("see the chart: ![chart](x.png)")).toBe(false);
  });
});

describe("materializeProviderImage", () => {
  test("recreates the private temp directory if the cached directory is removed", async () => {
    const first = await materializeProviderImage({
      data: imageBytes("abc123").toString("base64"),
      mimeType: "image/png",
    });
    const firstDir = path.dirname(first.path);
    expect(existsSync(first.path)).toBe(true);

    rmSync(firstDir, { recursive: true, force: true });

    const second = await materializeProviderImage({
      data: imageBytes("def456").toString("base64"),
      mimeType: "image/png",
    });
    const secondDir = path.dirname(second.path);

    try {
      expect(existsSync(second.path)).toBe(true);
    } finally {
      rmSync(secondDir, { recursive: true, force: true });
    }
  });
});

describe("provider image paragraph boundaries", () => {
  test.each(["", "\n"])("keeps image outputs separate from prose ending in %j", async (ending) => {
    const image = await renderProviderImageOutputAsAssistantMarkdown({
      url: "https://example.com/chart.png",
    });
    if (!image) throw new Error("Expected image output");
    const projected = projectTimelineRows({
      mode: "projected",
      rows: [
        {
          seq: 1,
          timestamp: "2026-10-16T15:08:23Z",
          item: { type: "assistant_message", text: `Before${ending}`, messageId: "commentary" },
        },
        { seq: 2, timestamp: "2026-10-16T15:08:24Z", item: image },
        {
          seq: 3,
          timestamp: "2026-10-16T15:08:25Z",
          item: { type: "assistant_message", text: "After" },
        },
      ],
    });
    expect(projected).toHaveLength(1);
    const item = projected[0]!.item;
    if (item.type !== "assistant_message") throw new Error("Expected assistant message");
    const paragraphs = new MarkdownIt()
      .parse(item.text, {})
      .filter((token) => token.type === "inline");
    expect(paragraphs.map((token) => token.content)).toEqual([
      "Before",
      "![Image](https://example.com/chart.png)",
      "After",
    ]);
  });
});

test("materialized image output retains paragraph boundaries and attachment recognition", async () => {
  const item = await renderProviderImageOutputAsAssistantMarkdown(
    { data: imageBytes("abc123").toString("base64"), mimeType: "image/png" },
    { materialize: async () => ({ path: `/tmp/paseo-attachments/${HASH}.png` }) },
  );
  expect(item).toEqual({
    type: "assistant_message",
    text: `\n\n![Image](file:///tmp/paseo-attachments/${HASH}.png)\n\n`,
  });
  if (!item || item.type !== "assistant_message") throw new Error("Expected image output");
  expect(isProviderImageMarkdown(item.text)).toBe(true);
});

test("repeated content is reused without rewriting the attachment", async () => {
  const image = {
    data: imageBytes("dedupe regression").toString("base64"),
    mimeType: "image/png",
  };
  const first = await materializeProviderImage(image);
  const before = statSync(first.path, { bigint: true });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const second = await materializeProviderImage(image);
  expect(second.path).toBe(first.path);
  expect(statSync(second.path, { bigint: true }).mtimeNs).toBe(before.mtimeNs);
});

test("64 MiB materialization leaves the event loop responsive and preserves bytes", async () => {
  const bytes = Buffer.alloc(64 * 1024 * 1024, 37);
  PNG_HEADER.copy(bytes);
  const data = bytes.toString("base64");
  // Main-thread CPU time between ticks bounds the decode and hash work done on the loop;
  // wall-clock gaps on shared CI runners also count preemption and timer granularity.
  // File writes stay on fs/promises, so they never block the loop.
  const threadCpuMs = () => {
    const { user, system } = process.threadCpuUsage();
    return (user + system) / 1000;
  };
  let previous = threadCpuMs();
  let longest = 0;
  const probe = setInterval(() => {
    const now = threadCpuMs();
    longest = Math.max(longest, now - previous);
    previous = now;
  }, 1);
  try {
    const result = await materializeProviderImage({ data, mimeType: "image/png" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    console.log(`64 MiB attachment longest blocking stretch: ${longest.toFixed(2)} ms CPU`);
    expect(longest).toBeLessThan(50);
    expect(readFileSync(result.path).equals(bytes)).toBe(true);
    rmSync(result.path, { force: true });
  } finally {
    clearInterval(probe);
  }
});

test("preserves base64 decoding across whitespace and chunk boundaries", async () => {
  const bytes = Buffer.alloc(512 * 1024, 123);
  PNG_HEADER.copy(bytes);
  const base64 = bytes.toString("base64");
  const data = base64.match(/.{1,77}/g)!.join("\n");
  const result = await materializeProviderImage({ data, mimeType: "image/png" });
  expect(readFileSync(result.path).equals(bytes)).toBe(true);
});

test("rejects oversized materialization before work and leaves the queue usable", async () => {
  const data = "A".repeat(Math.ceil(MAX_PROVIDER_IMAGE_BYTES / 3) * 4 + 260);
  await expect(materializeProviderImage({ data, mimeType: "image/png" })).rejects.toThrow(
    "exceeds",
  );
  const omitted = await renderProviderImageOutputAsAssistantMarkdown(
    { data, mimeType: "image/png" },
    { materialize: materializeProviderImage },
  );
  expect(omitted).toEqual({
    type: "assistant_message",
    text: "Image output was omitted because it was not available as a file path or URL.",
  });
  const image = await materializeProviderImage({
    data: imageBytes("abc123").toString("base64"),
    mimeType: "image/png",
  });
  expect(readFileSync(image.path).equals(imageBytes("abc123"))).toBe(true);
});

test("simultaneous requests for the same content share the published file", async () => {
  const image = {
    data: imageBytes("concurrent dedupe fixture").toString("base64"),
    mimeType: "image/png",
  };
  const results = await Promise.all([
    materializeProviderImage(image),
    materializeProviderImage(image),
  ]);
  expect(results[0]).toEqual(results[1]);
  expect(readFileSync(results[0].path).equals(imageBytes("concurrent dedupe fixture"))).toBe(true);
});

test("history replay resolves only a validated durable image after its legacy temp directory is gone", async () => {
  const original = imageBytes("retained history");
  const store = createProviderImageStore({ cwd: testHome, workspaceId: "room-a" });
  const retained = await store.materialize({
    data: original.toString("base64"),
    mimeType: "image/png",
  });
  expect(retained.path).toContain(path.join(testHome, ".paseo-task-artifacts"));
  const legacyDir = mkdtempSync(path.join(testHome, "paseo-attachments-"));
  const legacy = path.join(legacyDir, path.basename(retained.path));
  writeFileSync(legacy, original, { mode: 0o600 });
  rmSync(legacyDir, { recursive: true });
  const rendered = await renderProviderImageOutputAsAssistantMarkdown({ path: legacy }, store);
  if (rendered?.type !== "assistant_message") throw new Error("Expected image");
  const markdown = rendered.text;
  expect(markdown).toContain(`file://${retained.path}`);
  expect(readFileSync(retained.path).equals(original)).toBe(true);
  expect(
    await renderImageMarkdown(path.join(testHome, "unrelated", path.basename(retained.path))),
  ).not.toBe(markdown);
});

test.each(["symlink", "hardlink", "permissions", "content"])(
  "refuses an unsafe existing %s attachment without replacement",
  async (kind) => {
    const bytes = imageBytes("unsafe cache");
    const store = createProviderImageStore({ cwd: testHome, workspaceId: "unsafe-room" });
    const initial = await store.materialize({
      data: imageBytes("initial").toString("base64"),
      mimeType: "image/png",
    });
    const dir = path.dirname(initial.path);
    const target = path.join(testHome, "original");
    writeFileSync(target, bytes, { mode: 0o600 });
    const destination = path.join(dir, `${createHash("sha256").update(bytes).digest("hex")}.png`);
    if (kind === "symlink") symlinkSync(target, destination);
    else if (kind === "hardlink") linkSync(target, destination);
    else {
      writeFileSync(destination, kind === "content" ? imageBytes("tampered") : bytes, {
        mode: kind === "permissions" ? 0o644 : 0o600,
      });
    }
    await expect(
      store.materialize({ data: bytes.toString("base64"), mimeType: "image/png" }),
    ).rejects.toThrow();
    expect(readFileSync(target).equals(bytes)).toBe(true);
  },
);

test("refuses a symlink attachment directory and invalid image signature", async () => {
  const store = createProviderImageStore({ cwd: testHome, workspaceId: "unsafe-room" });
  const first = await store.materialize({
    data: imageBytes("first").toString("base64"),
    mimeType: "image/png",
  });
  rmSync(path.dirname(first.path), { recursive: true });
  symlinkSync(testHome, path.dirname(first.path));
  await expect(
    store.materialize({ data: imageBytes("ok").toString("base64"), mimeType: "image/png" }),
  ).rejects.toThrow();
  await expect(materializeProviderImage({ data: "YWJj", mimeType: "image/png" })).rejects.toThrow(
    "signature",
  );
});

test("unknown private data in the room image directory is not adopted", async () => {
  const store = createProviderImageStore({ cwd: testHome, workspaceId: "unknown-room" });
  const image = { data: imageBytes("known").toString("base64"), mimeType: "image/png" };
  const retained = await store.materialize(image);
  const note = path.join(path.dirname(retained.path), "private-notes.txt");
  writeFileSync(note, "keep me", { mode: 0o600 });
  await expect(store.materialize(image)).rejects.toThrow("Unknown");
  expect(readFileSync(note, "utf8")).toBe("keep me");
});

test.skipIf(process.platform === "win32")(
  "finishes staging removal before the final directory sync and retries an interrupted sync",
  async () => {
    const store = createProviderImageStore({ cwd: testHome, workspaceId: "durable-room" });
    const first = await store.materialize({
      data: imageBytes("first").toString("base64"),
      mimeType: "image/png",
    });
    const dir = path.dirname(first.path);
    const image = { data: imageBytes("second").toString("base64"), mimeType: "image/png" };
    durability.record = true;
    durability.events.length = 0;
    durability.failSync = dir;
    await expect(store.materialize(image)).rejects.toThrow("Injected attachment directory sync");
    const removed = durability.events.findIndex((event) =>
      event.startsWith(`removed:${dir}${path.sep}.pending-`),
    );
    const synced = durability.events.lastIndexOf(`sync:${dir}`);
    expect(removed).toBeGreaterThanOrEqual(0);
    expect(synced).toBeGreaterThan(removed);
    durability.failSync = "";
    durability.events.length = 0;
    const retained = await store.materialize(image);
    expect(readFileSync(retained.path)).toEqual(imageBytes("second"));
    expect(durability.events.at(-1)).toBe(`sync:${dir}`);
    expect(durability.events.some((event) => event.startsWith("removed:"))).toBe(false);
    // An injected fsync interruption checks ordering/retry, not real power-loss behavior.
  },
);
