// @vitest-environment jsdom
import type { ReactNode } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AgentCapabilityFlags } from "@getpaseo/protocol/agent-types";
import type { AssistantMessageItem, ToolCallItem, UserMessageItem } from "@/types/stream";
import { LatestAssistantAnswerActions } from "./latest-assistant-answer-actions";
import { getLaterAnswerContext } from "./later-answer-context";
import { getPlainAssistantTurnIssue } from "./plain-assistant-turn";

const fakes = vi.hoisted(() => ({ edit: vi.fn(), refresh: vi.fn(), confirm: vi.fn() }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("react-native", () => {
  const Container = ({ children }: { children: ReactNode }) => <div>{children}</div>;
  return { Modal: Container, Text: Container, View: Container };
});
vi.mock("react-native-unistyles", () => ({ StyleSheet: { create: () => ({}) } }));
vi.mock("lucide-react-native", () => ({ Pencil: () => null, RotateCw: () => null }));
vi.mock("lucide-react-native/icons/pencil", () => ({ default: () => null }));
vi.mock("lucide-react-native/icons/rotate-cw", () => ({ default: () => null }));
vi.mock("@/components/ui/density-icon", () => ({ DensityIcon: () => null }));
vi.mock("@/components/ui/pane-content-toolbar", () => ({
  ToolbarButton: ({
    label,
    onPress,
    disabled,
    tooltip,
  }: {
    label: string;
    onPress(): void;
    disabled?: boolean;
    tooltip?: string;
  }) => (
    <button
      type="button"
      aria-label={label}
      aria-disabled={disabled}
      title={tooltip}
      onClick={disabled ? undefined : onPress}
    />
  ),
}));
vi.mock("@/components/turn-action-button", () => ({
  TurnActionButton: ({
    label,
    onPress,
    disabled,
    tooltip,
  }: {
    label: string;
    onPress(): void;
    disabled?: boolean;
    tooltip?: string;
  }) => (
    <button
      type="button"
      aria-label={label}
      aria-disabled={disabled}
      title={tooltip}
      onClick={disabled ? undefined : onPress}
    />
  ),
}));
vi.mock("@/components/ui/button", () => ({
  Button: ({
    children,
    onPress,
    disabled,
  }: {
    children: ReactNode;
    onPress(): void;
    disabled: boolean;
  }) => (
    <button type="button" onClick={onPress} disabled={disabled}>
      {children}
    </button>
  ),
}));
vi.mock("@/components/ui/text-input", async () => {
  const { useCallback, useImperativeHandle, useRef } = await import("react");
  return {
    EditingTextInput: ({
      ref,
      initialValue,
      onChangeText,
      accessibilityLabel,
    }: {
      ref: import("react").Ref<{ getText(): string }>;
      initialValue: string;
      onChangeText(text: string): void;
      accessibilityLabel: string;
    }) => {
      const text = useRef(initialValue);
      useImperativeHandle(ref, () => ({ getText: () => text.current }), []);
      const change = useCallback(
        (event: import("react").ChangeEvent<HTMLTextAreaElement>) => {
          text.current = event.currentTarget.value;
          onChangeText(text.current);
        },
        [onChangeText],
      );
      return (
        <textarea aria-label={accessibilityLabel} defaultValue={initialValue} onChange={change} />
      );
    },
  };
});
vi.mock("@/utils/confirm-dialog", () => ({ confirmDialog: fakes.confirm }));
vi.mock("@/runtime/host-runtime", () => ({
  getHostRuntimeStore: () => ({ fetchAgentTimeline: fakes.refresh }),
}));
vi.mock("./latest-assistant-omit-button", () => ({
  LatestAssistantOmitButton: () => <div>omit-action</div>,
}));
vi.mock("./latest-assistant-reroll-button", () => ({
  LatestAssistantRerollButton: ({ provider, model }: { provider: string; model: string }) => (
    <div data-provider={provider} data-model={model}>
      reroll-action
    </div>
  ),
}));

const assistant: AssistantMessageItem = {
  kind: "assistant_message",
  id: "display-id",
  messageId: "source-answer",
  timelineCursor: { epoch: "epoch", seq: 4, anchorSeq: 4 },
  turnId: "turn",
  text: "original answer",
  timestamp: new Date(0),
};
const prompt: UserMessageItem = {
  kind: "user_message",
  id: "prompt",
  turnId: assistant.turnId,
  confirmedPlainUserText: true,
  text: "my prompt",
  timestamp: new Date(0),
};

test("explains a canonical child result without enabling operations or trusting a display label", () => {
  const delivery = {
    kind: "tool_call",
    id: "delivery",
    timelineCursor: { epoch: "epoch", seq: 5, anchorSeq: 5 },
    timestamp: new Date(0),
    payload: {
      source: "agent",
      data: {
        name: "agent_message",
        provider: "codex",
        error: null,
        detail: { type: "plain_text", text: "fixture" },
        callId: "paseo-agent-message:receipt",
        status: "completed",
        agentMessage: { event: "finished", sender: { id: "child" }, text: "fixture" },
        metadata: { providerInputConfirmed: true },
      },
    },
  } as ToolCallItem;
  const emptyReply = {
    ...assistant,
    id: "empty",
    text: "",
    timelineCursor: { epoch: "epoch", seq: 6, anchorSeq: 6 },
  };
  const laterContext = getLaterAnswerContext(assistant, [assistant, delivery, emptyReply]);
  expect(laterContext).toBe("childResult");
  render(<LatestAssistantAnswerActions {...props} tail={false} laterContext={laterContext} />);
  const edit = screen.getByRole("button", { name: "rewind.actions.editAnswer" });
  expect(edit.getAttribute("title")).toContain("rewind.answerActions.childResult");
  fireEvent.click(edit);
  expect(fakes.edit).not.toHaveBeenCalled();
  expect(
    getLaterAnswerContext(assistant, [assistant, { ...delivery, timelineCursor: undefined }]),
  ).toBeNull();
  expect(
    getLaterAnswerContext(assistant, [
      assistant,
      { ...delivery, timelineCursor: { epoch: "stale", seq: 5, anchorSeq: 5 } },
    ]),
  ).toBeNull();
  if (delivery.payload.source !== "agent") throw new Error("Invalid fixture");
  const withData = (patch: Partial<typeof delivery.payload.data>): ToolCallItem =>
    ({
      ...delivery,
      payload: { source: "agent", data: { ...delivery.payload.data, ...patch } },
    }) as ToolCallItem;
  expect(getLaterAnswerContext(assistant, [assistant, withData({ metadata: undefined })])).toBe(
    "childResultAdded",
  );
  expect(getLaterAnswerContext(assistant, [assistant, withData({ status: "running" })])).toBeNull();
  expect(
    getLaterAnswerContext(assistant, [assistant, withData({ callId: "ordinary-tool" })]),
  ).toBeNull();
});
const baseCapabilities = {
  supportsStreaming: true,
  supportsSessionPersistence: true,
  supportsDynamicModes: false,
  supportsMcpServers: true,
  supportsReasoningStream: false,
  supportsToolInvocations: true,
} satisfies AgentCapabilityFlags;

const props = {
  active: true,
  latest: true,
  tail: true,
  writable: true,
  ready: true,
  waiting: false,
  plainTurnIssue: null,
  item: assistant,
  client: { editLatestAssistantAnswer: fakes.edit } as unknown as DaemonClient,
  serverId: "server",
  agentId: "agent",
  capabilities: {
    ...baseCapabilities,
    supportsOmitLatestAssistantResponse: true,
    supportsSampleLatestAssistantAlternative: true,
  } as AgentCapabilityFlags,
  provider: "provider",
  model: "model",
  editSupported: true,
  omitSupported: true,
  rerollSupported: true,
};

beforeEach(() => vi.resetAllMocks());
afterEach(cleanup);

test("prefills the assistant's answer and writes only the explicitly saved replacement to the exact source ID", async () => {
  render(
    <>
      <div data-testid="current-answer">{assistant.text}</div>
      <LatestAssistantAnswerActions {...props} />
    </>,
  );
  expect(screen.getByText("reroll-action")).toBeTruthy();
  expect(screen.getByText("omit-action")).toBeTruthy();
  const open = screen.getByRole("button", { name: "rewind.actions.editAnswer" });
  fireEvent.click(open);
  expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe(assistant.text);
  expect(
    (screen.getByRole("button", { name: "rewind.saveAnswer" }) as HTMLButtonElement).disabled,
  ).toBe(true);
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "discarded" } });
  fireEvent.click(screen.getByRole("button", { name: "common.actions.cancel" }));
  expect(fakes.edit).not.toHaveBeenCalled();

  fireEvent.click(open);
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "corrected answer" } });
  expect(screen.getByTestId("current-answer").textContent).toBe(assistant.text);
  fireEvent.click(screen.getByRole("button", { name: "rewind.saveAnswer" }));
  await waitFor(() => expect(fakes.refresh).toHaveBeenCalledOnce());
  expect(fakes.edit).toHaveBeenCalledExactlyOnceWith({
    agentId: "agent",
    messageId: assistant.messageId,
    boundary: assistant.timelineCursor,
    replacement: "corrected answer",
  });
});

const postToolCapabilities = { ...props.capabilities, supportsEditLatestPostToolAnswer: true };

test("post-tool edit preserves the tool row and never enables reroll or ordinary omission", async () => {
  render(
    <>
      <div data-testid="tool-result">tool result</div>
      <LatestAssistantAnswerActions
        {...props}
        plainTurnIssue="toolActivity"
        capabilities={postToolCapabilities}
      />
    </>,
  );
  expect(screen.queryByText("reroll-action")).toBeNull();
  expect(screen.queryByText("omit-action")).toBeNull();
  expect(screen.queryByText("rewind.answerActions.preserveActions")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "rewind.actions.editAnswer" }));
  expect(screen.getByText("rewind.answerActions.preserveActions")).toBeTruthy();
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "new text" } });
  fireEvent.click(screen.getByRole("button", { name: "rewind.saveAnswer" }));
  await waitFor(() =>
    expect(fakes.edit).toHaveBeenCalledExactlyOnceWith({
      agentId: "agent",
      messageId: assistant.messageId,
      boundary: assistant.timelineCursor,
      replacement: "new text",
      allowPostTool: true,
    }),
  );
  expect(screen.getByTestId("tool-result").textContent).toBe("tool result");
});

const rerollCapabilities = { ...postToolCapabilities, supportsSampleLatestPostToolAnswer: true };

test("uses the normal preview button for verified retained context only on an opted-in daemon", () => {
  const { rerender } = render(
    <LatestAssistantAnswerActions
      {...props}
      plainTurnIssue="retainedContext"
      capabilities={postToolCapabilities}
    />,
  );
  expect(screen.queryByText("reroll-action")).toBeNull();
  rerender(
    <LatestAssistantAnswerActions
      {...props}
      plainTurnIssue="retainedContext"
      capabilities={rerollCapabilities}
    />,
  );
  expect(screen.getByText("reroll-action")).toBeTruthy();
  expect(screen.queryByText("omit-action")).toBeNull();
  expect(screen.getByRole("button", { name: "rewind.actions.editAnswer" })).toBeTruthy();
  expect(fakes.edit).not.toHaveBeenCalled();
});

test("removing post-tool text requires separate confirmation and sends no text", async () => {
  fakes.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  render(
    <LatestAssistantAnswerActions
      {...props}
      capabilities={postToolCapabilities}
      plainTurnIssue="toolActivity"
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "rewind.actions.editAnswer" }));
  const remove = screen.getByRole("button", { name: "rewind.actions.omitAssistant" });
  fireEvent.click(remove);
  await waitFor(() => expect(fakes.confirm).toHaveBeenCalledOnce());
  expect(fakes.edit).not.toHaveBeenCalled();
  fireEvent.click(remove);
  await waitFor(() =>
    expect(fakes.edit).toHaveBeenCalledExactlyOnceWith({
      agentId: "agent",
      messageId: assistant.messageId,
      boundary: assistant.timelineCursor,
      allowPostTool: true,
    }),
  );
});

test("keeps the edited draft available after rejection and never submits blank or overlong text", async () => {
  fakes.edit.mockRejectedValue(new Error("The conversation changed."));
  render(<LatestAssistantAnswerActions {...props} />);
  fireEvent.click(screen.getByRole("button", { name: "rewind.actions.editAnswer" }));
  const save = screen.getByRole("button", { name: "rewind.saveAnswer" }) as HTMLButtonElement;
  for (const value of ["   ", "x".repeat(32_001)]) {
    fireEvent.change(screen.getByRole("textbox"), { target: { value } });
    expect(save.disabled).toBe(true);
  }
  expect(fakes.edit).not.toHaveBeenCalled();
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "keep this draft" } });
  fireEvent.click(save);
  await screen.findByText("The conversation changed.");
  expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("keep this draft");
  expect(fakes.refresh).not.toHaveBeenCalled();
});

test.each([
  [{ waiting: true }, "waiting"],
  [{ ready: false }, "loading"],
])("only disables supported actions during temporary work (%o)", (change, reason) => {
  render(<LatestAssistantAnswerActions {...props} {...change} />);
  expect(screen.queryByText(`rewind.answerActions.${reason}`)).toBeNull();
  const edit = screen.getByRole("button", { name: "rewind.actions.editAnswer" });
  expect(edit.getAttribute("title")).toContain(`rewind.answerActions.${reason}`);
  expect(edit.getAttribute("aria-disabled")).toBe("true");
  fireEvent.click(edit);

  expect(screen.getByRole("button", { name: "rewind.actions.editAnswer" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "rewind.actions.reroll" })).toBeTruthy();
  expect(fakes.edit).not.toHaveBeenCalled();
});

test.each([
  { editSupported: false, omitSupported: false, rerollSupported: false },
  { capabilities: undefined },
  { capabilities: undefined, waiting: true },
])("hides unsupported actions entirely (%o)", (change) => {
  const row = render(<LatestAssistantAnswerActions {...props} {...change} />);
  expect(row.container.textContent).toBe("");
  expect(fakes.edit).not.toHaveBeenCalled();
});

test.each([
  [{ tail: false }, "notLast"],
  [{ plainTurnIssue: "unsupportedContext" as const }, "unsupportedContext"],
  [{ plainTurnIssue: "toolActivity" as const }, "toolActivity"],
])("explains why supported actions are unavailable (%o)", (change, reason) => {
  render(<LatestAssistantAnswerActions {...props} {...change} />);
  expect(screen.queryByText(`rewind.answerActions.${reason}`)).toBeNull();
  const edit = screen.getByRole("button", { name: "rewind.actions.editAnswer" });
  expect(edit.getAttribute("title")).toContain(`rewind.answerActions.${reason}`);
  expect(edit.getAttribute("aria-disabled")).toBe("true");
  fireEvent.click(edit);
  expect(screen.getByRole("button", { name: "rewind.actions.editAnswer" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "rewind.actions.reroll" })).toBeTruthy();
  expect(fakes.edit).not.toHaveBeenCalled();
});

const editOnlyCapabilities = { ...baseCapabilities, supportsOmitLatestAssistantResponse: true };

test("hides only the unsupported operation when the other is supported", () => {
  const row = render(
    <LatestAssistantAnswerActions {...props} capabilities={editOnlyCapabilities} />,
  );
  expect(screen.getByRole("button", { name: "rewind.actions.editAnswer" })).toBeTruthy();
  expect(screen.queryByText("reroll-action")).toBeNull();
  expect(screen.queryByRole("button", { name: "rewind.actions.reroll" })).toBeNull();

  row.rerender(
    <LatestAssistantAnswerActions {...props} capabilities={editOnlyCapabilities} waiting />,
  );
  expect(screen.getByRole("button", { name: "rewind.actions.editAnswer" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "rewind.actions.reroll" })).toBeNull();
});

test("recognizes explicitly attributed user prompts and rejects automation", () => {
  const user = { ...prompt, source: "user" };
  expect(getPlainAssistantTurnIssue(assistant, user, [user, assistant])).toBeNull();
  const automated = { ...prompt, source: "automation" };
  expect(getPlainAssistantTurnIssue(assistant, automated, [automated, assistant])).toBe(
    "unsupportedContext",
  );
});

test("hides standalone actions during output and restores reroll after completion", () => {
  const branch = { ...props, branchRerollSupported: true, branchReroll: vi.fn() };
  const row = render(<LatestAssistantAnswerActions {...branch} turnActive waiting />);
  expect(row.container.childElementCount).toBe(0);
  row.rerender(<LatestAssistantAnswerActions {...branch} turnActive={false} />);
  expect(screen.getByRole("button", { name: "rewind.actions.reroll" })).toBeTruthy();
});

test("explains a blocked branch when the provider cannot resample", () => {
  render(
    <LatestAssistantAnswerActions
      {...props}
      capabilities={undefined}
      branchRerollSupported
      localOwner={false}
    />,
  );
  const button = screen.getByRole("button", { name: "rewind.actions.reroll" });
  expect(button.getAttribute("title")).toContain("rewind.answerActions.rerollLocal");
  expect(button.getAttribute("aria-disabled")).toBe("true");
});

test("the client never mistakes an action-bearing or unproven turn for a plain answer", () => {
  expect(getPlainAssistantTurnIssue(assistant, prompt, [prompt, assistant])).toBeNull();
  const thought = {
    kind: "thought",
    id: "trace",
    text: "read-only reasoning",
    status: "ready",
    timestamp: new Date(0),
    turnId: prompt.turnId,
  } as const;
  expect(getPlainAssistantTurnIssue(assistant, prompt, [prompt, thought, assistant])).toBeNull();
  const tool = {
    kind: "tool_call",
    turnId: prompt.turnId,
    payload: { source: "agent", data: { status: "completed" } },
  } as ToolCallItem;
  expect(getPlainAssistantTurnIssue(assistant, prompt, [prompt, thought, tool, assistant])).toBe(
    "toolActivity",
  );
  expect(
    getPlainAssistantTurnIssue(assistant, { ...prompt, confirmedPlainUserText: undefined }, [
      prompt,
      assistant,
    ]),
  ).toBe("unsupportedContext");
});

test.each([
  ["claude", "claude-fixture-model"],
  ["cursor", "grok-fixture-model"],
])(
  "common answer row retains the exact %s model target without fallback",
  (provider, runtimeModel) => {
    const row = render(
      <LatestAssistantAnswerActions {...props} provider={provider} runtimeModel={runtimeModel} />,
    );
    const reroll = screen.getByText("reroll-action");
    expect(reroll.getAttribute("data-provider")).toBe(provider);
    expect(reroll.getAttribute("data-model")).toBe(runtimeModel);
    expect(screen.getByRole("button", { name: "rewind.actions.editAnswer" })).toBeTruthy();

    row.rerender(
      <LatestAssistantAnswerActions
        {...props}
        provider={provider}
        runtimeModel={runtimeModel}
        capabilities={undefined}
      />,
    );
    expect(row.container.textContent).toBe("");
    expect(screen.queryByText("reroll-action")).toBeNull();
    expect(fakes.edit).not.toHaveBeenCalled();
  },
);

test.each(["toolActivity", "unsupportedContext"] as const)(
  "branches %s without changing native edit checks",
  (issue) => {
    const reroll = vi.fn(async () => {});
    const row = render(
      <LatestAssistantAnswerActions
        {...props}
        plainTurnIssue={issue}
        branchReroll={reroll}
        waiting
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "rewind.actions.reroll" }));
    expect(reroll).not.toHaveBeenCalled();
    row.rerender(
      <LatestAssistantAnswerActions {...props} plainTurnIssue={issue} branchReroll={reroll} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "rewind.actions.reroll" }));
    expect(reroll).toHaveBeenCalledOnce();
  },
);

const answerWithoutId = { ...assistant, messageId: undefined };
test("starts a plain branch reroll without native provider capability and suppresses duplicate clicks", async () => {
  let finish!: () => void;
  const reroll = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  render(
    <LatestAssistantAnswerActions
      {...props}
      item={answerWithoutId}
      branchReroll={reroll}
      capabilities={undefined}
      rerollSupported={false}
    />,
  );
  const button = screen.getByRole("button", { name: "rewind.actions.reroll" });
  fireEvent.click(button);
  fireEvent.click(button);
  expect(reroll).toHaveBeenCalledTimes(1);
  expect(screen.queryByText("reroll-action")).toBeNull();
  finish();
  await waitFor(() => expect(button.getAttribute("aria-disabled")).toBe("false"));
});
