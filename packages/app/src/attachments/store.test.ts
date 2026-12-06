import { afterEach, describe, expect, it, vi } from "vitest";
import { __setAttachmentStoreForTests, getAttachmentStore } from "./store";
import { isElectronRuntime } from "@/desktop/host";
import { createDesktopAttachmentBridge } from "@/desktop/attachments/desktop-attachment-bridge";

vi.mock("@/desktop/host", async (load) => ({
  ...(await load<typeof import("@/desktop/host")>()),
  isElectronRuntime: vi.fn(() => false),
}));
vi.mock("@/desktop/attachments/desktop-attachment-bridge", async (load) => ({
  ...(await load<typeof import("@/desktop/attachments/desktop-attachment-bridge")>()),
  createDesktopAttachmentBridge: vi.fn(),
}));

describe("attachment store", () => {
  afterEach(() => {
    __setAttachmentStoreForTests(null);
    vi.resetAllMocks();
  });

  it("creates the default web attachment store without runtime module resolution errors", async () => {
    const store = await getAttachmentStore();

    expect(store.storageType).toBe("web-indexeddb");
  });
  it("recovers a desktop store initialization failure without reloading the composer", async () => {
    vi.mocked(isElectronRuntime).mockReturnValue(true);
    vi.mocked(createDesktopAttachmentBridge)
      .mockImplementationOnce(() => {
        throw new Error("Desktop attachment bridge temporarily unavailable");
      })
      .mockReturnValue({} as ReturnType<typeof createDesktopAttachmentBridge>);

    const first = getAttachmentStore();
    const simultaneous = getAttachmentStore();
    await expect(first).rejects.toThrow("temporarily unavailable");
    await expect(simultaneous).rejects.toThrow("temporarily unavailable");
    expect(createDesktopAttachmentBridge).toHaveBeenCalledTimes(1);

    const recovered = await getAttachmentStore();
    expect(recovered.storageType).toBe("desktop-file");
    expect(await getAttachmentStore()).toBe(recovered);
    expect(createDesktopAttachmentBridge).toHaveBeenCalledTimes(2);
  });
});
