import { beforeEach, expect, it, vi } from "vitest";
import { openStartupRecoveryWindow } from "./startup-recovery-window.js";

const ports = vi.hoisted(() => ({
  create: vi.fn(),
  loadURL: vi.fn(async (_url: string) => {}),
  show: vi.fn(),
  relaunch: vi.fn(),
  exit: vi.fn(),
  events: vi.fn(),
  denyNewWindows: vi.fn(),
}));

vi.mock("electron", () => ({
  app: {
    whenReady: async () => {},
    getLocale: () => "ko-KR",
    relaunch: ports.relaunch,
    exit: ports.exit,
  },
  BrowserWindow: class {
    constructor(options: unknown) {
      ports.create(options);
    }
    webContents = { on: ports.events, setWindowOpenHandler: ports.denyNewWindows };
    on() {}
    loadURL = ports.loadURL;
    show = ports.show;
  },
}));

beforeEach(() => vi.clearAllMocks());

it("opens an isolated localized recovery window and permits only a one-time retry", async () => {
  await openStartupRecoveryWindow("registered-server");
  expect(ports.create).toHaveBeenCalledWith(
    expect.objectContaining({
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
    }),
  );
  const page = decodeURIComponent(ports.loadURL.mock.calls[0]![0]);
  expect(page).toContain("내부 서버에 연결할 수 없어요");
  expect(page).toContain("default-src 'none'");
  expect(ports.show).toHaveBeenCalledOnce();
  expect(ports.denyNewWindows.mock.calls[0]![0]()).toEqual({ action: "deny" });
  const navigate = ports.events.mock.calls.find(([event]) => event === "will-navigate")![1];
  const event = { preventDefault: vi.fn() };
  navigate(event, "https://example.com/");
  expect(event.preventDefault).toHaveBeenCalledOnce();
  expect(ports.relaunch).not.toHaveBeenCalled();
  navigate(event, "https://paseo-startup.invalid/retry");
  navigate(event, "https://paseo-startup.invalid/retry");
  expect(ports.relaunch).toHaveBeenCalledOnce();
  expect(ports.exit).toHaveBeenCalledExactlyOnceWith(0);
});

it("uses different recovery instructions when update verification fails", async () => {
  await openStartupRecoveryWindow("installed-update");
  const page = decodeURIComponent(ports.loadURL.mock.calls[0]![0]);
  expect(page).toContain("업데이트 상태를 확인하지 못했어요");
  expect(page).not.toContain("내부 서버에 연결할 수 없어요");
});
