import { afterEach, expect, it, vi } from "vitest";
import { AttachmentOperationTimeout, traceAttachmentOperation } from "./operation-diagnostics";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("warns once on a stalled write but still delivers its result when it completes", async () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  let finish!: (value: string) => void;
  const write = traceAttachmentOperation(
    "copy-picked-file",
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await vi.advanceTimersByTimeAsync(30_000);
  expect(warn).toHaveBeenCalledExactlyOnceWith("[AttachmentPipeline] Pending", "copy-picked-file");
  finish("fixture");
  await expect(write).resolves.toBe("fixture");
  expect(info).toHaveBeenCalledExactlyOnceWith(
    "[AttachmentPipeline] Recovered",
    "copy-picked-file",
  );
});

it("does not log details of an attachment error and clears the pending warning", async () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const error = new Error("private attachment file");
  await expect(
    traceAttachmentOperation("read-managed-file", async () => {
      throw error;
    }),
  ).rejects.toBe(error);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(warn).toHaveBeenCalledExactlyOnceWith("[AttachmentPipeline] Failed", "read-managed-file");
});

it("releases the wait without retrying or publishing a late result", async () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  let finish!: (value: string) => void;
  const action = vi.fn(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const result = traceAttachmentOperation("copy-picked-file", action);
  const rejected = expect(result).rejects.toBeInstanceOf(AttachmentOperationTimeout);
  await vi.advanceTimersByTimeAsync(45_000);
  await rejected;
  finish("late fixture");
  expect(action).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls).toEqual([
    ["[AttachmentPipeline] Pending", "copy-picked-file"],
    ["[AttachmentPipeline] Failed", "copy-picked-file"],
  ]);
});
