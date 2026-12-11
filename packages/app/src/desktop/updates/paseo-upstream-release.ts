export const PASEO_INTEGRATED_BASELINE = "0.21.1";
const PASEO_RELEASES_API = "https://api.github.com/repos/getpaseo/paseo/releases?per_page=15";
const PASEO_RELEASE_BASE = "https://github.com/getpaseo/paseo/releases/tag";

function stableVersion(value: unknown): number[] | null {
  if (
    typeof value !== "string" ||
    !/^v?(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(value)
  ) {
    return null;
  }
  const parts = value.replace(/^v/, "").split(".").map(Number);
  return parts.every(Number.isSafeInteger) ? parts : null;
}

export function parseNewPaseoRelease(payload: unknown, baseline = PASEO_INTEGRATED_BASELINE) {
  if (typeof payload !== "object" || !payload) return null;
  const record = payload as Record<string, unknown>;
  if (record.prerelease !== false || record.draft !== false) return null;
  const latest = stableVersion(record.tag_name);
  const current = stableVersion(baseline);
  if (!latest || !current) return null;
  const differingIndex = latest.findIndex((part, index) => part !== current[index]);
  if (differingIndex === -1 || latest[differingIndex]! < current[differingIndex]!) return null;
  const version = latest.join(".");
  return { version, url: `${PASEO_RELEASE_BASE}/v${version}` };
}

export function selectNewPaseoRelease(payload: unknown, baseline = PASEO_INTEGRATED_BASELINE) {
  if (!Array.isArray(payload)) return null;
  let latest: ReturnType<typeof parseNewPaseoRelease> = null;
  let threshold = baseline;
  for (const release of payload) {
    const candidate = parseNewPaseoRelease(release, threshold);
    if (!candidate) continue;
    latest = candidate;
    threshold = candidate.version;
  }
  return latest;
}

export async function getNewPaseoRelease(signal: AbortSignal) {
  // The /latest shortcut can point to an older release. Compare stable records instead.
  const response = await fetch(PASEO_RELEASES_API, {
    credentials: "omit",
    headers: { Accept: "application/vnd.github+json" },
    signal,
  });
  if (!response.ok) throw new Error("Unable to check the upstream Paseo release");
  return selectNewPaseoRelease(await response.json());
}
