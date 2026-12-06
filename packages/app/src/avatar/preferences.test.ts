import { afterEach, describe, expect, it } from "vitest";
import { AvatarPreferencesSchema, useAvatarPreferences } from "./preferences";
import { avatarOwnerKey } from "./model";
afterEach(() => useAvatarPreferences.setState({ faces: {} }));
describe("per-lead face choices", () => {
  it("starts unassigned and changes only the explicit owner", () => {
    const a = avatarOwnerKey("host", "a"),
      b = avatarOwnerKey("host", "b");
    const store = useAvatarPreferences.getState();
    expect(store.faces[a]).toBeUndefined();
    store.setFace(a, { packId: "sunny" });
    expect(useAvatarPreferences.getState().faces[b]).toBeUndefined();
    store.setFace(b, { packId: "sunny" });
    store.setFace(a, null);
    expect(useAvatarPreferences.getState().faces[a]).toBeUndefined();
    expect(useAvatarPreferences.getState().faces[b]?.packId).toBe("sunny");
  });
  it("rejects unknown face atlases and persisted emotional/runtime state", () => {
    expect(
      AvatarPreferencesSchema.safeParse({ faces: { a: { packId: "random-file" } } }).success,
    ).toBe(false);
    expect(AvatarPreferencesSchema.safeParse({ faces: {}, speaking: true }).success).toBe(false);
  });
});
