// @vitest-environment jsdom
import type { ReactNode } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { GmailSettings } from "./gmail-settings.js";

const rpc = vi.hoisted(() => ({
  diagnose: vi.fn(),
  access: vi.fn(),
  change: vi.fn(),
}));
vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: ({ name }: { name: string }) =>
    name === "google.gmail.diagnose"
      ? rpc.diagnose
      : name === "google.gmail.access"
      ? rpc.access
      : rpc.change,
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  SettingsCard: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
  SettingsRow: ({ label, hint }: { label: string; hint?: string }) => (
    <div>
      <span>{label}</span>
      {hint ? <span>{hint}</span> : null}
    </div>
  ),
  SettingsAction: ({
    label,
    actionLabel,
    onPress,
    disabled,
  }: {
    label: string;
    actionLabel: string;
    onPress: () => void;
    disabled?: boolean;
  }) => (
    <button aria-label={label} onClick={onPress} disabled={disabled}>
      {actionLabel}
    </button>
  ),
  SettingsInput: ({
    label,
    onChangeText,
  }: {
    label: string;
    onChangeText(value: string): void;
  }) => (
    <input
      aria-label={label}
      onChange={(event) => onChangeText(event.currentTarget.value)}
    />
  ),
  SettingsSwitch: () => null,
}));

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it("diagnoses exact ID without looking at mail, and only probes Gmail on explicit verification", async () => {
  const id = "00000000-0000-4000-8000-000000000001";
  rpc.access.mockResolvedValue({ state: "inactive", grants: [] });
  rpc.diagnose
    .mockResolvedValueOnce({
      stage: "agent-not-granted",
      route: "none",
      verification: "not-run",
    })
    .mockResolvedValueOnce({
      stage: "ready",
      route: "both",
      verification: "not-run",
    })
    .mockResolvedValueOnce({
      stage: "ready",
      route: "both",
      verification: "passed",
    });
  render(<GmailSettings connected />);
  const action = screen.getByRole<HTMLButtonElement>("button", {
    name: "이 에이전트의 Gmail 연결 상태",
  });
  expect(action.disabled).toBe(true);
  fireEvent.change(
    screen.getByRole("textbox", { name: "확인하거나 허용할 에이전트 ID" }),
    { target: { value: id } }
  );
  fireEvent.click(action);
  expect(
    await screen.findByText("이 에이전트에 Gmail 읽기를 허용하지 않았어요.")
  ).toBeTruthy();
  expect(rpc.diagnose).toHaveBeenCalledExactlyOnceWith({
    agentId: id,
    verify: false,
  });
  expect(
    screen.queryByRole("button", { name: "메일 없이 Gmail API 연결 확인" })
  ).toBeNull();
  fireEvent.click(action);
  fireEvent.click(
    await screen.findByRole("button", { name: "메일 없이 Gmail API 연결 확인" })
  );
  expect(
    await screen.findByText(/메일을 읽지 않고 Gmail API 응답을 확인했어요/)
  ).toBeTruthy();
  expect(rpc.diagnose).toHaveBeenLastCalledWith({ agentId: id, verify: true });
  expect(rpc.change).not.toHaveBeenCalled();
});
