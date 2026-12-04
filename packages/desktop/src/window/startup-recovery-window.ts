import { app, BrowserWindow } from "electron";
import { PRODUCT_DISPLAY_NAME } from "../product-brand.js";
import type { StartupIssue } from "../desktop-startup.js";

const retryUrl = "https://paseo-startup.invalid/retry";

export async function openStartupRecoveryWindow(issue: StartupIssue): Promise<void> {
  await app.whenReady();
  const korean = app.getLocale().split(/[-_]/)[0] === "ko";
  const text = korean
    ? {
        title: `${PRODUCT_DISPLAY_NAME}를 시작하지 못했어요`,
        detail:
          issue === "installed-update"
            ? "업데이트 상태를 확인하지 못했어요. 설치나 정리를 강행하지 않았어요."
            : "내부 서버에 연결할 수 없어요. 서버가 시작된 다음 다시 시도해 주세요.",
        retry: "다시 시작",
      }
    : {
        title: `${PRODUCT_DISPLAY_NAME} could not finish starting`,
        detail:
          issue === "installed-update"
            ? `${PRODUCT_DISPLAY_NAME} could not verify the update state. It did not force installation or cleanup.`
            : `${PRODUCT_DISPLAY_NAME} could not connect to its local server. Try again after the server starts.`,
        retry: `Restart ${PRODUCT_DISPLAY_NAME}`,
      };
  const window = new BrowserWindow({
    width: 460,
    height: 280,
    title: PRODUCT_DISPLAY_NAME,
    show: false,
    autoHideMenuBar: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  let restarting = false;
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event, url) => {
    event.preventDefault();
    if (url !== retryUrl || restarting) return;
    restarting = true;
    app.relaunch();
    app.exit(0);
  });
  window.on("closed", () => {
    if (!restarting) app.quit();
  });
  // Static copy only. Raw system errors belong in the main-process log, not a renderer.
  const html = `<!doctype html><html lang="${korean ? "ko" : "en"}">
    <meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
    <title>${PRODUCT_DISPLAY_NAME}</title>
    <style>
      :root{color-scheme:light dark} body{font:15px system-ui;margin:32px}
      h1{font-size:22px} p{line-height:1.5} a{display:inline-block;padding:9px 14px;margin-top:10px;
      color:LinkText;border:1px solid currentColor;border-radius:7px;text-decoration:none}
    </style>
    <h1>${text.title}</h1><p>${text.detail}</p><a href="${retryUrl}">${text.retry}</a></html>`;
  await window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  window.show();
}
