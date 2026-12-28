// No access to cookies, history, credentials or other tabs. Only an explicit
// toolbar click grants activeTab. Never accept a script or a tab id from a page.
let link;
function allowedSite(url) {
  return (
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !url.port &&
    ![
      "accounts.google.com",
      "myaccount.google.com",
      "login.microsoftonline.com",
      "appleid.apple.com",
      "auth.openai.com",
    ].includes(url.hostname) &&
    /\.[a-z]{2,}$/i.test(url.hostname) &&
    !/\.(internal|local|localhost)$/i.test(url.hostname)
  );
}
function close(connection) {
  if (link !== connection) return;
  link = undefined;
  chrome.action.setBadgeText({ text: "" });
  connection.port.disconnect();
}
chrome.runtime.onConnectExternal.addListener((port) => {
  // Chrome can report the original navigation even after replaceState removed the fragment.
  const sender = port.sender;
  const picker = /^http:\/\/127\.0\.0\.1:\d+\/(?:#([a-f0-9]{64}))?$/.exec(sender?.url);
  if (port.name !== "neko-tab-v1" || !sender?.tab?.id || sender.frameId !== 0 || !picker)
    return port.disconnect();
  if (link) {
    port.postMessage({ busy: true });
    port.disconnect();
    return;
  }
  const current = { port, consumer: sender.tab.id, epoch: 0, loading: false };
  link = current;
  port.onDisconnect.addListener(() => close(current));
  port.onMessage.addListener(async (msg) => {
    if (link !== current) return;
    try {
      if (!current.code) {
        const url = msg.site === null ? null : new URL(msg.site);
        if (url && (!allowedSite(url) || url.origin !== msg.site)) return close(current);
        if (!/^[a-f0-9]{6}$/.test(msg.code)) return close(current);
        if (picker[1] && !picker[1].startsWith(msg.code)) return close(current);
        current.code = msg.code;
        current.origin = url?.origin;
        await chrome.action.setBadgeText({ text: "LINK" });
        port.postMessage({ ready: true, protocol: 2 });
        return;
      }
      if (msg.keepAlive === true) return;
      await dispatch(current, msg);
    } catch {
      close(current);
    }
  });
});

async function dispatch(current, msg) {
  const port = current.port;
  if (!current.target || !Number.isSafeInteger(msg.seq)) return close(current);
  const epoch = current.epoch;
  const probe = msg.task === null;
  const reply = (result) => {
    if (link === current) port.postMessage({ seq: msg.seq, result });
  };
  const paused = () => reply(probe ? { paused: true } : { error: true });
  if (current.loading || (!probe && (!current.documentId || msg.epoch !== epoch))) return paused();
  // Probe the current main frame. Commands may only address its verified document.
  const target = probe
    ? { tabId: current.target, frameIds: [0] }
    : { tabId: current.target, documentIds: [current.documentId] };
  let response;
  try {
    response = await chrome.scripting.executeScript({
      target,
      func: inspect,
      args: [current.origin, msg.task, null, epoch],
    });
  } catch {
    if (current.epoch !== epoch) return paused();
    return close(current);
  }
  if (link !== current) return;
  if (current.epoch !== epoch) return paused();
  const { documentId, result } = response[0] ?? {};
  if (!result || !documentId) return close(current);
  if (probe) return acceptDocument(current, documentId, result, reply, paused);
  if (documentId !== current.documentId) return close(current);
  reply(result);
}
function acceptDocument(current, documentId, result, reply, paused) {
  if (!result.ok) return close(current);
  if (current.documentId && current.documentId !== documentId) {
    current.documentId = undefined;
    current.epoch++;
    return paused();
  }
  current.documentId = documentId;
  return reply({ ok: true, epoch: current.epoch });
}
chrome.action.onClicked.addListener(async (tab) => {
  const current = link;
  if (!current) return;
  if (current.target) return close(current);
  try {
    const url = new URL(tab.url);
    if (
      !current.code ||
      !tab.id ||
      !allowedSite(url) ||
      (current.origin && url.origin !== current.origin) ||
      tab.id === current.consumer
    ) {
      const port = current.port;
      port.postMessage({ retry: true });
      return;
    }
    current.origin = url.origin;
    current.target = tab.id;
    const epoch = current.epoch;
    const [{ result, documentId }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: inspect,
      args: [current.origin, null, current.code, epoch],
    });
    if (!result?.ok || !documentId || link !== current || epoch !== current.epoch)
      return close(current);
    current.documentId = documentId;
    const stream = await chrome.tabCapture.getMediaStreamId({
      targetTabId: tab.id,
      consumerTabId: current.consumer,
    });
    if (link !== current) return;
    await chrome.action.setBadgeText({ text: "ON" });
    const port = current.port;
    port.postMessage({ stream, origin: current.origin });
  } catch {
    close(current);
  }
});
chrome.tabs.onRemoved.addListener((id) => {
  if (link && (id === link.target || id === link.consumer)) close(link);
});
chrome.tabs.onUpdated.addListener((id, change) => {
  const current = link;
  if (!current || current.target !== id) return;
  if (change.url) {
    try {
      if (new URL(change.url).origin !== current.origin) return close(current);
    } catch {
      return close(current);
    }
  }
  if (change.status === "loading" || change.url) {
    current.epoch++;
    current.documentId = undefined;
  }
  if (change.status === "loading") current.loading = true;
  if (change.status === "complete") current.loading = false;
});

// Runs only in the isolated world of the selected document. Keep refs there;
// a recycled index must never target another control after a new snapshot.
function inspect(origin, task, code, epoch = 0) {
  function check() {
    if (task && !(task.deadline > Date.now())) return { error: true };
    if (
      location.origin !== origin ||
      /(?:^|\/)(?:login|signin|sign-in|oauth2?|authorize|challenge|password|mfa|auth)(?:\/|$)/i.test(
        location.pathname,
      ) ||
      [
        ...document.querySelectorAll(
          'input[type=password],input[autocomplete*="password"],input[autocomplete="one-time-code"],input[autocomplete^="cc-"],iframe',
        ),
      ].some(
        (el) =>
          el.getClientRects().length &&
          (el.tagName !== "IFRAME" || /accounts\.google\.com|login|signin|oauth/i.test(el.src)),
      )
    )
      return null;
    if (code) {
      const prompt = navigator.language.startsWith("ko")
        ? "네코 오른쪽 패널의 코드와 일치하면 이 탭의 화면 공유, 클릭, 입력을 허용하세요."
        : "Allow screen sharing, clicks and typing only if this code matches the Neko panel.";
      if (!globalThis.confirm(["Neko Agent · " + code, origin, prompt].join("\n"))) return null;
      globalThis.nekoRefs = new Map();
    }
    return { ok: true };
  }
  if (globalThis.nekoEpoch !== epoch || globalThis.nekoUrl !== location.href) {
    globalThis.nekoRefs = new Map();
    globalThis.nekoEpoch = epoch;
    globalThis.nekoUrl = location.href;
  }
  const guard = check();
  if (!guard?.ok || !task) return guard;
  const refs = (globalThis.nekoRefs ??= new Map());
  const label = (el) =>
    (
      el.getAttribute("aria-label") ||
      el.innerText ||
      el.getAttribute("placeholder") ||
      el.title ||
      ""
    )
      .trim()
      .slice(0, 150);
  const visible = (el) =>
    el?.isConnected && el.getClientRects().length && getComputedStyle(el).visibility === "visible";
  if (task.command === "snapshot") {
    refs.clear();
    const lines = [];
    for (const el of document.querySelectorAll(
      "a[href],button,input,textarea,[role=button],[role=link],[role=textbox]",
    )) {
      if (!visible(el) || el.disabled) continue;
      const id =
        "@e" +
        (globalThis.nekoNext =
          (globalThis.nekoNext ?? crypto.getRandomValues(new Uint32Array(1))[0]) + 1);
      refs.set(id, { el, name: label(el) });
      lines.push(
        "- " +
          (el.getAttribute("role") ||
            { A: "link", BUTTON: "button", INPUT: "textbox", TEXTAREA: "textbox" }[el.tagName] ||
            "control") +
          " " +
          JSON.stringify(label(el)) +
          " [ref=" +
          id +
          "]",
      );
      if (lines.length >= 200) break;
    }
    const text = document.body.innerText;
    lines.unshift("- text: " + JSON.stringify(text.slice(0, 10000)));
    return {
      snapshot: lines.join("\n"),
      title: document.title.slice(0, 180),
      count: refs.size,
      truncated: text.length > 10000 || refs.size === 200,
    };
  }
  return applyAction();
  function applyAction() {
    const entry = refs.get(task.ref);
    if (!entry || !visible(entry.el) || entry.el.disabled || label(entry.el) !== entry.name)
      return { error: true };
    const el = entry.el;
    if (task.command === "click") {
      el.scrollIntoView({ block: "nearest" });
      el.click();
      return { ok: true };
    }
    if (
      (task.command === "fill" || task.command === "type") &&
      !el.readOnly &&
      (el instanceof HTMLTextAreaElement ||
        (el instanceof HTMLInputElement && ["text", "search", "url"].includes(el.type))) &&
      !/pass|secret|token|otp|credit|password|code|key/i.test(
        [el.name, el.id, el.autocomplete, entry.name].join(" "),
      )
    ) {
      const proto =
        el instanceof HTMLTextAreaElement
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
      el.focus();
      Object.getOwnPropertyDescriptor(proto, "value").set.call(
        el,
        (task.command === "type" ? el.value : "") + task.value,
      );
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: true };
    }
    return { error: true };
  }
}
