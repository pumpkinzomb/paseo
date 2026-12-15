import { describe, expect, it, vi } from "vitest";
import {
  canConnectMuseFromUsage,
  isMuseConnectAvailable,
  startProviderLogin,
} from "./provider-login";

const notice = "Run `muse login` or set META_API_KEY";

describe("Muse Code connect", () => {
  it("shows Connect only for the built-in Muse auth-required diagnostic", () => {
    expect(isMuseConnectAvailable("muse", notice)).toBe(true);
    expect(isMuseConnectAvailable("muse", `${notice}.`)).toBe(true);
    expect(isMuseConnectAvailable("muse", "Update Muse Code")).toBe(false);
    expect(isMuseConnectAvailable("muse", null)).toBe(false);
    expect(isMuseConnectAvailable("codex", notice)).toBe(false);
  });

  it("spawns a fixed Muse login on the selected host, outside the checkout", async () => {
    const fetchWorkspaces = vi.fn().mockResolvedValue({
      entries: [
        { id: "hidden", internal: true, projectRootPath: "/discard" },
        { id: "on-selected-host", workspaceDirectory: "/external/repo" },
      ],
    });
    const createTerminal = vi.fn().mockResolvedValue({ terminal: { id: "auth", cwd: "/" } });
    await expect(
      startProviderLogin("muse", { fetchWorkspaces, createTerminal }, "empty", "failed"),
    ).resolves.toEqual({ id: "auth", cwd: "/" });
    expect(createTerminal).toHaveBeenCalledExactlyOnceWith("/", "Muse Code login", undefined, {
      workspaceId: "on-selected-host",
      command: "muse",
      args: ["login"],
    });
  });

  it("never creates a workspace or opens an unrelated terminal when no safe workspace is returned", async () => {
    const fetchWorkspaces = vi.fn().mockResolvedValue({
      entries: [
        { id: "ending", archivingAt: "now", projectRootPath: "/discard" },
        { id: "relative", projectRootPath: "relative" },
      ],
    });
    const createTerminal = vi.fn();
    await expect(
      startProviderLogin("muse", { fetchWorkspaces, createTerminal }, "empty", "failed"),
    ).rejects.toThrow("empty");
    expect(createTerminal).not.toHaveBeenCalled();
  });
});

describe("Muse usage card connection action", () => {
  const offline = {
    provider: "muse",
    enabled: true,
    status: "error",
    error: "Run `muse login` or set META_API_KEY",
  } as const;

  it("only offers login for an enabled built-in Muse account with a confirmed login error", () => {
    expect(canConnectMuseFromUsage("muse", offline)).toBe(true);
    expect(canConnectMuseFromUsage("muse", undefined)).toBe(false);
    expect(canConnectMuseFromUsage("muse", { ...offline, error: "No usage quota reported" })).toBe(
      false,
    );
    expect(canConnectMuseFromUsage("muse", { ...offline, status: "ready" })).toBe(false);
    expect(canConnectMuseFromUsage("muse", { ...offline, enabled: false })).toBe(false);
    expect(canConnectMuseFromUsage("codex", offline)).toBe(false);
  });
});

it("opens the OpenCode Console device flow on the selected host without using a project cwd", async () => {
  const fetchWorkspaces = vi
    .fn()
    .mockResolvedValue({ entries: [{ id: "selected", workspaceDirectory: "/project" }] });
  const createTerminal = vi.fn().mockResolvedValue({ terminal: { id: "auth", cwd: "/" } });
  await startProviderLogin("opencode-go", { fetchWorkspaces, createTerminal }, "empty", "failed");
  expect(createTerminal).toHaveBeenCalledExactlyOnceWith("/", "OpenCode Console", undefined, {
    workspaceId: "selected",
    command: "opencode",
    args: ["auth", "login", "opencode", "--method", "device"],
  });
});
