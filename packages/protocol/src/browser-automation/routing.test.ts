import { expect, test } from "vitest";
import { browserRoute, chromeSiteRoot } from "./routing.js";

test("private work stays hidden even when a site can be launched in shared Chrome", () => {
  const url = "https://example.com/private?q=local#part";
  expect(browserRoute("interactive", url)).toBe("agent");
  expect(browserRoute("research", url)).toBe("public-read");
  expect(browserRoute("together", url)).toBe("chrome");
  expect(chromeSiteRoot(url)).toBe("https://example.com/");
});
test.each([
  undefined,
  "about:blank",
  "http://localhost:8787",
  "https://test.internal",
  "https://accounts.google.com/signin",
  "https://user@example.com/",
  "https://example.com:1234/",
])("keeps %s out of external Chrome launch", (url) => {
  expect(chromeSiteRoot(url)).toBeNull();
  expect(browserRoute("together", url)).toBe("shared");
});
