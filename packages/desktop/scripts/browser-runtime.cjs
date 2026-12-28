const assert = require("node:assert/strict");

function report(releases, pin) {
  const stable = releases
    .filter((r) => /^\d+\.\d+\.\d+$/.test(r.version) && /^\d+(\.\d+){3}$/.test(r.chrome))
    .sort((a, b) => b.version.localeCompare(a.version, "en", { numeric: true }));
  const major = (r) => r.version.split(".")[0];
  const lines = [...new Set(stable.map(major))];
  const current = stable.find((r) => r.version === pin);
  assert(
    current && lines.length >= 3,
    "Incomplete Electron release metadata or unknown pin: " + pin,
  );
  const latest = stable.find((r) => major(r) === major(current));
  const describe = (r) => "Electron " + r.version + " / Chromium " + r.chrome;
  return {
    supported: lines.slice(0, 3).includes(major(current)),
    installed: describe(current),
    patch: latest === current ? null : describe(latest),
    stable: describe(stable[0]),
  };
}
module.exports = { report };
async function audit() {
  const pin = require("../package.json").devDependencies.electron;
  assert.equal(
    pin,
    require("../../../package.json").devDependencies.electron,
    "Root and desktop Electron pins disagree",
  );
  const response = await fetch("https://releases.electronjs.org/releases.json", {
    signal: AbortSignal.timeout(30000),
  });
  assert(response.ok, "Electron release feed returned " + response.status);
  const result = report(await response.json(), pin);
  console.log("Pinned:", result.installed, "Latest stable:", result.stable);
  if (result.patch) console.log("::warning::Update the pinned Electron line to " + result.patch);
  if (!result.supported)
    throw Error(
      "Electron line is outside the three supported majors. Upgrade and re-run browser checks.",
    );
  if (!result.patch && result.installed !== result.stable)
    console.log("::notice::New Electron line available: " + result.stable);
}
if (require.main === module) void audit();
