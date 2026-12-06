import { describe, expect, it } from "vitest";
import { resolveSidebarHostScope } from "./sidebar-host-scope";

const defaults = {
  serverIds: ["mini", "book"],
  hostFilters: [] as string[],
  registryLoaded: true,
  desktop: true,
  localServerId: "book",
};

describe("desktop sidebar host scope", () => {
  it.each(["book", "mini"])("defaults to the actual local host (%s)", (localServerId) => {
    expect(resolveSidebarHostScope({ ...defaults, localServerId })).toEqual([localServerId]);
  });

  it("does not show remote rows while the local host is unknown or not registered", () => {
    expect(resolveSidebarHostScope({ ...defaults, localServerId: null })).toEqual([]);
    expect(resolveSidebarHostScope({ ...defaults, serverIds: ["mini"] })).toEqual([]);
  });

  it("switches to one explicitly selected host without mixing in the local host", () => {
    expect(resolveSidebarHostScope({ ...defaults, hostFilters: ["mini"] })).toEqual(["mini"]);
    expect(resolveSidebarHostScope({
      ...defaults, hostFilters: ["mini"], serverIds: ["book"], registryLoaded: false,
    })).toEqual([]);
  });

  it("defaults back to this host for stale or legacy mixed selections", () => {
    expect(resolveSidebarHostScope({ ...defaults, hostFilters: ["gone"] })).toEqual(["book"]);
    expect(resolveSidebarHostScope({ ...defaults, hostFilters: ["book", "mini"] })).toEqual(["book"]);
  });

  it("preserves the connected-host view on clients without a local daemon", () => {
    const web = { ...defaults, desktop: false, localServerId: null };
    expect(resolveSidebarHostScope(web)).toEqual(["mini", "book"]);
    expect(resolveSidebarHostScope({ ...web, hostFilters: ["mini"] })).toEqual(["mini"]);
    expect(resolveSidebarHostScope({ ...web, hostFilters: ["gone"] })).toEqual(["mini", "book"]);
  });
});
