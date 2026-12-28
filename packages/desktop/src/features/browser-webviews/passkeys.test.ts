import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import {
  connectionRoot,
  googleSigninRejected,
  googlePasskeyChallenge,
  siteRoot,
  watchPasskeyChallenge,
} from "./passkeys.js";
const challenge = "https://accounts.google.com/v3/signin/challenge/pk?state=secret";
it("recognizes only Google HTTPS passkey challenges", () => {
  expect(googlePasskeyChallenge(challenge)).toBe(true);
  for (const raw of [
    "https://accounts.google.com.evil.test/challenge/pk",
    "https://accounts.google.com/signin?next=/challenge/pk",
    "http://accounts.google.com/challenge/pk",
    "about:blank",
  ])
    expect(googlePasskeyChallenge(raw)).toBe(false);
  for (const raw of [
    challenge,
    "http://localhost:8888",
    "https://a:b@app.test",
    "https://host.local",
    "https://app.test:9876",
  ])
    expect(siteRoot(raw)).toBeUndefined();
});
it("only offers help for a persistent focused challenge and opens only the confirmed original site root", async () => {
  vi.useFakeTimers();
  try {
    let url = challenge;
    let focused = false;
    const contents = Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      isFocused: () => focused,
      getURL: () => url,
    });
    const ask = vi.fn(async () => ({ response: 1 }));
    const open = vi.fn();
    watchPasskeyChallenge({
      contents,
      owner: contents,
      sourceContents: {
        isDestroyed: () => false,
        getURL: () => "https://studio.example.com/login?token=secret",
      },
      korean: true,
      ask,
      open,
    } as unknown as Parameters<typeof watchPasskeyChallenge>[0]);
    await vi.advanceTimersByTimeAsync(3000);
    expect(ask).not.toHaveBeenCalled();
    focused = true;
    contents.emit("focus");
    url = "https://accounts.google.com/";
    await vi.advanceTimersByTimeAsync(3000);
    expect(ask).not.toHaveBeenCalled();
    url = challenge;
    contents.emit("did-navigate-in-page");
    await vi.advanceTimersByTimeAsync(3000);
    contents.emit("focus");
    await vi.advanceTimersByTimeAsync(3000);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith("https://studio.example.com/");
  } finally {
    vi.useRealTimers();
  }
});

it("recognizes a Google refusal only by the actual sign-in origin and path", () => {
  expect(googleSigninRejected("https://accounts.google.com/v3/signin/rejected?x=y")).toBe(true);
  for (const url of [
    "https://accounts.google.com.evil.test/signin/rejected",
    "https://accounts.google.com/?next=/signin/rejected",
    "https://accounts.google.com@evil.test/signin/rejected",
    challenge,
  ])
    expect(googleSigninRejected(url)).toBe(false);
});
it("offers the original site once for same-tab rejection without forwarding OAuth data", async () => {
  vi.useFakeTimers();
  try {
    let url = "https://app.example.com/login?secret=hidden";
    const contents = Object.assign(new EventEmitter(), {
      getURL: () => url,
      isFocused: () => true,
      isDestroyed: () => false,
    });
    const open = vi.fn();
    const ask = vi.fn(async () => ({ response: 1 }));
    watchPasskeyChallenge({
      contents,
      owner: contents,
      sourceContents: contents,
      korean: true,
      open,
      ask,
    } as unknown as Parameters<typeof watchPasskeyChallenge>[0]);
    url = "https://accounts.google.com/signin/rejected?state=hidden";
    contents.emit("did-navigate");
    await vi.advanceTimersByTimeAsync(3000);
    contents.emit("focus");
    await vi.advanceTimersByTimeAsync(3000);
    expect(open).toHaveBeenCalledExactlyOnceWith("https://app.example.com/");
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask).toHaveBeenCalledWith(
      contents,
      expect.objectContaining({ detail: expect.not.stringContaining("hidden") }),
    );
  } finally {
    vi.useRealTimers();
  }
});

it.each([challenge, "https://accounts.google.com/v3/signin/rejected"])(
  "routes %s through the site root and releases the opener on close",
  async (url) => {
    const { loginActive } = await import("./passkeys.js");
    vi.useFakeTimers();
    try {
      const sourceContents = {
        getURL: () => "https://example.org/path?private=yes",
        isDestroyed: () => false,
      };
      const contents = Object.assign(new EventEmitter(), {
        getURL: () => url,
        isDestroyed: () => false,
        isFocused: () => true,
      });
      const connectChrome = vi.fn(),
        open = vi.fn();
      watchPasskeyChallenge({
        contents,
        sourceContents,
        owner: contents,
        korean: true,
        ask: async () => ({ response: 2 }),
        open,
        connectChrome,
      } as unknown as Parameters<typeof watchPasskeyChallenge>[0]);
      expect(loginActive(sourceContents)).toBe(true);
      await vi.advanceTimersByTimeAsync(3000);
      expect(connectChrome).toHaveBeenCalledWith("https://example.org/", "Chrome");
      expect(open).not.toHaveBeenCalled();
      contents.emit("destroyed");
      expect(loginActive(sourceContents)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  },
);

it.each([
  challenge,
  "https://accounts.google.com/signin/rejected?continue=https://untrusted.example",
])("keeps both browser choices for direct Google navigation to %s", async (url) => {
  vi.useFakeTimers();
  try {
    for (const response of [0, 1, 2, 3]) {
      const contents = Object.assign(new EventEmitter(), {
        isDestroyed: () => false,
        isFocused: () => true,
        getURL: () => url,
      });
      const open = vi.fn(),
        connectChrome = vi.fn(),
        ask = vi.fn(async () => ({ response }));
      watchPasskeyChallenge({
        contents,
        sourceContents: contents,
        owner: contents,
        korean: true,
        ask,
        open,
        connectChrome,
        tabBrowsers: () => ["Chrome", "Brave"],
      } as unknown as Parameters<typeof watchPasskeyChallenge>[0]);
      await vi.advanceTimersByTimeAsync(3000);
      expect(ask).toHaveBeenCalledWith(
        contents,
        expect.objectContaining({
          buttons: [
            expect.any(String),
            "기본 브라우저에서 열기",
            "Chrome에서 로그인하고 연결",
            "Brave에서 로그인하고 연결",
          ],
          detail: expect.not.stringMatching(/secret|untrusted/),
        }),
      );
      expect(open.mock.calls).toEqual(response === 1 ? [["https://accounts.google.com/"]] : []);
      expect(connectChrome.mock.calls).toEqual(
        response >= 2
          ? [["https://accounts.google.com/", response === 2 ? "Chrome" : "Brave"]]
          : [],
      );
      contents.emit("destroyed");
    }
  } finally {
    vi.useRealTimers();
  }
});

it("selects the saved origin independently of the current page and never forwards callback data", () => {
  const current = { getURL: () => "https://current.example/login?token=secret" };
  expect(connectionRoot(current, "https://saved.example/")).toBe("https://saved.example/");
  expect(connectionRoot(current, undefined)).toBe("https://current.example/");
  expect(connectionRoot({ getURL: () => challenge }, undefined)).toBe(
    "https://accounts.google.com/",
  );
  for (const bad of [
    null,
    1,
    "https://saved.example/?token=secret",
    "https://accounts.google.com/",
    "http://localhost/",
    "https://me@site.example/",
  ])
    expect(connectionRoot(current, bad)).toBeNull();
});
