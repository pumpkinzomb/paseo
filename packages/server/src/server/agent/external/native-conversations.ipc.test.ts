import { randomUUID } from "node:crypto";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { externalAgent } from "./dispatch.js";
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, afterAll, describe, test, expect } from "vitest";
import { createTempDir, removeTempDir } from "../../../test-utils/temp-dir.js";
import { windowBroker } from "../tools/window-assist.js";
import { isLocalDot, nativeChats } from "./native-conversations.js";

// Compile production control selection, snapshots and draft checks against in-memory AX objects.
// The fixture has no access to application windows, real accounts, or network services.
function fixtureSource() {
  const dir = new URL("../../../../../desktop/native/", import.meta.url);
  const template = readFileSync(new URL("tests/personal-chat.swift.in", dir), "utf8");
  const src = readFileSync(new URL("window-assist.swift", dir), "utf8");
  const sections = [
    ["func send(_ result:", "func attr("],
    ["func dotURL(", "func chatAddress("],
    ["func duetDialog(", "let globalControl ="],
    ["func conversationRect(", "  static var available ="],
    [
      '    if action == "snapshot" {\n      snapshot()',
      '    if action == "point" {\n      guard !item.rect',
    ],
    [
      '    } else if action == "fill", valid()',
      "Timer.scheduledTimer(withTimeInterval: 1, repeats: true)",
    ],
  ] as const;
  return sections.reduce<string>((text, [start, end], index) => {
    const from = src.indexOf(start);
    const to = src.indexOf(end, from);
    if (from < 0 || to <= from || !text.includes("// PART " + index))
      throw Error("Missing Swift fixture section " + start);
    const code = src.slice(from, to).replace("@MainActor enum Controls", "enum Controls");
    if (
      /NSWorkspace|NSRunningApplication|AXUIElementCreateApplication|NSApplication[.]shared/.test(
        code,
      )
    )
      throw Error("Desktop access in synthetic fixture");
    return text.replace("// PART " + index, () => code);
  }, template);
}
describe.skipIf(process.platform !== "darwin")("minimized personal chat IPC", () => {
  let dir: string | undefined;
  let binary: string;
  beforeAll(async () => {
    dir = await createTempDir("neko-chat-ipc-", { cleanup: "manual" });
    binary = join(dir, "Fixture");
    const source = join(dir, "Fixture.swift");
    writeFileSync(source, fixtureSource());
    execFileSync("/usr/bin/swiftc", ["-O", source, "-o", binary], { timeout: 90000 });
  }, 100000);
  afterAll(async () => {
    if (dir) await removeTempDir(dir);
  });
  test("preferred native Dot round trip pins the local window and rejects a stale ID after restart", async () => {
    const home = await createTempDir("dot-local-roundtrip-");
    const children: ChildProcessWithoutNullStreams[] = [];
    const open = () =>
      windowBroker(async () => {
        const child = spawn(binary, ["dot", "orbit"], {
          stdio: "pipe",
          env: { PATH: "/usr/bin:/bin", HOME: dir },
        });
        children.push(child);
        return child;
      }, null);
    const client = () => {
      const native = nativeChats({}, open, "a".repeat(64));
      return (input: Parameters<typeof externalAgent>[1]) =>
        externalAgent(
          home,
          { nativeApp: "dot", transport: "preferred", ...input },
          createTestLogger(),
          async () => true,
          undefined,
          { native, agentId: "test" },
        );
    };
    try {
      const call = client();
      const read = await call({ action: "read" });
      if (!("conversationId" in read) || !read.conversationId) throw Error("Missing local Dot ID");
      expect(read).toMatchObject({ transport: "native", provider: "dot" });
      const message = {
        action: "message" as const,
        transport: "native" as const,
        conversationId: read.conversationId,
        text: "FIXTURE",
        requestId: randomUUID(),
      };
      expect(await call(message)).toMatchObject({ state: "clicked" });
      expect(await call(message)).toMatchObject({ duplicate: true });
      expect(await call({ action: "read", conversationId: read.conversationId })).toMatchObject({
        untrustedHistory: { untrustedVisibleText: expect.arrayContaining(["synthetic reply"]) },
      });
      await expect(client()({ ...message, requestId: randomUUID() })).rejects.toThrow(
        "Native conversation changed",
      );
      expect(children).toHaveLength(2);
    } finally {
      for (const child of children) child.kill();
    }
  });
  for (const provider of ["dot", "duet"] as const) {
    const cases =
      provider === "dot"
        ? [
            "normal",
            "delayed",
            "timeout",
            "foreground",
            "ignored",
            "noPress",
            "draft",
            "foreign",
            "restored",
            "changed",
            "orbit",
            "orbitDraft",
            "orbitConflict",
            "orbitSwitch",
          ]
        : [
            "normal",
            "delayed",
            "timeout",
            "foreground",
            "ignored",
            "noPress",
            "draft",
            "foreign",
            "restored",
          ];
    test.each(cases)(provider + " %s", async (scenario) => {
      let child: ChildProcessWithoutNullStreams | undefined;
      const open = () =>
        windowBroker(async () => {
          child = spawn(binary, [provider, scenario], {
            stdio: "pipe",
            env: { PATH: "/usr/bin:/bin", HOME: dir },
          });
          return child;
        }, null);
      const active = async () => true;
      const native = nativeChats({}, open, "a".repeat(64), open);
      try {
        const address =
          provider === "dot"
            ? "https://chatgpt.com/dots/dot_0123456789"
            : "https://claude.ai/messages";
        const local = scenario.startsWith("orbit");
        const connection = native.connect(
          (url) => (local ? isLocalDot(url) : url === address),
          active,
          provider,
        );
        if (scenario === "orbitConflict") {
          await expect(connection).rejects.toThrow("dot_unidentified");
          return;
        }
        const target = await connection;
        if (typeof target !== "string") throw Error("Missing address");
        if (local) expect(isLocalDot(target)).toBe(true);
        else expect(target).toBe(address);
        expect(await native.list(provider)).toHaveLength(1);
        const sent = native.act(target, active, "FIXTURE");
        if (scenario === "changed" || scenario === "orbitSwitch")
          await expect(sent).rejects.toThrow(/changed|변경/);
        else if (scenario === "ignored")
          await expect(sent).resolves.toMatchObject({ state: "unknown" });
        else if (scenario === "restored") {
          await expect(sent).resolves.toMatchObject({ state: "check_draft" });
        } else if (
          ["normal", "delayed", "timeout", "orbit"].includes(scenario) ||
          scenario === "noPress"
        ) {
          expect(await sent).toMatchObject({ state: "clicked" });
          expect(await native.act(target, active)).toMatchObject({
            untrustedVisibleText: expect.arrayContaining(["synthetic reply"]),
          });
        } else expect(await sent).toMatchObject({ state: "not_sent" });
      } finally {
        child?.kill();
      }
    });
  }
});
