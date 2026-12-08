import { describe, expect, it } from "vitest";
import {
  planWorkspaceRecovery,
  type WorkspaceRecoveryDestination,
} from "./workspace-relocation-preflight";

const directory = "/Volumes/work disk/trader project";
const source = {
  serverId: "book",
  workspaceId: "trader",
  projectKey: "remote:github.com/team/trader",
  branch: "main",
};
const checkout = {
  isGit: true as const,
  repoRoot: directory,
  remoteUrl: "git@github.com:Team/Trader.git",
  branch: "main",
};
const destination: WorkspaceRecoveryDestination = {
  serverId: "mini",
  directory,
  exists: true,
  checkout,
};
const reconnect = (next = destination) =>
  planWorkspaceRecovery({ source, destination: next, action: "reconnect-git" });

describe("moved workspace preflight", () => {
  it("selects the Mini checkout with the same identity, and preserves history on Book", () => {
    expect(reconnect()).toEqual({
      ok: true,
      plan: {
        action: "reconnect-git",
        serverId: "mini",
        directory,
        source: { serverId: "book", workspaceId: "trader" },
        retainSourceHistory: true,
        transfersProviderSession: false,
      },
    });
    expect(reconnect({ ...destination, serverId: "book", exists: false })).toEqual({
      ok: false,
      reason: "folder-missing",
    });
  });

  it("does not take a path, folder name, parent directory or remote alone as checkout identity", () => {
    expect(reconnect({ ...destination, checkout: { ...checkout, remoteUrl: null } })).toMatchObject(
      { reason: "repository-unverified" },
    );
    expect(
      reconnect({
        ...destination,
        checkout: { ...checkout, remoteUrl: "https://github.com/Other/Trader.git" },
      }),
    ).toMatchObject({ reason: "different-checkout" });
    expect(
      reconnect({ ...destination, checkout: { ...checkout, branch: "another-branch" } }),
    ).toMatchObject({ reason: "different-checkout" });
    expect(reconnect({ ...destination, directory: `${directory}/another-folder` })).toMatchObject({
      reason: "different-checkout",
    });
  });

  it("uses a regular destination only when selected explicitly; an existing Git checkout is not altered", () => {
    expect(
      planWorkspaceRecovery({ source, destination, action: "open-separate-directory" }),
    ).toMatchObject({ reason: "not-a-plain-folder" });
    expect(
      planWorkspaceRecovery({
        source,
        destination: { ...destination, checkout: { isGit: false } },
        action: "open-separate-directory",
      }),
    ).toMatchObject({
      ok: true,
      plan: {
        action: "open-separate-directory",
        retainSourceHistory: true,
        transfersProviderSession: false,
      },
    });
  });
});
