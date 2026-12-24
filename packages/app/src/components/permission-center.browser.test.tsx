import React from "react";
import { test, expect, vi, afterEach } from "vitest";
import { render, cleanup, fireEvent } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { i18n } from "@/i18n/i18next";
import { PermissionCenterSheet } from "./permission-center";

const navigate = vi.hoisted(() => vi.fn());
vi.mock("@/utils/navigate-to-agent", () => ({ navigateToAgent: navigate }));
vi.mock("@/stores/session-store", () => ({
  useSessionStore: (select: (state: unknown) => unknown) => select({ sessions: {} }),
}));
vi.mock("@/runtime/host-runtime", () => {
  const clients = new Map<string, unknown>();
  return {
    useHosts: () =>
      ["local", "remote", "old", "offline"].map((serverId) => ({ serverId, label: serverId })),
    useHostRuntimeIsConnected: (id: string) => id !== "offline",
    useHostRuntimeClient: (id: string) => {
      if (!clients.has(id))
        clients.set(id, {
          getDaemonConfig: async () => ({ config: { codexManagerFullAccess: true } }),
          collectDiagnostics: async () =>
            id === "old"
              ? {}
              : {
                  permissions: {
                    scanned: 20,
                    skipped: 0,
                    pending:
                      id === "remote"
                        ? [
                            {
                              agentId: "worker",
                              requestId: "ticket",
                              provider: "claude",
                              tool: "Bash",
                            },
                          ]
                        : [],
                    history:
                      id === "local"
                        ? [
                            {
                              agentId: "lead",
                              provider: "codex",
                              tool: "shell",
                              kind: "network",
                              count: 3,
                              last: 1,
                            },
                          ]
                        : [],
                  },
                },
        });
      return clients.get(id);
    },
  };
});
vi.mock("@/components/adaptive-modal-sheet", () => ({
  AdaptiveModalSheet: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SheetHeaderIconButton: () => null,
}));
afterEach(cleanup);
test("shows per-host history, pending and unavailable states and opens the correct remote session", async () => {
  await i18n.changeLanguage("ko");
  const close = vi.fn();
  const ui = render(
    <QueryClientProvider client={new QueryClient()}>
      <PermissionCenterSheet close={close} />
    </QueryClientProvider>,
  );
  expect(await ui.findByText(/네트워크 접근 × 3/)).toBeTruthy();
  expect(await ui.findByText(/연결되지 않아/)).toBeTruthy();
  expect(await ui.findByText(/호스트를 업데이트/)).toBeTruthy();
  expect(ui.getAllByText(/승인·응답 대기 · 0/)).toHaveLength(1);
  fireEvent.click(await ui.findByText(/claude · worker · Bash/));
  expect(close).toHaveBeenCalledOnce();
  expect(navigate).toHaveBeenCalledWith(
    expect.objectContaining({ serverId: "remote", agentId: "worker" }),
  );
});
