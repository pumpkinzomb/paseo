import type { BrowserWindow, WebContents, MessageBoxOptions } from "electron";

// Do not inspect sign-in page contents or forward authentication URLs.
export function googlePasskeyChallenge(raw: string) {
  try {
    const url = new URL(raw);
    return (
      url.origin === "https://accounts.google.com" &&
      !url.username &&
      !url.password &&
      /\/challenge\/(?:pk|passkey|webauthn)(?:\/|$)/i.test(url.pathname)
    );
  } catch {
    return false;
  }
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
  let shown = false;
  let timer: NodeJS.Timeout | undefined;
  const opener =
    sourceContents !== contents && !sourceContents.isDestroyed()
      ? siteRoot(sourceContents.getURL())
      : undefined;
  const current = () =>
    !contents.isDestroyed() &&
    !owner.isDestroyed() &&
    owner.isFocused() &&
    contents.isFocused() &&
    googlePasskeyChallenge(contents.getURL());
  const check = async () => {
    timer = undefined;
    if (shown || !current()) return;
    shown = true;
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
    const choice = await input.ask(owner, {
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
    });
    if (
      choice.response === 1 &&
      opener &&
      !contents.isDestroyed() &&
      googlePasskeyChallenge(contents.getURL()) &&
      !sourceContents.isDestroyed() &&
      siteRoot(sourceContents.getURL()) === opener
    )
      await input.open(opener);
  };
  function schedule() {
    clearTimeout(timer);
    if (!shown && current()) timer = setTimeout(() => void check().catch(() => {}), 2200);
  }
  contents.on("did-navigate", schedule);
  contents.on("did-navigate-in-page", schedule);
  contents.on("focus", schedule);
  contents.once("destroyed", () => clearTimeout(timer));
  schedule();
}
