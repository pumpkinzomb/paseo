const { test } = require("node:test");
const assert = require("node:assert/strict");
const { report } = require("./browser-runtime.cjs");
test("uses the latest stable patch in each supported Electron line", () => {
  const feed = [
    "42.0.0",
    "44.0.0",
    "43.0.0",
    "45.0.0-beta.1",
    "42.10.0",
    "42.9.0",
    "41.2.1",
    "46.0.0-nightly.1",
  ].map((version) => ({ version, chrome: "123.0.1.1" }));
  const state = report(feed, "42.0.0");
  assert.equal(state.supported, true);
  assert.match(state.stable, /44\.0\.0/);
  assert.match(state.patch, /42\.10\.0/);
  assert.equal(report(feed, "44.0.0").patch, null);
  assert.equal(report(feed, "41.2.1").supported, false);
  assert.throws(() => report(feed, "45.0.0-beta.1"));
  assert.throws(() => report([], "44.0.0"));
});
