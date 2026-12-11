import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getNewPaseoRelease,
  parseNewPaseoRelease,
  selectNewPaseoRelease,
} from "./paseo-upstream-release";

const release = (tag_name: string, extras = {}) => ({
  tag_name,
  draft: false,
  prerelease: false,
  ...extras,
});

afterEach(() => vi.unstubAllGlobals());

describe("Paseo upstream release notice", () => {
  it("uses the installed app version and compares numeric components", () => {
    expect(parseNewPaseoRelease(release("v0.21.10"), "0.21.1")).toEqual({
      version: "0.21.10",
      url: "https://github.com/getpaseo/paseo/releases/tag/v0.21.10",
    });
    expect(parseNewPaseoRelease(release("v0.21.1"), "0.20.3")?.version).toBe("0.21.1");
  });

  it.each(["v0.21.1", "0.20.3", "v0.21.2-rc.1", "v00.99.0", "junk"])(
    "does not notify for %s",
    (tag) => expect(parseNewPaseoRelease(release(tag), "0.21.1")).toBeNull(),
  );

  it("ignores drafts, preview flags, and malformed responses", () => {
    expect(parseNewPaseoRelease(release("v0.22.0", { prerelease: true }), "0.21.1")).toBeNull();
    expect(parseNewPaseoRelease(release("v0.22.0", { draft: true }), "0.21.1")).toBeNull();
    expect(parseNewPaseoRelease({ tag_name: "v0.22.0" }, "0.21.1")).toBeNull();
  });

  it("compares the listed stable releases even when GitHub latest points to the older entry", () => {
    const releases = [
      release("v0.21.0"),
      release("v0.22.0", { prerelease: true }),
      release("v0.21.1"),
      release("v0.20.3"),
    ];
    expect(selectNewPaseoRelease(releases, "0.21.0")?.version).toBe("0.21.1");
    expect(selectNewPaseoRelease(releases, "0.21.1")).toBeNull();
  });

  it("uses each caller's installed version when checking the same GitHub release", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => [release("v0.21.1")],
      }),
    );
    const { signal } = new AbortController();
    await expect(getNewPaseoRelease(signal, "0.20.3")).resolves.toMatchObject({
      version: "0.21.1",
    });
    await expect(getNewPaseoRelease(signal, "0.21.1")).resolves.toBeNull();
    await expect(getNewPaseoRelease(signal, null)).resolves.toBeNull();
  });

  it("does not treat failed HTTP checks as updates", async () => {
    const fetcher = vi.fn().mockResolvedValue({ ok: false });
    vi.stubGlobal("fetch", fetcher);
    const { signal } = new AbortController();
    await expect(getNewPaseoRelease(signal, "0.21.1")).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledWith(
      "https://api.github.com/repos/getpaseo/paseo/releases?per_page=15",
      expect.objectContaining({ signal, credentials: "omit" }),
    );
  });
});
