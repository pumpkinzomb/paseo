import { describe, expect, test } from "vitest";
import {
  isExactOfficialStorageRegistration,
  officialOwnerStorageAuthority,
} from "./official-owner-storage.js";

const expected = {
  home: "/private/fixture/home",
  hostId: "srv_fixture",
  version: "0.16.24",
  supervisorPid: 1234,
  uid: 501,
};
const lock = {
  pid: 1234,
  uid: 501,
  startedAt: "2026-11-22T00:00:00.000Z",
  hostname: "fixture",
  listen: "127.0.0.1:6768",
  serverId: "srv_fixture",
  desktopManaged: false,
};
const registered = {
  schemaVersion: 1,
  approved: true,
  home: expected.home,
  serverId: expected.hostId,
  version: expected.version,
  pid: lock.pid,
  listen: lock.listen,
  startedAt: lock.startedAt,
};

describe("official installed daemon owner storage", () => {
  test("accepts the exact official registration without changing desktop lifecycle ownership", () => {
    expect(isExactOfficialStorageRegistration(registered, expected, lock)).toBe(true);
  });
  test("requires current private registration identity, including live lock and loopback", () => {
    expect(isExactOfficialStorageRegistration(registered, expected, null)).toBe(false);
    expect(isExactOfficialStorageRegistration(registered, expected, { ...lock, pid: 1235 })).toBe(
      false,
    );
    expect(
      isExactOfficialStorageRegistration(registered, expected, {
        ...lock,
        startedAt: "not current",
      }),
    ).toBe(false);
    const unbound = "0.0.0.0:6768";
    expect(
      isExactOfficialStorageRegistration({ ...registered, listen: unbound }, expected, {
        ...lock,
        listen: unbound,
      }),
    ).toBe(false);
  });
  test("an ordinary source runner has no official installed native authorization", async () => {
    expect(await officialOwnerStorageAuthority(expected)).toBeUndefined();
  });
});
