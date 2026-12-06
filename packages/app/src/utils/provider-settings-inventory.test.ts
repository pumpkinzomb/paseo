import { describe, expect, it } from "vitest";
import { readProviderInventory } from "./provider-settings-inventory";

describe("provider settings inventory", () => {
  const entries = [
    { provider: "claude", source: "builtin" },
    { provider: "codex", source: "builtin" },
    { provider: "company", source: "custom" },
    { provider: "acp-tool", source: "custom" },
    { provider: "stale-conversation", source: "custom" },
    { provider: "orphan", source: "custom" },
  ];

  it("nests account variants and keeps independently configured ACP providers visible", () => {
    expect(
      readProviderInventory(entries, {
        company: { extends: "claude" },
        "acp-tool": { extends: "acp" },
        orphan: { extends: "unknown" },
      }),
    ).toEqual([
      { providerId: "claude", profileIds: ["company"] },
      { providerId: "codex", profileIds: [] },
      { providerId: "acp-tool", profileIds: [] },
    ]);
  });

  it("does not promote unverified custom entries when the host config is missing", () => {
    expect(readProviderInventory(entries, undefined)).toEqual([
      { providerId: "claude", profileIds: [] },
      { providerId: "codex", profileIds: [] },
    ]);
  });
});
