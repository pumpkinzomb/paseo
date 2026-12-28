import type {
  BrowserWindow,
  MessageBoxOptions,
  SelectWebauthnAccountDetails,
  WebContents,
} from "electron";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

export function platformGroup(metadata: unknown) {
  if (!metadata || typeof metadata !== "object" || !("nekoWebAuthnGroup" in metadata)) return;
  const group = metadata.nekoWebAuthnGroup;
  return typeof group === "string" && /^[A-Z0-9]{10}\.sh\.paseo\.local\.webauthn$/.test(group)
    ? group
    : undefined;
}

export function enableDevicePasskeys(app: Electron.App) {
  if (
    process.platform !== "darwin" ||
    !app.isPackaged ||
    !existsSync(join(process.resourcesPath, "..", "embedded.provisionprofile"))
  )
    return false;
  const group = platformGroup(
    JSON.parse(readFileSync(join(app.getAppPath(), "package.json"), "utf8")),
  );
  if (!group) return false;
  app.configureWebAuthn({ touchID: { keychainAccessGroup: group } });
  return true;
}

interface Owner {
  window: BrowserWindow;
  source: WebContents;
  korean: boolean;
  ask: (parent: BrowserWindow, opts: MessageBoxOptions) => Promise<{ response: number }>;
}
const owners = new WeakMap<WebContents, Owner>();
const installed = new WeakSet<Electron.Session>();
const selecting = new WeakSet<WebContents>();
function matches(contents: WebContents, owner: Owner, details: SelectWebauthnAccountDetails) {
  const { frame, relyingPartyId } = details;
  if (
    !frame ||
    frame.detached ||
    contents.isDestroyed() ||
    owner.source.isDestroyed() ||
    owner.window.isDestroyed() ||
    contents.mainFrame !== frame
  )
    return false;
  const url = new URL(frame.url);
  return (
    url.protocol === "https:" &&
    (url.hostname === relyingPartyId || url.hostname.endsWith("." + relyingPartyId))
  );
}
export async function chooseAccount(
  contents: WebContents,
  owner: Owner,
  details: SelectWebauthnAccountDetails,
) {
  if (
    selecting.has(contents) ||
    !details.accounts.length ||
    !matches(contents, owner, details) ||
    !contents.isFocused() ||
    !owner.window.isFocused()
  )
    return;
  const before = details.frame?.url;
  const labels = details.accounts.map(({ displayName, name }, i) => {
    const label = [...new Set([displayName, name].filter(Boolean))]
      .join(" · ")
      .replace(/[\p{Cc}\p{Cf}]/gu, " ")
      .slice(0, 120);
    return label || String(i + 1);
  });
  const cancelId = labels.length;
  selecting.add(contents);
  try {
    const { response } = await owner.ask(owner.window, {
      type: "question",
      message: owner.korean ? "패스키로 로그인할 계정 선택" : "Choose a passkey account",
      detail: details.relyingPartyId,
      buttons: [...labels, owner.korean ? "취소" : "Cancel"],
      cancelId,
      defaultId: cancelId,
      noLink: true,
    });
    if (matches(contents, owner, details) && details.frame?.url === before)
      return details.accounts[response]?.credentialId;
    return undefined;
  } finally {
    selecting.delete(contents);
  }
}

// The native account picker is independent of the renderer, the agent and the page.
export function registerPasskeyPicker(
  contents: WebContents,
  owner: Owner,
  resolve: (frame: Electron.WebFrameMain) => WebContents | undefined,
) {
  owners.set(contents, owner);
  const session = contents.session;
  if (installed.has(session)) return;
  installed.add(session);
  session.on("select-webauthn-account", (_event, details, callback) => {
    void (async () => {
      let id: string | undefined;
      try {
        const target =
          details.frame && !details.frame.detached ? resolve(details.frame) : undefined;
        const context = target && owners.get(target);
        if (target && context) id = await chooseAccount(target, context, details);
      } catch {
        /* A closing window cancels authentication. */
      } finally {
        callback(id);
      }
    })();
  });
}
