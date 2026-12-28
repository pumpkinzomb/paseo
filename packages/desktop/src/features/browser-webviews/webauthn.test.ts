import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { expect, it, vi } from "vitest";
import { chooseAccount, platformGroup, registerPasskeyPicker } from "./webauthn.js";

function fixture() {
  const session = new EventEmitter();
  const frame = { url: "https://app.example.org/login", detached: false };
  const source = { mainFrame: frame, session, isFocused: () => true, isDestroyed: () => false };
  const ask = vi.fn(async () => ({ response: 1 }));
  const owner = { window: source, source, korean: true, ask };
  const details = {
    frame,
    relyingPartyId: "example.org",
    accounts: [
      { credentialId: "id-first", name: "first" },
      { credentialId: "id-second", name: "second" },
    ],
  };
  const args = [source, owner, details] as unknown as Parameters<typeof chooseAccount>;
  return { args, ask, details, frame, session };
}
it("returns the selected handle only to Electron and does not print it in the dialog", async () => {
  const { args, ask } = fixture();
  expect(await chooseAccount(...args)).toBe("id-second");
  expect(ask).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ buttons: ["first", "second", "취소"], cancelId: 2, defaultId: 2 }),
  );
});
it("cancels a stale frame and another relying party", async () => {
  const { args, ask, frame } = fixture();
  ask.mockImplementation(async () => {
    frame.url = "https://app.example.org/next";
    return { response: 0 };
  });
  expect(await chooseAccount(...args)).toBeUndefined();
  frame.url = "https://fakeexample.org";
  expect(await chooseAccount(...args)).toBeUndefined();
  expect(ask).toHaveBeenCalledOnce();
});
it("always resolves the native callback once on cancellation and failure", async () => {
  const { args, session, ask, details } = fixture();
  for (let i = 0; i < 2; i++) registerPasskeyPicker(args[0], args[1], () => args[0]);
  expect(session.listenerCount("select-webauthn-account")).toBe(1);
  ask.mockRejectedValueOnce(new Error("closed"));
  for (const request of [details, { ...details, frame: null }]) {
    const callback = vi.fn();
    session.emit("select-webauthn-account", {}, request, callback);
    await vi.waitFor(() => expect(callback).toHaveBeenCalledOnce());
    expect(callback).toHaveBeenCalledWith(undefined);
  }
});
it("only enables the signed device group with a matching distribution profile", () => {
  const { authorize, prepare } = createRequire(import.meta.url)(
    "../../../scripts/webauthn-profile.cjs",
  );
  const team = "A123456789",
    bundle = "sh.paseo.local",
    future = "2099-01-01";
  const rules = {
    "com.apple.application-identifier": team + "." + bundle,
    "com.apple.developer.team-identifier": team,
    "keychain-access-groups": [team + ".*"],
  };
  const group = authorize(rules, team, bundle, future);
  expect(platformGroup({ nekoWebAuthnGroup: group })).toBe(team + "." + bundle + ".webauthn");
  expect(platformGroup({ nekoWebAuthnGroup: team + ".*" })).toBeUndefined();
  expect(prepare(team, bundle, undefined)).toBeNull();
  expect(() => authorize(rules, team, bundle, "2001-01-01")).toThrow();
  for (const change of [
    { "get-task-allow": true },
    { "keychain-access-groups": [] },
    { "com.apple.application-identifier": "unrelated" },
  ])
    expect(() => authorize({ ...rules, ...change }, team, bundle, future)).toThrow();
});
