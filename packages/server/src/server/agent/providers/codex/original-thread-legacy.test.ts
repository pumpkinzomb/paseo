import { createHash } from "node:crypto";
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { readOriginalCodexHistory } from "./original-thread-history.js";

const root = "01810000-0000-7000-8000-000000000000";
const branch = "01810000-0000-7000-8000-000000000002";
const fixtures: string[] = [];
afterEach(async () =>
  Promise.all(fixtures.splice(0).map((f) => rm(f, { force: true, recursive: true }))),
);
const line = (v: unknown) => JSON.stringify(v) + "\n";
const entry = (type: string, message: string, phase?: string) =>
  line({
    type: "event_msg",
    payload: { type, message, phase },
  });
async function fixture() {
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), "paseo-original-legacy-")));
  fixtures.push(base);
  const home = path.join(base, "private-codex");
  const cwd = path.join(base, "lead-cwd");
  await mkdir(path.join(home, "sessions"), { recursive: true });
  const file = path.join(home, "sessions", `rollout-fixture-${root}.jsonl`);
  await writeFile(file, line({ type: "session_meta", payload: { id: root, cwd } }));
  const requests: Array<[string, unknown]> = [];
  const read = (nativePath = file) =>
    readOriginalCodexHistory(
      {
        request: async (method, parms) => {
          requests.push([method, parms]);
          if (
            method !== "thread/read" ||
            !("includeTurns" in parms) ||
            parms.includeTurns !== false
          )
            throw new Error("Only metadata reads");
          const id = parms.threadId;
          return {
            thread: {
              id,
              cwd,
              historyMode: "legacy",
              forkedFromId: id === branch ? root : null,
              path: nativePath,
            },
          };
        },
      },
      { persistedThreadId: branch, isolatedCwd: cwd, isolatedCodexHome: home },
    );
  return { base, file, read, requests, cwd };
}
const digest = async (file: string) =>
  createHash("sha256")
    .update(await readFile(file))
    .digest("hex");

test("reads recent original text beyond 26.5 MB while skipping oversized tool lines; no session writes", async () => {
  const f = await fixture();
  for (let i = 0; i < 50; ++i) {
    await appendFile(f.file, entry("user_message", "text " + i));
  }
  const toolLine = entry("exec_command_output", "x".repeat(1024 * 1024));
  for (let i = 0; i < 26; ++i) await appendFile(f.file, toolLine);
  await appendFile(f.file, entry("agent_message", "hidden commentary", "commentary"));
  await appendFile(f.file, entry("agent_message", "latest final", "final_answer"));
  expect((await stat(f.file)).size).toBeGreaterThan(26_529_434);
  const before = await digest(f.file);
  const result = await f.read();
  expect(result.state).toBe("ready");
  if (result.state !== "ready") throw new Error("Legacy fixture was not read");
  expect(result.hasMore).toBe(true);
  expect(result.messages).toHaveLength(40);
  expect(result.messages[0]?.text).toBe("text 11");
  expect(result.messages.at(-1)).toEqual({
    role: "assistant",
    text: "latest final",
    clipped: false,
  });
  expect(f.requests).toHaveLength(2);
  expect(await digest(f.file)).toBe(before);
});

test("rejects escaped or aliased files and a same-path mismatched header", async () => {
  const f = await fixture();
  const outside = path.join(f.base, `outside-${root}.jsonl`);
  await writeFile(outside, await readFile(f.file));
  const alias = path.join(path.dirname(f.file), `alias-${root}.jsonl`);
  await symlink(outside, alias);
  for (const file of [outside, alias]) {
    expect(await f.read(file)).toEqual({
      state: "unavailable",
      reason: "bounded-history-unavailable",
    });
  }
  await writeFile(f.file, line({ type: "session_meta", payload: { id: branch, cwd: f.cwd } }));
  expect(await f.read()).toEqual({ state: "unavailable", reason: "bounded-history-unavailable" });
});
