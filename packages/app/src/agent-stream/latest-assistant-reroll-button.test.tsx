// @vitest-environment jsdom
import type { ReactNode } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { LatestAssistantRerollButton } from "./latest-assistant-reroll-button";

const fakes = vi.hoisted(() => ({
  confirm: vi.fn(),
  generate: vi.fn(),
  select: vi.fn(),
  refresh: vi.fn(),
  toast: vi.fn(),
}));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("react-native", () => {
  const Container = ({ children }: { children: ReactNode }) => <div>{children}</div>;
  return { Modal: Container, ScrollView: Container, Text: Container, View: Container };
});
vi.mock("react-native-unistyles", () => ({ StyleSheet: { create: () => ({}) } }));
vi.mock("lucide-react-native/icons/rotate-cw", () => ({ default: () => null }));
vi.mock("@/components/ui/density-icon", () => ({ DensityIcon: () => null }));
vi.mock("@/components/ui/pane-content-toolbar", () => ({
  ToolbarButton: ({ label, onPress }: { label: string; onPress(): void }) => (
    <button type="button" onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("@/components/turn-action-button", () => ({
  TurnActionButton: ({ label, onPress }: { label: string; onPress(): void }) => (
    <button type="button" onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("@/components/ui/button", () => ({
  Button: ({ children, onPress }: { children: ReactNode; onPress(): void }) => (
    <button type="button" onClick={onPress}>
      {children}
    </button>
  ),
}));
vi.mock("@/utils/confirm-dialog", () => ({ confirmDialog: fakes.confirm }));
vi.mock("@/contexts/toast-context", () => ({ useToast: () => ({ error: fakes.toast }) }));
vi.mock("@/runtime/host-runtime", () => ({
  getHostRuntimeStore: () => ({ fetchAgentTimeline: fakes.refresh }),
}));

const props = {
  client: {
    regenerateAnswer: fakes.generate,
    selectRegeneratedAnswer: fakes.select,
  } as unknown as DaemonClient,
  provider: "fixture-provider",
  model: "exact-model",
  serverId: "server",
  agentId: "agent",
  messageId: "original",
  boundary: { epoch: "epoch", seq: 2 },
};

beforeEach(() => {
  vi.resetAllMocks();
  fakes.confirm.mockResolvedValue(true);
  fakes.generate.mockResolvedValue({
    token: "alternative",
    model: props.model,
    text: "new answer",
  });
});
afterEach(cleanup);

function clickReroll() {
  fireEvent.click(screen.getByRole("button", { name: "rewind.actions.reroll" }));
}

test("shows the retained tool notice only in the post-tool reroll confirmation", async () => {
  fakes.confirm.mockResolvedValueOnce(false);
  render(<LatestAssistantRerollButton {...props} preservesToolActions />);
  expect(screen.queryByText("rewind.answerActions.preserveActions")).toBeNull();
  clickReroll();
  await waitFor(() =>
    expect(fakes.confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining("rewind.answerActions.preserveActions"),
      }),
    ),
  );
  expect(fakes.generate).not.toHaveBeenCalled();
});

test("uses the exact current native provider and preserves the original until separately selected", async () => {
  render(
    <>
      <div>original answer</div>
      <LatestAssistantRerollButton {...props} />
    </>,
  );
  clickReroll();
  await screen.findByText("new answer");
  expect(fakes.confirm).toHaveBeenCalledWith(
    expect.objectContaining({
      message: expect.stringContaining("fixture-provider · exact-model"),
    }),
  );
  expect(fakes.generate).toHaveBeenCalledWith({
    agentId: "agent",
    messageId: "original",
    boundary: props.boundary,
    expectedProvider: props.provider,
    expectedModel: props.model,
  });
  expect(screen.getByText("original answer")).toBeTruthy();
  expect(fakes.select).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "rewind.keepOriginal" }));
  expect(screen.queryByText("new answer")).toBeNull();
  expect(fakes.select).not.toHaveBeenCalled();

  clickReroll();
  await screen.findByText("new answer");
  fireEvent.click(screen.getByRole("button", { name: "rewind.useAnswer" }));
  await waitFor(() => expect(fakes.refresh).toHaveBeenCalledOnce());
  expect(fakes.select).toHaveBeenCalledWith({
    agentId: "agent",
    messageId: "original",
    boundary: props.boundary,
    token: "alternative",
  });
});

test("surfaces an exact provider failure without selecting or refreshing", async () => {
  fakes.generate.mockRejectedValue(new Error("Native sample attempted a tool."));
  render(<LatestAssistantRerollButton {...props} />);
  clickReroll();
  await waitFor(() =>
    expect(fakes.toast).toHaveBeenCalledWith(
      "fixture-provider · exact-model: Native sample attempted a tool.",
    ),
  );
  expect(fakes.select).not.toHaveBeenCalled();
  expect(fakes.refresh).not.toHaveBeenCalled();
});
