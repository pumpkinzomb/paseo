import test from "node:test";
import assert from "node:assert/strict";
import { groupProviderSettings } from "./provider-settings-inventory.ts";

test("groups execution profiles under the real provider and preserves independent ACP providers", () => {
  assert.deepEqual(
    groupProviderSettings(["codex", "team-codex", "claude", "team-claude", "gemini-cli", "company-tool"], {
      "team-codex": { extends: "codex" },
      "team-claude": { extends: "claude" },
      "gemini-cli": { extends: "acp" },
      "company-tool": {},
    }),
    [
      { providerId: "codex", profileIds: ["team-codex"] },
      { providerId: "claude", profileIds: ["team-claude"] },
      { providerId: "gemini-cli", profileIds: [] },
      { providerId: "company-tool", profileIds: [] },
    ],
  );
});

test("does not show an orphaned alias as an independent provider", () => {
  assert.deepEqual(groupProviderSettings(["company-code", "new-provider"], {
    "company-code": { extends: "codex" },
  }), [{ providerId: "new-provider", profileIds: [] }]);
});

test("built-in self overrides keep a real provider", () => {
  assert.deepEqual(groupProviderSettings(["claude"], { claude: { extends: "claude" } }),
    [{ providerId: "claude", profileIds: [] }]);
});
