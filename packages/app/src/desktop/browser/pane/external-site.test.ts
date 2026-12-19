import { it, expect } from "vitest";
import { externalSiteHome } from "./external-site";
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
