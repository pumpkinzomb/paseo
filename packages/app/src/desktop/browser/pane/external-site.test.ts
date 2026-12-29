import { it, expect } from "vitest";
import {
  exactChromeHome,
  submittedChromeHome,
  queueChromeHome,
  takeChromeHome,
  chromeHintKey,
  externalSiteHome,
  savedSiteRoots,
} from "./external-site";
it("opens a clean site home without forwarding any sign-in state", () => {
  expect(externalSiteHome("https://dash.cloudflare.com/login?next=foo#fragment")).toBe(
    "https://dash.cloudflare.com/",
  );
  for (const input of [
    "https://person@example.com",
    "http://example.com",
    "https://localhost",
    "https://127.0.0.1",
    "https://mini.local",
    "https://[::1]",
    "about:blank",
    "file:///fixture",
    "https://test.localhost",
    "https://example.com:8443",
    null,
  ])
    expect(externalSiteHome(input)).toBeNull();
});
it("separates Chrome hints by profile and exact site without retaining navigation data", async () => {
  const key = await chromeHintKey("work", "https://app.example/");
  expect(key).toMatch(/^neko\.chrome\.reconnect\.[0-9a-f]{64}$/);
  expect(await chromeHintKey("home", "https://app.example/")).not.toBe(key);
  expect(await chromeHintKey("work", "https://other.example/")).not.toBe(key);
  for (const value of [
    "https://app.example/login?token=x",
    "http://app.example/",
    "file:///tmp/a",
    "https://user@app.example/",
  ])
    expect(await chromeHintKey("work", value)).toBeNull();
});

it("restores only unique canonical public site bookmarks", () => {
  expect(
    savedSiteRoots(
      JSON.stringify([
        "https://app.example/",
        "https://app.example/",
        "https://site.example/?code=x",
        "javascript:void(0)",
        "https://localhost/",
        null,
        {},
      ]),
    ),
  ).toEqual(["https://app.example/"]);
  expect(savedSiteRoots("bad")).toEqual([]);
});

it("starts a fresh Chrome home once without rewriting links or relaunching on restore", () => {
  for (const url of [
    "https://example.org/login",
    "https://example.org/?access_token=abc",
    "https://accounts.google.com/",
    "http://localhost:3000/",
    "https://mini.lan/",
  ])
    expect(exactChromeHome(url)).toBeNull();
  expect(exactChromeHome("https://example.org")).toBe("https://example.org/");
  queueChromeHome("demo", "https://example.org/");
  expect(takeChromeHome("other")).toBeUndefined();
  expect(takeChromeHome("demo")).toBe("https://example.org/");
  expect(takeChromeHome("demo")).toBeUndefined();
});

it("only routes an explicit clean root in an unused tab to Chrome", () => {
  const root = "https://app.example/";
  expect(submittedChromeHome(root, "about:blank", false)).toBe(root);
  expect(submittedChromeHome(root, root, false)).toBeNull();
  expect(submittedChromeHome(root, null, true)).toBeNull();
  expect(submittedChromeHome(root + "editor", null, false)).toBeNull();
});
