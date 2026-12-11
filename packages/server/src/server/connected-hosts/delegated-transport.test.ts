import { expect, test } from "vitest";
import { protectsDelegatedOperationCredential } from "./index.js";

test("does not allow delegated credentials over plaintext LAN and requires strictly verified configured SSH hosts", () => {
  expect(protectsDelegatedOperationCredential("192.168.1.10:6767")).toBe(false);
  expect(protectsDelegatedOperationCredential("ws://workstation.local:6767/ws")).toBe(false);
  expect(protectsDelegatedOperationCredential("127.0.0.1:6767")).toBe(true);
  expect(protectsDelegatedOperationCredential("wss://workstation.local/ws")).toBe(true);
  expect(protectsDelegatedOperationCredential("ssh://mini.local")).toBe(true);
});
