import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { googlePasskeyChallenge, siteRoot, watchPasskeyChallenge } from "./passkeys.js";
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
