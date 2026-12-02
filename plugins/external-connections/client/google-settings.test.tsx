// @vitest-environment jsdom
import type { ReactNode } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GoogleConnectionStatus, GoogleScope } from "../shared/google-rpc.js";
import { GoogleSettings } from "./google-settings.js";
import {
  defaultGoogleConsentScopes,
  googleFeatureScopes as scope,
} from "./google-scope-selection.js";

const mock = vi.hoisted(() => ({
  status: vi.fn(),
  setFeatures: vi.fn(),
  begin: vi.fn(),
  open: vi.fn(),
}));
vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: ({ name }: { name: string }) => {
    if (name === "google.status") return mock.status;
    if (name === "google.features.set") return mock.setFeatures;
    if (name === "google.begin") return mock.begin;
    return async () => ({});
  },
  openExternalUrl: mock.open,
}));
vi.mock("./gmail-settings.js", () => ({ GmailSettings: () => null }));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  SettingsCard: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SettingsSection: ({ children }: { children: ReactNode }) => <section>{children}</section>,
  SettingsRow: ({ label, hint }: { label: string; hint?: string }) => (
    <p>
      {label} {hint}
    </p>
  ),
  SettingsAction: ({
    actionLabel,
    onPress,
    disabled,
  }: {
    actionLabel: string;
    onPress: () => void;
    disabled?: boolean;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {actionLabel}
    </button>
  ),
  SettingsSwitch: ({
    label,
    value,
    onValueChange,
    disabled,
  }: {
    label: string;
    value: boolean;
    disabled?: boolean;
    onValueChange: (value: boolean) => void;
  }) => (
    <input
      aria-label={label}
      type="checkbox"
      checked={value}
      disabled={disabled}
      onChange={(event) => onValueChange(event.currentTarget.checked)}
    />
  ),
}));

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe("Google settings", () => {
  it("a write switch applies locally, retains reading, and does not open Google", async () => {
    const saved: GoogleConnectionStatus = {
      status: "credentials-stored",
      scopes: [...defaultGoogleConsentScopes],
      enabledScopes: [...defaultGoogleConsentScopes],
    };
    mock.status.mockResolvedValue(saved);
    mock.setFeatures.mockImplementation(async ({ scopes }: { scopes: GoogleScope[] }) => ({
      ...saved,
      enabledScopes: scopes,
    }));
    render(<GoogleSettings />);
    const edit = screen.getByRole<HTMLInputElement>("checkbox", { name: "Google Docs 수정" });
    const read = screen.getByRole<HTMLInputElement>("checkbox", { name: "Google Docs 읽기" });
    await waitFor(() => expect(edit.checked).toBe(true));
    fireEvent.click(edit);
    await waitFor(() => expect(edit.checked).toBe(false));
    expect(read.checked).toBe(true);
    expect(mock.setFeatures).toHaveBeenCalledOnce();
    expect(mock.begin).not.toHaveBeenCalled();
    expect(mock.open).not.toHaveBeenCalled();
  });

  it("partial Google consent never appears enabled and reapproval requests all three once", async () => {
    mock.status.mockResolvedValue({
      status: "credentials-stored",
      scopes: [scope.gmail, scope.docsRead],
      enabledScopes: [...defaultGoogleConsentScopes],
    } satisfies GoogleConnectionStatus);
    mock.begin.mockResolvedValue({
      authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    });
    render(<GoogleSettings />);
    const approval = await screen.findByRole("button", { name: "Google에서 권한 승인" });
    const edit = screen.getByRole<HTMLInputElement>("checkbox", { name: "Google Docs 수정" });
    expect(edit.checked).toBe(false);
    expect(edit.disabled).toBe(true);
    fireEvent.click(approval);
    await waitFor(() => expect(mock.open).toHaveBeenCalledOnce());
    expect(mock.begin).toHaveBeenCalledWith({ scopes: [...defaultGoogleConsentScopes] });
    expect(mock.setFeatures).not.toHaveBeenCalled();
  });
});
