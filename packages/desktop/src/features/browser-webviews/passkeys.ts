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
  const check = async () => {
    timer = undefined;
    if (!current() || shown.has(kind())) return;
    const reason = kind();
    const original = opener;
    shown.add(reason);
    const buttons = [korean ? "이 창에서 계속" : "Continue here"];
    if (opener) buttons.push(korean ? "기본 브라우저에서 열기" : "Open in default browser");
    let extra = "";
    if (opener) {
      extra = korean
        ? "\n\n패스키를 쓰려면 " +
          opener +
          " 에서 다시 로그인하세요. 기본 브라우저의 로그인은 이 창에 적용되지 않아요."
        : "\n\nTo use a passkey, sign in again at " +
          opener +
          ". The session stays in your default browser.";
    }
    const choice = await input.ask(
      owner,
      reason === "rejected"
        ? rejectionPrompt(korean, original)
        : {
            type: "info",
            buttons,
            defaultId: 0,
            cancelId: 0,
            message: korean
              ? "이 창에서는 기존 Google 패스키를 사용할 수 없어요"
              : "Existing Google passkeys are unavailable in this window",
            detail:
              (korean
                ? "Google 화면에서 ‘다른 방법 시도’를 선택하면 이 창에서 로그인을 이어갈 수 있어요."
                : "Select “Try another way” on the Google page to continue here.") + extra,
          },
    );
    if (
      choice.response === 1 &&
      original &&
      !owner.isDestroyed() &&
      !contents.isDestroyed() &&
      (reason === "rejected"
        ? googleSigninRejected(contents.getURL())
        : googlePasskeyChallenge(contents.getURL())) &&
      !sourceContents.isDestroyed() &&
      (sourceContents === contents ? opener : siteRoot(sourceContents.getURL())) === original
    )
      await input.open(original);
  };
  function schedule() {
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
  contents.once("destroyed", () => clearTimeout(timer));
  schedule();
}
