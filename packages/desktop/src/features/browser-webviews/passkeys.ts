import type { BrowserWindow, WebContents, MessageBoxOptions } from "electron";

// Do not inspect sign-in page contents or forward authentication URLs.
function googlePage(raw: string, path: RegExp) {
  try {
    const url = new URL(raw);
    return (
      url.origin === "https://accounts.google.com" &&
      !url.username &&
      !url.password &&
      path.test(url.pathname)
    );
  } catch {
    return false;
  }
}

export function googlePasskeyChallenge(raw: string) {
  return googlePage(raw, /\/challenge\/(?:pk|passkey|webauthn)(?:\/|$)/i);
}
export function googleSigninRejected(raw: string) {
  return googlePage(raw, /^\/(?:v\d+\/)?signin\/(?:rejected|deniedsigninrejected)\/?$/i);
}
const origins = new WeakMap<object, string>();
const signIns = new WeakMap<object, Set<object>>();
export function originalSite(contents: { getURL: () => string }) {
  return siteRoot(contents.getURL()) ?? origins.get(contents);
}
export function loginPage(raw: string) {
  if (googlePage(raw, /^\//)) return true;
  try {
    const url = new URL(raw);
    return (
      ["login.microsoftonline.com", "appleid.apple.com", "auth.openai.com"].includes(
        url.hostname,
      ) ||
      /(?:^|\/)(?:signin|sign-in|login|oauth2?|authorize|challenge|password|mfa)(?:\/|$)/i.test(
        url.pathname,
      )
    );
  } catch {
    return false;
  }
}
export function loginActive(contents: { getURL: () => string }) {
  return Boolean(signIns.get(contents)?.size) || loginPage(contents.getURL());
}
// A direct Google challenge has no trustworthy relying site. Never infer one
// from continue/redirect_uri or forward any part of the challenge URL.
export const googleSignInHome = "https://accounts.google.com/";
export function siteRoot(raw: string) {
  try {
    const url = new URL(raw);
    if (
      url.protocol !== "https:" ||
      url.port ||
      url.username ||
      url.password ||
      [
        "accounts.google.com",
        "myaccount.google.com",
        "login.microsoftonline.com",
        "appleid.apple.com",
        "auth.openai.com",
      ].includes(url.hostname) ||
      !/\.[a-z]{2,}$/i.test(url.hostname) ||
      /\.(?:internal|local|localhost)$/i.test(url.hostname)
    )
      return;
    return url.origin + "/";
  } catch {
    return;
  }
}

export function watchPasskeyChallenge(input: {
  contents: WebContents;
  sourceContents: WebContents;
  owner: BrowserWindow;
  korean: boolean;
  ask: (owner: BrowserWindow, opts: MessageBoxOptions) => Promise<{ response: number }>;
  open: (root: string) => Promise<void>;
  connectChrome?: (root: string, target?: string) => Promise<void>;
  tabBrowsers?: () => string[];
}) {
  const { contents, sourceContents, owner, korean } = input;
  const shown = new Set<string>();
  let timer: NodeJS.Timeout | undefined;
  const sourceRoot = () =>
    sourceContents.isDestroyed() ? undefined : originalSite(sourceContents);
  const kind = () => (googleSigninRejected(contents.getURL()) ? "rejected" : "passkey");
  const current = () =>
    !contents.isDestroyed() &&
    !owner.isDestroyed() &&
    owner.isFocused() &&
    contents.isFocused() &&
    (googleSigninRejected(contents.getURL()) || googlePasskeyChallenge(contents.getURL()));
  function offer(original: string | undefined, reason: string, targets: string[]) {
    const rejected = reason === "rejected";
    const buttons = [
      korean ? "이 창에서 계속" : "Continue here",
      korean ? "기본 브라우저에서 열기" : "Open in default browser",
    ];
    if (rejected) buttons[0] = korean ? "닫기" : "Close";
    for (const target of targets)
      buttons.push(korean ? target + "에서 로그인하고 연결" : "Sign in and connect " + target);
    let message = korean
      ? "이 창에서 Google 패스키를 기다리고 있어요"
      : "Waiting for your Google passkey";
    if (rejected)
      message = korean
        ? "Google이 이 창에서 로그인을 거부했어요"
        : "Google rejected sign-in in this window";
    const site = original ?? googleSignInHome;
    const detail = korean
      ? `브라우저에서 ${site} 로그인을 새로 시작하세요. 로그인 상태는 해당 브라우저에 유지돼요.`
      : `Start a new sign-in at ${site} in your browser. The session stays in that browser.`;
    let hint = "";
    if (targets.length)
      hint = korean
        ? "로그인 후 원하는 사이트 탭에서 Neko Agent 확장을 누르세요."
        : "After sign-in, click the Neko Agent extension on the site you want to connect.";
    if (!rejected)
      hint += korean
        ? " 이 창에서는 Google의 ‘인증 방법 더보기’를 선택할 수도 있어요."
        : " You can also choose another verification method here.";
    return input.ask(owner, {
      type: "info",
      buttons,
      defaultId: 0,
      cancelId: 0,
      message,
      detail: [detail, hint.trim()].filter(Boolean).join("\n\n"),
    });
  }
  const check = async () => {
    timer = undefined;
    if (!current() || shown.has(kind())) return;
    const reason = kind();
    const original = sourceRoot();
    const promptUrl = contents.getURL();
    shown.add(reason);
    const targets = input.connectChrome ? (input.tabBrowsers?.() ?? ["Chrome"]) : [];
    const choice = await offer(original, reason, targets);
    const selected = targets[choice.response - 2];
    if (
      (choice.response === 1 || selected) &&
      !owner.isDestroyed() &&
      !contents.isDestroyed() &&
      contents.getURL() === promptUrl &&
      (reason === "rejected"
        ? googleSigninRejected(contents.getURL())
        : googlePasskeyChallenge(contents.getURL())) &&
      !sourceContents.isDestroyed() &&
      sourceRoot() === original
    ) {
      if (selected) await input.connectChrome?.(original ?? googleSignInHome, selected);
      else await input.open(original ?? googleSignInHome);
    }
  };
  const active = signIns.get(sourceContents) ?? new Set<object>();
  signIns.set(sourceContents, active);
  function schedule() {
    if (!contents.isDestroyed() && loginPage(contents.getURL())) active.add(contents);
    else active.delete(contents);
    if (!contents.isDestroyed() && sourceContents === contents) {
      const root = siteRoot(contents.getURL());
      if (root) origins.set(contents, root);
      else if (!loginPage(contents.getURL())) origins.delete(contents);
    }
    clearTimeout(timer);
    if (current() && !shown.has(kind()))
      timer = setTimeout(() => void check().catch(() => {}), 2200);
  }
  contents.on("did-navigate", schedule);
  contents.on("did-navigate-in-page", schedule);
  contents.on("focus", schedule);
  contents.once("destroyed", () => {
    active.delete(contents);
    clearTimeout(timer);
  });
  schedule();
}

// A rejected bookmark must not silently connect the page underneath it.
export function connectionRoot(
  contents: { getURL: () => string },
  savedSite: unknown,
): string | null {
  if (savedSite === undefined)
    return originalSite(contents) ?? (googlePage(contents.getURL(), /^\//) ? googleSignInHome : "");
  if (typeof savedSite !== "string" || siteRoot(savedSite) !== savedSite) return null;
  return savedSite;
}
