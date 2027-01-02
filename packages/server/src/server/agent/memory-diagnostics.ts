import { readFile, lstat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { writePrivateFileAtomic } from "../private-files.js";
import { MemoryFailureKindSchema } from "@getpaseo/protocol/messages";

const count = z.number().int().nonnegative();
const providers = z.enum(["codex", "claude", "opencode", "cursor", "other"]);
const knownModel =
  /^(?:gpt-(?:mini|[0-9.]+(?:-(?:mini|nano|terra|luna|codex))*)|claude-(?:[0-9.-]+-)?haiku(?:-[0-9.-]+)?|(?:google\/)?gemini-(?:[0-9.]+-)?flash(?:-lite)?|(?:deepseek\/)?deepseek-v?4-flash)$/i;
const rejected = z.enum([
  "unhelpful",
  "citation",
  "filter",
  "unsupported",
  "verbatim",
  "insufficientEvidence",
  "unsupportedNumber",
  "priorConflict",
]);
const groundingReason = z.enum([
  "choice_unresolved",
  "source_not_durable",
  "incompatible_claim",
  "semantic_mismatch",
  "lexical_mismatch",
  "scope_lost",
]);
export const memoryDiagnostic = z.object({
  at: count,
  durationMs: count,
  operation: z.enum(["history", "generation", "retry"]),
  provider: providers,
  model: z.string().max(64).regex(knownModel).optional(),
  step: z.enum(["create", "run", "parse", "verify"]).optional(),
  heldForRepair: z.boolean().optional(),
  formatRetry: z.enum(["empty", "syntax", "schema"]).optional(),
  fallback: z.boolean().optional(),
  stage: z.enum(["prepare", "catalog", "filtered", "no_model", "generate", "validate", "persist"]),
  result: z.enum([
    "failed",
    "invalid",
    "empty",
    "changed",
    "provider_mismatch",
    "saved",
    "skipped",
    "reviewed",
    "unavailable",
    "pending",
  ]),
  failureKind: MemoryFailureKindSchema.optional(),
  detail: z
    .enum([
      "invalid_response",
      "no_response",
      "storage_full",
      "missing_session",
      "provider_error",
      "quota",
      "unavailable",
      "non_error",
      "interrupted",
      "unexpected",
      "storage_busy",
      "access",
      "grounding",
      "conflict",
      "quantity",
      "stale",
      "eligibility",
      "schema",
    ])
    .optional(),
  inputs: count,
  proposed: count,
  saved: count,
  duplicates: count,
  rejected: count,
  attempt: count,
  grounding: z.partialRecord(groundingReason, count).optional(),
  reasons: z.array(rejected).max(8).optional(),
});
type RecordData = z.infer<typeof memoryDiagnostic>;
function providerName(value: string) {
  return providers.safeParse(value).data ?? "other";
}
export class MemoryTrace {
  readonly data: RecordData;
  constructor(operation: RecordData["operation"], provider: string, attempt = 1) {
    this.data = {
      operation,
      provider: providerName(provider),
      attempt,
      stage: "prepare",
      at: Date.now(),
      durationMs: 0,
      result: "failed",
      inputs: 0,
      proposed: 0,
      saved: 0,
      duplicates: 0,
      rejected: 0,
    };
  }
  model(provider: string, name: string, fallback: boolean) {
    this.data.provider = providerName(provider);
    this.data.model = name.length <= 64 && knownModel.test(name) ? name : undefined;
    this.data.fallback = fallback;
    this.data.stage = "generate";
  }
  fail(error: unknown) {
    if (!(error instanceof Error)) {
      this.data.detail = "non_error";
      return;
    }
    // Never persist a provider message, validation path, stack or response.
    if (error.name === "StructuredAgentResponseError") {
      this.data.detail =
        "lastResponse" in error && error.lastResponse === "" ? "no_response" : "invalid_response";
    } else if (error.name === "ZodError") this.data.detail = "schema";
    else if ("code" in error) {
      if (error.code === "ENOSPC" || error.code === "SQLITE_FULL")
        this.data.detail = "storage_full";
      if (error.code === "SQLITE_BUSY") this.data.detail = "storage_busy";
      if (error.code === "EPERM" || error.code === "EACCES") this.data.detail = "access";
    }
    if (!this.data.detail) {
      if (/no persistence\.sessionId|unknown agent|agent not found/i.test(error.message))
        this.data.detail = "missing_session";
      else if (/quota|usage limit/i.test(error.message)) this.data.detail = "quota";
      else if (/overloaded|unavailable|model not found/i.test(error.message))
        this.data.detail = "unavailable";
      else if (/interrupt|cancel|abort/i.test(error.message)) this.data.detail = "interrupted";
      else this.data.detail = this.data.step === "run" ? "provider_error" : "unexpected";
    }
  }
  invalid(message: string) {
    this.data.result = "invalid";
    this.data.rejected++;
    if (/support|evidence/i.test(message)) this.data.detail = "grounding";
    else if (/quantity|number/i.test(message)) this.data.detail = "quantity";
    else if (/expired|matching memory/i.test(message)) this.data.detail = "stale";
    else if (/eligible/i.test(message)) this.data.detail = "eligibility";
    else this.data.detail = "conflict";
  }
  explain(reason: z.infer<typeof groundingReason>) {
    const counts: NonNullable<RecordData["grounding"]> = (this.data.grounding ??= {});
    counts[reason] = (counts[reason] ?? 0) + 1;
  }
  reject(reason: string) {
    this.data.rejected++;
    const code = rejected.safeParse(reason).data;
    if (code && !this.data.reasons?.includes(code)) (this.data.reasons ??= []).push(code);
  }
}
const limit = 64;
export class MemoryDiagnostics {
  private file: string;
  private queue = Promise.resolve();
  private failed = false;
  constructor(home: string) {
    this.file = join(home, "memory-diagnostics-v1.json");
  }
  private async read() {
    const stat = await lstat(this.file).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e;
      return undefined;
    });
    if (!stat) return [];
    if (!stat.isFile() || stat.size > 65536) throw Error("Invalid memory diagnostics file");
    const parsed = z
      .array(memoryDiagnostic)
      .max(limit)
      .safeParse(JSON.parse(await readFile(this.file, "utf8")));
    return parsed.success ? parsed.data : [];
  }
  async recent() {
    await this.queue;
    const diagnostics = await this.read().catch(() => {
      this.failed = true;
      return [];
    });
    return { diagnostics: diagnostics.slice(-5), diagnosticsFailed: this.failed };
  }
  private run(task: () => Promise<void>) {
    this.queue = this.queue
      .then(task)
      .then(() => {
        this.failed = false;
        return undefined;
      })
      .catch(() => {
        this.failed = true;
      });
    return this.queue;
  }
  record(trace: MemoryTrace) {
    trace.data.durationMs = Math.max(0, Date.now() - trace.data.at);
    return this.run(async () => {
      const entries = await this.read();
      entries.push(memoryDiagnostic.parse(trace.data));
      await writePrivateFileAtomic(this.file, JSON.stringify(entries.slice(-limit)));
    });
  }
  clear() {
    return this.run(async () => {
      await unlink(this.file).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== "ENOENT") throw e;
      });
    });
  }
}

export function failureKind(error: unknown) {
  if (!(error instanceof Error)) return "unknown";
  if (
    error.name === "AbortError" ||
    /cancel|abort|denied|forbidden|refus|policy|unauthoriz|permission|\b(?:401|403)\b/i.test(
      error.message,
    )
  )
    return "rejected";
  if (/ETIMEDOUT|timed? ?out/i.test(error.message)) return "timeout";
  if (/\b429\b|rate.?limit/i.test(error.message)) return "rate_limit";
  if (/\b(?:502|503|504|ECONNRESET|ECONNREFUSED)\b|fetch failed/i.test(error.message))
    return "transport";
  return "unknown";
}
