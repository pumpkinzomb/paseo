export interface PreviewHost {
  serverId: string;
  label: string;
  aliases?: readonly string[];
}

export type ExplicitHostAddress =
  | { kind: "ordinary" }
  | { kind: "invalid" | "unknown" | "ambiguous" }
  | { kind: "host"; serverId: string; url: string };

const normalizeSelector = (s: string) =>
  s
    .normalize("NFC")
    .trim()
    .toLowerCase()
    .replace(/^\[([\da-f:.]+)\]$/u, "$1");

function normalizeHttpPreviewUrl(raw: string): string | null {
  if (/[\s\\\p{Cc}]/u.test(raw)) return null;
  try {
    const url = new URL(raw);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      !url.hostname ||
      url.port === "0" ||
      url.username ||
      url.password
    ) {
      return null;
    }
    return url.href;
  } catch {
    return null;
  }
}

// Only user-entered preview addresses should call this parser. It does not
// create hosts, resolve arbitrary selectors with DNS, or open sockets.
export function resolveExplicitHostAddress(
  input: string,
  hosts: readonly PreviewHost[],
): ExplicitHostAddress {
  const value = input.trim();
  if (!value.startsWith("@") || /^@[^\s:/]+\//u.test(value)) {
    return { kind: "ordinary" };
  }
  const qualified = /^@(.+?)\s+(https?:\/\/\S+)$/iu.exec(value);
  const shorthand =
    /^@(?:host:)?(\[[\da-f:.]+\]|[^:\s/?#]+(?: +[^:\s/?#]+)*):(\d{1,5})([/?#].*)?$/iu.exec(value);
  const selector = qualified?.[1] ?? shorthand?.[1];
  if (!selector) return { kind: "invalid" };
  if (shorthand && (Number(shorthand[2]) < 1 || Number(shorthand[2]) > 65535)) {
    return { kind: "invalid" };
  }
  const rawUrl = qualified
    ? qualified[2]!
    : `http://localhost:${shorthand?.[2]}${shorthand?.[3] ?? "/"}`;
  const url = normalizeHttpPreviewUrl(rawUrl);
  if (!url) return { kind: "invalid" };

  const exact = hosts.find((host) => host.serverId === selector);
  if (exact) return { kind: "host", serverId: exact.serverId, url };
  const key = normalizeSelector(selector);
  const matches = hosts.filter((host) =>
    [host.label, ...(host.aliases ?? [])].some((name) => normalizeSelector(name) === key),
  );
  if (matches.length !== 1) return { kind: matches.length ? "ambiguous" : "unknown" };
  return { kind: "host", serverId: matches[0]!.serverId, url };
}
