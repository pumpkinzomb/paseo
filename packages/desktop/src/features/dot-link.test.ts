import { expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { dotLink, stopDot } from "./dot-link.js";
const mock = vi.hoisted(() => ({
  dir: "",
  home: "a",
  spawn: vi.fn(),
  install: vi.fn(),
  ready: vi.fn(),
  route: vi.fn(),
  clear: vi.fn(),
  secure: true,
}));
vi.mock("electron", () => ({
  app: { getPath: () => mock.dir },
  safeStorage: {
    isEncryptionAvailable: () => mock.secure,
    getSelectedStorageBackend: () => "secret",
    encryptString: (v: string) => Buffer.from(Buffer.from(v).toString("base64")),
    decryptString: (v: Buffer) => Buffer.from(v.toString(), "base64").toString(),
  },
}));
vi.mock("../daemon/daemon-manager.js", () => ({ getPaseoHome: () => mock.home }));
vi.mock("node:child_process", async (load) => ({
  ...(await load<typeof import("node:child_process")>()),
  spawn: mock.spawn,
}));
vi.mock("./dot-runtime.js", async (load) => ({
  ...(await load<typeof import("./dot-runtime.js")>()),
  installClient: mock.install,
  ready: mock.ready,
}));
vi.mock("@getpaseo/server/dot-link", () => ({
  dotRoute: mock.route,
  clearDot: mock.clear,
  openDot: async () => ({ url: "http://127.0.0.1:10000/private", close: vi.fn() }),
}));
it("restores only the local profile, passes no key in argv and forgets a disconnected account", async () => {
  mock.dir = await mkdtemp(join(tmpdir(), "dot-desktop-"));
  mock.install.mockImplementation(async (dir: string) => {
    await mkdir(dir, { recursive: true });
    return join(await mkdtemp(join(dir, "client-")), "bin");
  });
  mock.spawn.mockImplementation(() => Object.assign(new EventEmitter(), { kill: vi.fn() }));
  const input = {
    action: "connect",
    key: "sk-test-for-fixture-only-000000000",
    tunnel: "tunnel_test00000000000000",
  };
  try {
    mock.secure = false;
    expect(await dotLink(input)).toBe("error");
    expect(mock.spawn).not.toHaveBeenCalled();
    mock.secure = true;
    expect(await dotLink(input)).toBe("offline");
    expect(mock.spawn.mock.calls[0][1].join(" ")).not.toContain(input.key);
    mock.ready.mockResolvedValue(true);
    expect(await dotLink({ action: "status" })).toBe("online");
    mock.route.mockResolvedValue({ id: "x" });
    expect(await dotLink({ action: "status" })).toBe("paired");
    stopDot();
    mock.home = "b";
    expect(await dotLink({ action: "retry" })).toBe("off");
    mock.home = "a";
    expect(await dotLink({ action: "retry" })).toBe("paired");
    expect(await dotLink({ action: "disconnect" })).toBe("off");
    expect(mock.clear).toHaveBeenCalledWith("a");
    expect(await dotLink({ action: "retry" })).toBe("off");
    expect(mock.spawn).toHaveBeenCalledTimes(2);
  } finally {
    stopDot();
    await rm(mock.dir, { recursive: true, force: true });
  }
});
