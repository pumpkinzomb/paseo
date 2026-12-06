import assert from "node:assert/strict";
import test from "node:test";
import {
  resolveExplorerLaunchInput,
  selectExplorerLaunchResult,
  selectExplorerNewTabShortcuts,
} from "./explorer-new-tab-input.ts";

test("explicit web URLs and localhost open on submit without filesystem lookup", () => {
  assert.deepEqual(resolveExplorerLaunchInput(" https://example.com/docs?q=a ", true), {
    url: "https://example.com/docs?q=a",
    searchQuery: "",
  });
  assert.deepEqual(resolveExplorerLaunchInput("localhost:3000/app", true), {
    url: "http://localhost:3000/app",
    searchQuery: "",
  });
  assert.deepEqual(resolveExplorerLaunchInput("[::1]:8080", true), {
    url: "http://[::1]:8080/",
    searchQuery: "",
  });
});

test("filesystem input and protocols other than HTTP(S) are never sent to the browser", () => {
  for (const value of [
    "src/components/New Tab.tsx",
    "file:///tmp/test",
    "javascript:alert(1)",
    "https://user:pass@example.com/",
    ".gitignore",
  ]) {
    assert.deepEqual(resolveExplorerLaunchInput(value, true), { url: null, searchQuery: value });
  }
  assert.deepEqual(resolveExplorerLaunchInput("example.com", false), {
    url: null,
    searchQuery: "example.com",
  });
});

test("enter prefers exact file matches over domain-shaped file names, then opens real URLs", () => {
  const json = resolveExplorerLaunchInput("package.json", true);
  const entries = [
    { path: "example-package.json", name: "example-package.json", directory: "" },
    { path: "app/package.json", name: "package.json", directory: "app" },
  ];
  assert.deepEqual(selectExplorerLaunchResult(json, entries), {
    kind: "file",
    path: "app/package.json",
  });
  assert.deepEqual(
    selectExplorerLaunchResult(resolveExplorerLaunchInput("example.com", true), []),
    {
      kind: "browser",
      url: "https://example.com/",
    },
  );
  assert.deepEqual(
    selectExplorerLaunchResult(resolveExplorerLaunchInput("example-", true), entries),
    {
      kind: "file",
      path: "example-package.json",
    },
  );
  assert.equal(selectExplorerLaunchResult(resolveExplorerLaunchInput("", true), []), null);
});

test("Explorer exposes only its five built-in shortcuts, in stable order", () => {
  const items = [
    "agent",
    "files",
    "changes",
    "avatar",
    "browser",
    "terminal-profile:test",
    "terminal",
    "plugin:test",
  ].map((id) => ({ id }));
  assert.deepEqual(
    selectExplorerNewTabShortcuts(items).map(({ id }) => id),
    ["terminal", "files", "changes", "browser", "avatar"],
  );
  assert.deepEqual(
    selectExplorerNewTabShortcuts(items.filter(({ id }) => id !== "browser")).map(({ id }) => id),
    ["terminal", "files", "changes", "avatar"],
  );
});
