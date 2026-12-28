// @vitest-environment jsdom
import { webcrypto } from "node:crypto";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useChromeReconnect } from "./use-chrome-reconnect";

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
});

it("only offers a shortcut for the same site and profile, and can forget it", async () => {
  vi.stubGlobal("crypto", webcrypto);
  const site = "https://app.example/";
  const view = renderHook<
    ReturnType<typeof useChromeReconnect>,
    { profile: string; visible: string | null; connected?: string }
  >(
    ({
      profile,
      visible,
      connected,
    }: {
      profile: string;
      visible: string | null;
      connected?: string;
    }) => useChromeReconnect(profile, visible, connected, "Brave"),
    { initialProps: { profile: "work", visible: null, connected: site } },
  );
  try {
    await waitFor(() => expect(localStorage.length).toBe(1));
    expect(view.result.current).toBeNull();
    view.rerender({ profile: "work", visible: site });
    await waitFor(() => expect(view.result.current?.host).toBe("app.example"));
    expect(view.result.current?.target).toBe("Brave");
    view.rerender({ profile: "personal", visible: site });
    expect(view.result.current).toBeNull();
    view.rerender({ profile: "work", visible: site });
    await waitFor(() => expect(view.result.current?.host).toBe("app.example"));
    act(() => view.result.current?.forget());
    expect(view.result.current).toBeNull();
    expect(localStorage.length).toBe(0);
  } finally {
    view.unmount();
  }
});
