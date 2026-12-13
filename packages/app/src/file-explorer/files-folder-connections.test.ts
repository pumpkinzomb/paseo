import { beforeEach, expect, test } from "vitest";
import {
  filesFolderConnectionKey,
  savedFoldersForRoom,
  useFilesFolderConnections,
} from "./files-folder-connections";

const room = filesFolderConnectionKey("book", "lead-room", "/starting/checkout");
const book = { serverId: "book", directory: "/projects/alpha", label: "MacBook" };
const mini = { serverId: "mini", directory: "/projects/alpha", label: "Mac mini" };
const store = useFilesFolderConnections.getState;

beforeEach(async () => {
  await useFilesFolderConnections.persist.rehydrate();
  useFilesFolderConnections.setState({ connections: {}, folders: {} });
});

test("remembers the same path on two hosts, selects one exactly, and detaches only that item", () => {
  store().setConnection(room, book);
  store().setConnection(room, mini);
  expect(savedFoldersForRoom(store(), room)).toEqual([book, mini]);
  expect(store().connections[room]).toEqual(mini);
  store().setConnection(room, book);
  expect(store().connections[room]).toEqual(book);
  store().disconnectFolder(room, book);
  expect(savedFoldersForRoom(store(), room)).toEqual([mini]);
  expect(store().connections[room]).toBeUndefined();
  expect(savedFoldersForRoom(store(), "other-session")).toEqual([]);
});

test("a saved single-folder connection is retained when returning to the original working folder", () => {
  useFilesFolderConnections.setState({ connections: { [room]: mini }, folders: {} });
  expect(savedFoldersForRoom(store(), room)).toEqual([mini]);
  store().setConnection(room, null);
  expect(store().connections[room]).toBeUndefined();
  expect(savedFoldersForRoom(store(), room)).toEqual([mini]);
});
