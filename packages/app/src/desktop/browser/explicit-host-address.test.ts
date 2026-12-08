import { describe, expect, it } from "vitest";
import { resolveExplicitHostAddress as resolve } from "./explicit-host-address";
import {
  createBrowserRecord,
  normalizeBrowserIndexState,
  sanitizeBrowsersForPersist,
} from "./store/state";

const hosts = [
  { serverId: "srv-mini", label: "MacMini", aliases: ["121.21.33.44", "::ffff:10.0.0.1"] },
  { serverId: "srv-book", label: "Mac Book" },
];

describe("explicit preview host addresses", () => {
  it.each([
    ["@macmini:3170", "srv-mini", "http://localhost:3170/"],
    ["@host:121.21.33.44:3000/a?x=1#ok", "srv-mini", "http://localhost:3000/a?x=1#ok"],
    ["@[::ffff:10.0.0.1]:3456", "srv-mini", "http://localhost:3456/"],
    ["@Mac Book https://192.168.1.20:3000/path", "srv-book", "https://192.168.1.20:3000/path"],
    ["@srv-mini http://[::1]:3000", "srv-mini", "http://[::1]:3000/"],
  ])("resolves %s without depending on the displaying workspace", (raw, serverId, url) => {
    expect(resolve(raw, hosts)).toEqual({ kind: "host", serverId, url });
  });

  it("keeps ordinary web addresses and file searches separate", () => {
    expect(resolve("http://121.21.33.44:3000", hosts)).toEqual({ kind: "ordinary" });
    expect(resolve("src/index.ts", hosts)).toEqual({ kind: "ordinary" });
    expect(resolve("@scope/package/src/index.ts", hosts)).toEqual({ kind: "ordinary" });
  });

  it.each([
    "@macmini:0",
    "@macmini:65536",
    "@macmini file:///dev/null",
    "@macmini http://u:p@localhost:3000",
    "@macmini http://localhost:0",
    "@macmini:3000/a b",
  ])("rejects malformed or disallowed %s", (raw) => {
    expect(resolve(raw, hosts)).toEqual({ kind: "invalid" });
  });

  it("doesn't infer unregistered hosts or guess among duplicate aliases", () => {
    expect(resolve("@somewhere:3000", hosts)).toEqual({ kind: "unknown" });
    expect(resolve("@MacMini:3000", [...hosts, { serverId: "other", label: "macmini" }])).toEqual({
      kind: "ambiguous",
    });
    expect(
      resolve("@srv-mini:3000", [...hosts, { serverId: "other", label: "srv-mini" }]),
    ).toMatchObject({ kind: "host", serverId: "srv-mini" });
  });

  it("restores the selected host ID, not the display host or current label", () => {
    const explicit = createBrowserRecord({
      browserId: "tab",
      initialUrl: "http://localhost:3170/",
      routingServerId: "srv-mini",
      routingMode: "host",
      now: 0,
    });
    const legacy = createBrowserRecord({
      browserId: "old",
      initialUrl: "https://example.com",
      now: 0,
    });
    const restored = normalizeBrowserIndexState(
      sanitizeBrowsersForPersist({
        browsersById: { tab: explicit, old: legacy },
      }),
    );
    expect(restored.browsersById.tab).toMatchObject({
      routingServerId: "srv-mini",
      routingMode: "host",
    });
    expect(restored.browsersById.old).not.toHaveProperty("routingServerId");
  });
});

it("accepts a registered display name containing spaces in port shorthand", () => {
  const displayHosts = [{ serverId: "srv_mini", label: "Mac mini" }];
  expect(resolve("@Mac mini:3170", displayHosts)).toEqual({
    kind: "host",
    serverId: "srv_mini",
    url: "http://localhost:3170/",
  });
  expect(resolve("@Other mini:3170", displayHosts)).toEqual({ kind: "unknown" });
});
