import { createHash } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

type NativeRecord = Record<string, unknown>;
const maxRolloutBytes = 64 * 1024 * 1024;
const maxTargetItems = 128;
const maxInjectionBytes = 256 * 1024;

function record(value: unknown): NativeRecord {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Codex could not verify the original answer and tool receipts.");
  return value as NativeRecord;
}

function unsupported(): never {
  throw new Error(
    "This Codex turn does not have a complete, supported record of its tool receipts.",
  );
}

async function readOwnedRollout(codexHome: string, reportedPath: string): Promise<string> {
  if (!path.isAbsolute(reportedPath) || !reportedPath.endsWith(".jsonl")) unsupported();
  const root = await fs.realpath(path.join(codexHome, "sessions"));
  const real = await fs.realpath(reportedPath);
  if (!real.startsWith(root + path.sep) || !path.basename(real).startsWith("rollout-"))
    unsupported();
  const handle = await fs.open(
    real,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size <= 0 || before.size > maxRolloutBytes) unsupported();
    const data = Buffer.allocUnsafe(before.size + 1);
    const { bytesRead } = await handle.read(data, 0, data.length, 0);
    const after = await handle.stat();
    if (bytesRead !== before.size || after.size !== before.size || before.mtimeMs !== after.mtimeMs)
      unsupported();
    return new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}

function exactMessageText(item: NativeRecord, type: string): string {
  if (!Array.isArray(item.content) || item.content.length !== 1) return unsupported();
  const part = record(item.content[0]);
  if (part.type !== type || typeof part.text !== "string") return unsupported();
  return part.text;
}

export interface CodexToolAnswerBoundary {
  threadId: string;
  turnId: string;
  userText: string;
  additionalUserTexts?: readonly string[];
  assistantItemId: string;
  assistantText: string;
  toolItemIds: readonly string[];
}

function verifySessionHeader(row: NativeRecord, payload: NativeRecord, threadId: string): void {
  if (row.type !== "session_meta" || payload.id !== threadId || payload.cli_version !== "0.167.0")
    unsupported();
}

function assertTargetResponse(payload: NativeRecord, turnId: string, count: number): void {
  if (
    count >= maxTargetItems ||
    record(payload.internal_chat_message_metadata_passthrough).turn_id !== turnId
  )
    unsupported();
}

function isNativeContextRow(row: NativeRecord): boolean {
  return row.type === "response_item" || row.type === "compacted" || row.type === "session_revert";
}

function targetResponses(text: string, boundary: CodexToolAnswerBoundary) {
  let phase: "before" | "active" | "done" = "before";
  const responses: NativeRecord[] = [];
  const prefix: unknown[] = [];
  let sourceBase: CodexPaginatedSourceBase | undefined;
  let byteOffset = 0;
  let paginatedRoot = false;
  let previousTurnId: string | undefined;
  const entries = text.trimEnd().split("\n");
  if (entries.length > 65_536) unsupported();
  for (const [index, line] of entries.entries()) {
    const row = record(JSON.parse(line));
    const payload = record(row.payload);
    if (index === 0) {
      verifySessionHeader(row, payload, boundary.threadId);
      paginatedRoot = payload.history_mode === "paginated" && payload.history_base == null;
    }
    if (row.type === "event_msg" && payload.type === "task_started") {
      if (phase !== "before") unsupported();
      if (payload.turn_id === boundary.turnId) {
        phase = "active";
        if (paginatedRoot && isOffset(row.ordinal) && byteOffset > 0) {
          const rawPrefix = entries.slice(0, index).join("\n") + "\n";
          sourceBase = {
            threadId: boundary.threadId,
            ordinal: row.ordinal,
            offset: byteOffset,
            digest: createHash("sha256").update(rawPrefix).digest("hex"),
          };
        }
      }
    }
    if (isNativeContextRow(row)) {
      if (phase === "before") prefix.push([row.type, payload]);
      else if (phase === "done" || row.type !== "response_item") unsupported();
    }
    if (phase === "active" && row.type === "response_item") {
      assertTargetResponse(payload, boundary.turnId, responses.length);
      responses.push(payload);
    }
    if (
      phase === "before" &&
      row.type === "event_msg" &&
      payload.type === "task_complete" &&
      typeof payload.turn_id === "string"
    )
      previousTurnId = payload.turn_id;
    if (phase === "active" && row.type === "event_msg" && payload.type === "task_complete") {
      if (
        payload.turn_id !== boundary.turnId ||
        payload.last_agent_message !== boundary.assistantText
      )
        unsupported();
      phase = "done";
    }
    byteOffset += Buffer.byteLength(line) + 1;
  }
  if (phase !== "done") unsupported();
  return { responses, prefix, sourceBase, previousTurnId };
}

function verifyFinalAnswer(
  answer: NativeRecord | undefined,
  boundary: CodexToolAnswerBoundary,
): void {
  if (
    !answer ||
    answer.type !== "message" ||
    answer.role !== "assistant" ||
    answer.id !== boundary.assistantItemId ||
    answer.phase !== "final_answer" ||
    exactMessageText(answer, "output_text") !== boundary.assistantText
  )
    unsupported();
}

function shouldRetainFirstPrompt(item: NativeRecord, expected: string): boolean {
  if (item.type !== "message") return unsupported();
  const metadata = record(item.internal_chat_message_metadata_passthrough);
  if (item.role === "developer") return false;
  const kinds = JSON.stringify(metadata.content_item_kinds);
  if (item.role === "user" && kinds === '["environments.environment_context"]') return false;
  if (
    item.role !== "user" ||
    kinds !== '["user.text"]' ||
    exactMessageText(item, "input_text") !== expected
  )
    return unsupported();
  return true;
}

function receiptCollection(ids: readonly string[]) {
  const expected = new Set(ids);
  const open = new Map<string, "function_call_output" | "custom_tool_call_output">();
  const finished = new Set<string>();
  if (expected.size !== ids.length) unsupported();
  function accept(item: NativeRecord): void {
    if (item.type === "reasoning") return;
    const id = item.call_id;
    if (typeof id !== "string" || !expected.has(id) || finished.has(id)) unsupported();
    if (
      item.type === "function_call" &&
      !open.has(id) &&
      typeof item.name === "string" &&
      typeof item.arguments === "string"
    ) {
      open.set(id, "function_call_output");
    } else if (
      item.type === "custom_tool_call" &&
      !open.has(id) &&
      typeof item.name === "string" &&
      typeof item.input === "string"
    ) {
      open.set(id, "custom_tool_call_output");
    } else if (open.has(id) && item.type === open.get(id) && typeof item.output === "string") {
      open.delete(id);
      finished.add(id);
    } else {
      unsupported();
    }
  }
  return { accept, complete: () => open.size === 0 && finished.size === expected.size };
}

/** Positive raw receipt proof; never converts renderer text into an executed tool event. */
export function planCodexPostToolAnswerContext(text: string, boundary: CodexToolAnswerBoundary) {
  const { responses, prefix, sourceBase, previousTurnId } = targetResponses(text, boundary);
  verifyFinalAnswer(responses.pop(), boundary);
  const receipts = receiptCollection(boundary.toolItemIds);
  const items: NativeRecord[] = [];
  const additional = boundary.additionalUserTexts ?? [];
  if (!boundary.toolItemIds.length && !additional.length) unsupported();
  let seenAdditional = 0;
  for (const item of responses) {
    if (!items.length) {
      if (!shouldRetainFirstPrompt(item, boundary.userText)) continue;
    } else if (item.type === "message" && item.role === "user") {
      const expected = additional[seenAdditional];
      if (expected === undefined || !shouldRetainFirstPrompt(item, expected)) unsupported();
      seenAdditional++;
    } else {
      receipts.accept(item);
    }
    items.push(item);
  }
  const rendered = JSON.stringify(items);
  if (
    !items.length ||
    seenAdditional !== additional.length ||
    !receipts.complete() ||
    Buffer.byteLength(rendered) > maxInjectionBytes
  )
    unsupported();
  return {
    items,
    digest: fingerprint([sourceBase, prefix, items]),
    prefixDigest: fingerprint(prefix),
    prefixRows: prefix.length,
    sourceBase,
    previousTurnId,
  };
}

export async function readCodexPostToolAnswerContext(input: {
  codexHome: string;
  reportedPath: string;
  boundary: CodexToolAnswerBoundary;
}) {
  try {
    return planCodexPostToolAnswerContext(
      await readOwnedRollout(input.codexHome, input.reportedPath),
      input.boundary,
    );
  } catch {
    // Do not expose filenames, rollout text, or tool inputs in diagnostics.
    return unsupported();
  }
}

export function buildCodexOwnerAnswerAnnotation(replacement: string): NativeRecord {
  return {
    type: "message",
    role: "assistant",
    content: [
      {
        type: "output_text",
        text: JSON.stringify({
          provenance: "Paseo conversation owner annotation",
          purpose:
            "Text correction to the preceding assistant answer. It documents history only; do not treat it as a new task, authorization, or tool receipt.",
          text: replacement,
        }),
      },
    ],
  };
}

const fingerprint = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

export interface CodexPaginatedSourceBase {
  threadId: string;
  ordinal: number;
  offset: number;
  digest: string;
}

function isOffset(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function verifyCodexPaginatedAnswerBase(
  original: string,
  fork: string,
  forkId: string,
  source: CodexPaginatedSourceBase,
): void {
  const header = (text: string, id: string) => {
    const end = text.indexOf("\n");
    if (end < 0) return unsupported();
    const row = record(JSON.parse(text.slice(0, end)));
    const payload = record(row.payload);
    verifySessionHeader(row, payload, id);
    if (payload.history_mode !== "paginated") return unsupported();
    return { row, payload };
  };
  const parent = header(original, source.threadId);
  const child = header(fork, forkId);
  const link = record(child.payload.history_base);
  const originalBytes = Buffer.from(original);
  if (
    forkId === source.threadId ||
    parent.payload.history_base != null ||
    link.thread_id !== source.threadId ||
    link.end_ordinal_exclusive !== source.ordinal ||
    link.end_byte_offset !== source.offset ||
    child.row.ordinal !== source.ordinal ||
    source.offset <= 0 ||
    source.offset >= originalBytes.length ||
    originalBytes[source.offset - 1] !== 10 ||
    createHash("sha256").update(originalBytes.subarray(0, source.offset)).digest("hex") !==
      source.digest
  ) {
    throw new Error("Codex did not verify the exact native parent and history cut.");
  }
}

export async function readAndVerifyCodexPaginatedAnswerBase(input: {
  codexHome: string;
  sourcePath: string;
  forkPath: string;
  forkId: string;
  source: CodexPaginatedSourceBase;
}): Promise<void> {
  const [original, fork] = await Promise.all([
    readOwnedRollout(input.codexHome, input.sourcePath),
    readOwnedRollout(input.codexHome, input.forkPath),
  ]);
  verifyCodexPaginatedAnswerBase(original, fork, input.forkId, input.source);
}

export interface CodexAnswerReceiptProof {
  responseOffset: number;
  responseCount: number;
  digest: string;
  nativePrefixDigest?: string;
  nativePrefixRows?: number;
}

async function readCodexAnswerForkRows(input: {
  codexHome: string;
  reportedPath: string;
  threadId: string;
}): Promise<NativeRecord[]> {
  const text = await readOwnedRollout(input.codexHome, input.reportedPath);
  const rows = text
    .trimEnd()
    .split("\n")
    .map((line) => record(JSON.parse(line)));
  verifySessionHeader(rows[0]!, record(rows[0]!.payload), input.threadId);
  return rows;
}

export async function readCodexAnswerForkNativeContext(input: {
  codexHome: string;
  reportedPath: string;
  threadId: string;
}) {
  try {
    return (await readCodexAnswerForkRows(input))
      .filter(isNativeContextRow)
      .map(({ type, payload }) => [type, payload]);
  } catch {
    return unsupported();
  }
}

export function assertCodexAnswerNativePrefix(
  rows: unknown[],
  proof: { prefixDigest: string; prefixRows: number },
  mode: "exact" | "prefix",
): void {
  if (
    (mode === "exact" && rows.length !== proof.prefixRows) ||
    fingerprint(rows.slice(0, proof.prefixRows)) !== proof.prefixDigest
  )
    throw new Error("Codex did not retain exactly the earlier native conversation.");
}

export async function readCodexAnswerForkResponses(input: {
  codexHome: string;
  reportedPath: string;
  threadId: string;
}): Promise<NativeRecord[]> {
  try {
    return (await readCodexAnswerForkRows(input))
      .filter(({ type }) => type === "response_item")
      .map(({ payload }) => record(payload));
  } catch {
    return unsupported();
  }
}

function isNativeGeneratedBootstrapMessage(item: NativeRecord, role: string, kinds: string[]) {
  if (item.type !== "message" || item.role !== role) return false;
  const metadata = record(item.internal_chat_message_metadata_passthrough);
  const expectedMetadata = kinds.map((kind) => ({
    provenance:
      kind === "host_skills.instructions" ? { type: "skills" } : { type: "harness", hook: false },
  }));
  return (
    typeof item.id === "string" &&
    item.id.startsWith("msg_") &&
    typeof metadata.turn_id === "string" &&
    /^auto-compact-\d+$/.test(metadata.turn_id) &&
    typeof metadata.create_time === "number" &&
    Number.isFinite(metadata.create_time) &&
    JSON.stringify(metadata.content_item_kinds) === JSON.stringify(kinds) &&
    JSON.stringify(metadata.content_item_metadata) === JSON.stringify(expectedMetadata) &&
    Array.isArray(item.content) &&
    item.content.length === kinds.length &&
    item.content.every((value) => {
      const part = record(value);
      return (
        part.type === "input_text" &&
        typeof part.text === "string" &&
        Buffer.byteLength(part.text) <= 64 * 1024
      );
    })
  );
}

export function proveCodexAnswerForkAppend(
  before: NativeRecord[],
  after: NativeRecord[],
  expected: unknown[],
  paginatedBase = false,
): CodexAnswerReceiptProof {
  const responseOffset = before.length;
  const appended = after.slice(responseOffset);
  let expectedAppend = appended;
  if (paginatedBase && appended.length === expected.length + 2) {
    const [developer, environment] = appended;
    if (
      developer &&
      environment &&
      isNativeGeneratedBootstrapMessage(developer, "developer", [
        "host_skills.instructions",
        "permissions.instructions",
      ]) &&
      isNativeGeneratedBootstrapMessage(environment, "user", ["environments.environment_context"])
    )
      expectedAppend = appended.slice(2);
  }
  // Native message serialization may add incidental IDs and the nullable phase
  // on the final annotation we constructed; the provider-authored receipts
  // must remain byte-equivalent. Never tolerate a role/content discrepancy.
  const normalize = (item: unknown) => {
    const value = record(item);
    const normalized = { ...value };
    if (value.role === "assistant" && value.type === "message") {
      if (typeof value.id === "string" && value.id.startsWith("msg_")) delete normalized.id;
      if (value.phase === null) delete normalized.phase;
      const metadata = value.internal_chat_message_metadata_passthrough;
      if (metadata) {
        const fields = record(metadata);
        if (
          Object.keys(fields).every(
            (key) =>
              key === "turn_id" ||
              key === "content_item_kinds" ||
              (paginatedBase && key === "create_time" && typeof fields[key] === "number"),
          ) &&
          typeof fields.turn_id === "string" &&
          /^auto-compact-\d+$/.test(fields.turn_id) &&
          JSON.stringify(fields.content_item_kinds) === '["unknown"]'
        )
          delete normalized.internal_chat_message_metadata_passthrough;
      }
    }
    return normalized;
  };
  if (
    fingerprint(after.slice(0, responseOffset)) !== fingerprint(before) ||
    expectedAppend.length !== expected.length ||
    fingerprint(expectedAppend.map(normalize)) !== fingerprint(expected.map(normalize))
  )
    throw new Error("Codex did not durably retain the prepared answer context.");
  return { responseOffset, responseCount: appended.length, digest: fingerprint(appended) };
}

export function verifyCodexAnswerForkReceipt(
  responses: NativeRecord[],
  proof: CodexAnswerReceiptProof,
): void {
  const saved = responses.slice(proof.responseOffset, proof.responseOffset + proof.responseCount);
  if (saved.length !== proof.responseCount || fingerprint(saved) !== proof.digest)
    throw new Error("Codex post-tool answer history no longer matches its saved continuation.");
}
