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
function rejectionPrompt(korean: boolean, opener?: string): MessageBoxOptions {
  const site = opener ?? (korean ? "원래 사이트" : "the original site");
  return {
    type: "info",
    defaultId: 0,
    cancelId: 0,
    buttons: [
      korean ? "닫기" : "Close",
      ...(opener ? [korean ? "기본 브라우저에서 열기" : "Open in default browser"] : []),
    ],
    message: korean
      ? "Google이 이 창에서 로그인을 거부했어요"
      : "Google rejected sign-in in this window",
    detail: korean
      ? `Chrome이나 Safari에서 ${site}에 다시 로그인하세요. 로그인 상태는 해당 브라우저에만 유지돼요.`
      : `Sign in again at ${site} in Chrome or Safari. You will stay signed in only in that browser.`,
  };
}
export function siteRoot(raw: string) {
  try {
    const url = new URL(raw);
    if (
      url.protocol !== "https:" ||
      url.port ||
      url.username ||
      url.password ||
      url.hostname === "accounts.google.com" ||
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
  connectChrome?: (root: string) => Promise<void>;
}) {
  const { contents, sourceContents, owner, korean } = input;
  const shown = new Set<string>();
  let timer: NodeJS.Timeout | undefined;
  let opener =
    sourceContents !== contents && !sourceContents.isDestroyed()
      ? siteRoot(sourceContents.getURL())
      : siteRoot(contents.getURL());
  const kind = () => (googleSigninRejected(contents.getURL()) ? "rejected" : "passkey");
  const current = () =>
    !contents.isDestroyed() &&
    !owner.isDestroyed() &&
    owner.isFocused() &&
    contents.isFocused() &&
    (googleSigninRejected(contents.getURL()) || googlePasskeyChallenge(contents.getURL()));
  function offer(original: string | undefined, reason: string) {
    const buttons = [korean ? "이 창에서 계속" : "Continue here"];
    if (original) buttons.push(korean ? "기본 브라우저에서 열기" : "Open in default browser");
    if (original && input.connectChrome)
      buttons.push(korean ? "Chrome에서 로그인하고 연결" : "Sign in and connect Chrome");
    if (reason === "rejected") {
      buttons[0] = korean ? "닫기" : "Close";
      return input.ask(owner, { ...rejectionPrompt(korean, original), buttons });
    }
    return input.ask(owner, {
      type: "info",
      buttons,
      defaultId: 0,
      cancelId: 0,
      message: korean
        ? "이 창에서는 기존 Google 패스키를 사용할 수 없어요"
        : "Existing Google passkeys are unavailable in this window",
      detail: korean
        ? "Google 화면에서 ‘다른 방법 시도’를 선택하거나 브라우저에서 원래 사이트에 다시 로그인하세요. 로그인은 해당 브라우저에 유지돼요."
        : "Select “Try another way” or sign in at the original site in your browser. Your session stays in that browser.",
    });
  }
  const check = async () => {
    timer = undefined;
    if (!current() || shown.has(kind())) return;
    const reason = kind();
    const original = opener;
    shown.add(reason);
    const choice = await offer(original, reason);
    if (
      (choice.response === 1 || (choice.response === 2 && input.connectChrome)) &&
      original &&
      !owner.isDestroyed() &&
      !contents.isDestroyed() &&
      (reason === "rejected"
        ? googleSigninRejected(contents.getURL())
        : googlePasskeyChallenge(contents.getURL())) &&
      !sourceContents.isDestroyed() &&
      (sourceContents === contents ? opener : siteRoot(sourceContents.getURL())) === original
    ) {
      if (choice.response === 2) await input.connectChrome?.(original);
      else await input.open(original);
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
    if (
      sourceContents === contents &&
      !contents.isDestroyed() &&
      !googlePage(contents.getURL(), /^\//)
    )
      opener = siteRoot(contents.getURL());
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
