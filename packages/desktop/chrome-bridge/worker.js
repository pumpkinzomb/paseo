// No access to cookies, history, credentials or other tabs. Only an explicit
// toolbar click grants activeTab. Never accept a script or a tab id from a page.
// Only picker ports that the user opened can pair. Each completed pairing
// remains pinned to one source tab and one consumer until either closes.
const links = new Set();
const pendingLink = () => [...links].find((item) => !item.target);
const targetLink = (id) => [...links].find((item) => item.target && item.target === id);
function updateBadge() {
  const idle = links.size ? "ON" : "";
  return chrome.action.setBadgeText({ text: pendingLink() ? "LINK" : idle });
}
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
  if (!links.delete(connection)) return;
  void updateBadge();
  connection.port.disconnect();
}
chrome.runtime.onConnectExternal.addListener((port) => {
  // Chrome can report the original navigation even after replaceState removed the fragment.
  const sender = port.sender;
  const picker = /^http:\/\/127\.0\.0\.1:\d+\/(?:#([a-f0-9]{64}))?$/.exec(sender?.url);
  if (!sender?.tab?.id || sender.frameId !== 0 || !picker) return port.disconnect();
  if (port.name.startsWith("neko-resume:")) return resumeLink(port, sender);
  if (port.name !== "neko-tab-v1") return port.disconnect();
  if (pendingLink() || [...links].some((item) => item.consumer === sender.tab.id)) {
    port.postMessage({ busy: true });
    port.disconnect();
    return;
  }
  const current = { port, consumer: sender.tab.id, epoch: 0, loading: false };
  links.add(current);
  attachLink(current, port);
});
function resumeLink(port, sender) {
  const prior = [...links].find((link) => link.consumer === sender.tab.id);
  if (
    !prior?.reconnect ||
    !prior.detached ||
    prior.source !== sender.url ||
    prior.reconnect !== port.name.slice(12)
  )
    return port.disconnect();
  clearTimeout(prior.detached);
  prior.detached = undefined;
  prior.port = port;
  attachLink(prior, port);
  port.postMessage({ resumed: true });
}
function attachLink(current, port) {
  port.onDisconnect.addListener(() => {
    if (current.port !== port || !links.has(current)) return;
    if (!current.target || !current.reconnect) return close(current);
    current.epoch++;
    current.documentId = undefined;
    current.detached = setTimeout(() => close(current), 8000);
  });
  port.onMessage.addListener(async (msg) => {
    if (!links.has(current) || current.port !== port || current.detached) return;
    try {
      if (!current.code) {
        const url = msg.site === null ? null : new URL(msg.site);
        if (url && (!allowedSite(url) || url.origin !== msg.site)) return close(current);
        if (!/^[a-f0-9]{6}$/.test(msg.code)) return close(current);
        const fragment = new URL(port.sender.url).hash;
        if (fragment && !fragment.slice(1).startsWith(msg.code)) return close(current);
        current.source = port.sender.url;
        if (typeof msg.reconnect === "string" && /^[a-f0-9-]{36}$/.test(msg.reconnect))
          current.reconnect = msg.reconnect;
        current.code = msg.code;
        current.origin = url?.origin;
        await updateBadge();
        port.postMessage({ ready: true, protocol: 2 });
        return;
      }
      if (msg.keepAlive === true) return;
      await dispatch(current, msg);
    } catch {
      close(current);
    }
  });
}

async function dispatch(current, msg) {
  const port = current.port;
  if (!current.target || !Number.isSafeInteger(msg.seq)) return close(current);
  const epoch = current.epoch;
  const probe = msg.task === null;
  const reply = (result) => {
    if (links.has(current) && current.port === port && !current.detached)
      port.postMessage({ seq: msg.seq, result });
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
  if (!links.has(current) || current.port !== port || current.detached) return;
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
  return reply({
    ok: true,
    epoch: current.epoch,
    ...(result.frameId ? { frameId: result.frameId } : {}),
  });
}
chrome.action.onClicked.addListener(async (tab) => {
  const current = pendingLink();
  const bound = targetLink(tab.id);
  if (bound && current) {
    const port = current.port;
    port.postMessage({ retry: true });
    return;
  }
  if (bound) return close(bound);
  if (!current) return;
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
    if (!result?.ok || !documentId || !links.has(current) || epoch !== current.epoch)
      return close(current);
    current.documentId = documentId;
    const stream = await chrome.tabCapture.getMediaStreamId({
      targetTabId: tab.id,
      consumerTabId: current.consumer,
    });
    if (!links.has(current)) return;
    await updateBadge();
    const port = current.port;
    port.postMessage({ stream, origin: current.origin });
  } catch {
    close(current);
  }
});
chrome.tabs.onRemoved.addListener((id) => {
  for (const item of links) if (id === item.target || id === item.consumer) close(item);
});
chrome.tabs.onUpdated.addListener((id, change) => {
  const current = targetLink(id);
  if (!current) return;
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
    globalThis.nekoFrames = new Map();
    globalThis.nekoEditor = undefined;
  }
  const guard = check();
  if (!guard?.ok || code) return guard;
  // Keep targets in the selected document only. A changed URL, document, scroll
  // offset, label, destination or hit target invalidates the older image.
  const frames = (globalThis.nekoFrames ??= new Map());
  const selector =
    "a[href],button,[role=button],[role=link],input[type=button],input[type=submit],input:not([type]),input[type=text],input[type=search],input[type=url],textarea";
  const geometry = () => [innerWidth, innerHeight, scrollX, scrollY].join(":");
  const identity = (el) =>
    [el.textContent?.slice(0, 200), el.getAttribute("aria-label"), el.href, el.value].join("\n");
  if (!task) return captureTargets();
  function captureTargets() {
    const frameId = crypto.randomUUID();
    const targets = new Map();
    let examined = 0;
    for (const el of document.querySelectorAll(selector)) {
      if (++examined > 500) break;
      const rect = el.getBoundingClientRect();
      if (
        !el.disabled &&
        rect.bottom > 0 &&
        rect.top < innerHeight &&
        rect.right > 0 &&
        rect.left < innerWidth
      )
        targets.set(el, { id: identity(el), bounds: bounds(rect) });
    }
    frames.set(frameId, { geometry: geometry(), targets, time: Date.now() });
    while (frames.size > 8) frames.delete(frames.keys().next().value);
    return { ok: true, frameId };
  }
  function editable(el) {
    return (
      !el.disabled &&
      !el.readOnly &&
      (el instanceof HTMLTextAreaElement ||
        (el instanceof HTMLInputElement && ["text", "search", "url"].includes(el.type))) &&
      !/pass|secret|token|otp|credit|password|code|key|cc-/i.test(
        [el.name, el.id, el.autocomplete, el.placeholder, el.getAttribute("aria-label")].join(" "),
      )
    );
  }
  if (task.command === "panel") return handlePanel();
  function handlePanel() {
    const prior = frames.get(task.frameId);
    if (
      !prior ||
      Date.now() - prior.time > 4000 ||
      geometry() !== prior.geometry ||
      !(task.x >= 0 && task.x < 1 && task.y >= 0 && task.y < 1)
    )
      return { error: true };
    const hit = document.elementFromPoint(task.x * innerWidth, task.y * innerHeight);
    if (!hit) return { error: true };
    if (task.deltaY !== undefined) {
      if (!Number.isFinite(task.deltaY) || Math.abs(task.deltaY) > 1200) return { error: true };
      return scrollAt(hit);
    } else {
      const el = hit.closest(selector);
      const entry = prior.targets.get(el);
      if (
        !entry ||
        el.disabled ||
        entry.id !== identity(el) ||
        entry.bounds !== bounds(el.getBoundingClientRect())
      )
        return { error: true };
      return activate(el);
    }
  }
  function activate(el) {
    frames.clear();
    globalThis.nekoEditor = undefined;
    if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
      if (editable(el)) {
        return focusControl(el);
      }
      if (el.type !== "button" && el.type !== "submit") return { error: true };
    }
    el.click();
    return { ok: true };
  }
  function bounds(r) {
    return [r.left, r.right, r.top, r.bottom].join(":");
  }
  function scrollAt(hit) {
    let parent = hit;
    while (
      parent &&
      !(
        parent.scrollHeight > parent.clientHeight &&
        /auto|scroll/.test(getComputedStyle(parent).overflowY)
      )
    )
      parent = parent.parentElement;
    (parent ?? window).scrollBy(0, task.deltaY);
    return { ok: true };
  }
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
  if (task.command === "panelKey") return handleKey();
  function focusControl(el) {
    const button = !editable(el);
    if (!button && el.value.length > 32000) return { error: true };
    el.focus();
    if (document.activeElement !== el) return { error: true };
    const id = crypto.randomUUID();
    globalThis.nekoEditor = { el, id, identity: identity(el), button };
    return {
      ok: true,
      editor: id,
      text: button ? "" : el.value,
      multiline: el.tagName === "TEXTAREA",
      button,
    };
  }
  function moveFocus(backwards) {
    const controls = Array.from(document.querySelectorAll(selector))
      .filter(
        (el) =>
          visible(el) &&
          !el.disabled &&
          el.tabIndex >= 0 &&
          !el.closest("[inert]") &&
          (editable(el) ||
            el.matches(
              "button,a[href],input[type=button],input[type=submit],[role=button]:not(input),[role=link]:not(input)",
            )),
      )
      .sort((a, b) => (a.tabIndex || Infinity) - (b.tabIndex || Infinity));
    if (!controls.length) return { error: true };
    if (backwards) controls.reverse();
    return focusControl(controls[(controls.indexOf(document.activeElement) + 1) % controls.length]);
  }
  function handleKey() {
    const prior = frames.get(task.frameId);
    if (!prior || Date.now() - prior.time > 4000 || prior.geometry !== geometry())
      return { error: true };
    frames.delete(task.frameId);
    switch (task.key) {
      case "find":
      case "previous":
        if (!task.value) return { error: true };
        return {
          ok: window.find(task.value, false, task.key === "previous", true, false, false, false),
        };
      case "reload":
        frames.clear();
        globalThis.nekoEditor = undefined;
        location.reload();
        return { ok: true };
      case "escape":
        globalThis.nekoEditor = undefined;
        window.getSelection()?.removeAllRanges();
        return { ok: true };
      case "nextField":
      case "previousField":
      case "enter":
        return editKey();
      default:
        return { error: true };
    }
  }
  function editKey() {
    const editor = globalThis.nekoEditor;
    if (task.ref) {
      if (
        !editor ||
        editor.id !== task.ref ||
        document.activeElement !== editor.el ||
        !visible(editor.el) ||
        identity(editor.el) !== editor.identity
      )
        return { error: true };
      if (editor.button) {
        globalThis.nekoEditor = undefined;
        if (task.key === "enter") return activate(editor.el);
      } else if (!commitEditor().ok) return { error: true };
    } else if (task.key === "enter") return { error: true };
    else globalThis.nekoEditor = undefined;
    if (task.key === "enter") return { ok: true };
    return moveFocus(task.key === "previousField");
  }
  if (task.command === "panelText") return commitEditor();
  function commitEditor() {
    const editor = globalThis.nekoEditor;
    if (
      !editor ||
      editor.id !== task.ref ||
      typeof task.value !== "string" ||
      task.value.length > 32000
    )
      return { error: true };
    globalThis.nekoEditor = undefined;
    const el = editor.el;
    if (
      !visible(el) ||
      !editable(el) ||
      document.activeElement !== el ||
      editor.identity !== identity(el)
    )
      return { error: true };
    if (el.value !== task.value) setText(el, task.value);
    return { ok: true };
  }
  function setText(el, value) {
    const proto =
      el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    el.focus();
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }
  return routeAction();
  function routeAction() {
    if (task.command === "scroll" && !task.ref) {
      if (!Number.isFinite(task.deltaX) || !Number.isFinite(task.deltaY)) return { error: true };
      window.scrollBy(task.deltaX, task.deltaY);
      return { ok: true };
    }
    if (task.command === "snapshot" && task.windowPress) return matchWindow(task.windowPress);
    if (task.command === "snapshot") return snapshot();
    return applyAction();
  }
  function uniqueTarget(t) {
    if (
      document.visibilityState !== "visible" ||
      Math.abs(screenX - t.x) > 2 ||
      Math.abs(screenY - t.y) > 2 ||
      Math.abs(outerWidth - t.width) > 2 ||
      Math.abs(outerHeight - t.height) > 2
    )
      return;
    const normal = (s) => s.trim().replace(/\s+/g, " ");
    const matches = Array.from(document.querySelectorAll(selector)).filter((el) => {
      let role = el.getAttribute("role");
      if (!role && el.tagName === "A") role = "link";
      if (!role && (el.tagName === "BUTTON" || ["button", "submit"].includes(el.type)))
        role = "button";
      return role === t.role && visible(el) && normal(label(el)) === normal(t.name);
    });
    if (matches.length !== 1) return;
    const el = matches[0];
    if (el.disabled || el.closest('[inert],[aria-disabled="true"]')) return;
    const rect = el.getBoundingClientRect();
    if (
      el.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2))
    )
      return el;
  }
  async function matchWindow(t) {
    const page = location.href;
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(page));
    if (
      Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("") !==
        t.digest ||
      page !== location.href ||
      !check()?.ok
    )
      return { error: true };
    const el = uniqueTarget(t);
    if (!el) return { error: true };
    for (const [id, entry] of refs) if (entry.target) refs.delete(id);
    const id =
      "@e" +
      (globalThis.nekoNext =
        (globalThis.nekoNext ?? crypto.getRandomValues(new Uint32Array(1))[0]) + 1);
    refs.set(id, {
      el,
      name: label(el),
      target: t,
      identity: identity(el),
      expires: Date.now() + 6000,
    });
    return { snapshot: "", title: "", count: 1, windowPressRef: id };
  }
  function snapshot() {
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
  function pressMatchedTarget(entry) {
    refs.delete(task.ref);
    if (
      task.command !== "click" ||
      Date.now() >= entry.expires ||
      uniqueTarget(entry.target) !== entry.el ||
      identity(entry.el) !== entry.identity
    )
      return { error: true };
    entry.el.click();
    return { ok: true };
  }
  function applyAction() {
    const entry = refs.get(task.ref);
    if (entry?.target) return pressMatchedTarget(entry);
    if (!entry || !visible(entry.el) || entry.el.disabled || label(entry.el) !== entry.name)
      return { error: true };
    const el = entry.el;
    if (task.command === "scroll" && Number.isFinite(task.deltaX) && Number.isFinite(task.deltaY)) {
      el.scrollBy(task.deltaX, task.deltaY);
      return { ok: true };
    }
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
      setText(el, (task.command === "type" ? el.value : "") + task.value);
      return { ok: true };
    }
    return { error: true };
  }
}
