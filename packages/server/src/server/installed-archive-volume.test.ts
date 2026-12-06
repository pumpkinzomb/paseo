import { expect, it } from "vitest";
import { mapArchivedDevice } from "./installed-archive-volume.js";

it("maps only the saved device when the same persisted volume and directory are found", () => {
  const map = mapArchivedDevice({ dev: 30, ino: 123 }, { dev: 29, ino: 123 }, "volume", "volume")!;
  expect(map({ dev: 30, ino: 90, bytes: "immutable" })).toEqual({
    dev: 29, ino: 90, bytes: "immutable",
  });
  expect(map({ dev: 31, ino: 12 })).toEqual({ dev: 31, ino: 12 });
});

it("does not rebind a legacy archive, substituted volume, or different directory", () => {
  const saved = { dev: 30, ino: 123 }, observed = { dev: 29, ino: 123 };
  expect(mapArchivedDevice(saved, observed, undefined, "volume")).toBeNull();
  expect(mapArchivedDevice(saved, observed, "volume", undefined)).toBeNull();
  expect(mapArchivedDevice(saved, observed, "volume", "other-volume")).toBeNull();
  expect(mapArchivedDevice(saved, { ...observed, ino: 124 }, "volume", "volume")).toBeNull();
});
