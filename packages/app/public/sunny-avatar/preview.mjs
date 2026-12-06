import { createGestureRecognizer, portraitPoint, keyboardGesture } from "./gestures.mjs";
import { EXPRESSIONS } from "./model.mjs";
import { mountAvatar } from "./renderer.mjs";
const debug = new URLSearchParams(location.search).get("debug") === "1";
if (debug) {
  document.body.classList.add("debug");
  document
    .querySelector("main")
    .append(document.querySelector("#debug-ui").content.cloneNode(true));
}
const canvas = document.querySelector("canvas");
const status = document.querySelector("#status");
const descriptions = {
  idle: "Idle · breathing, head sway and occasional blink.",
  listening: "Listening preview · attentive idle pose; no microphone is open.",
  thinking: "Thinking preview · quiet idle motion; no agent is connected.",
  speaking: "Speaking preview · estimated closed-lip motion, not audio lip sync.",
};
try {
  let recognizer;
  const avatar = await mountAvatar(canvas, {
    onVisibilityChange: (visible) => recognizer?.setEnabled(visible),
    demoExpressions: new URLSearchParams(location.search).get("demo") === "expressions",
    onStatus: (message) => {
      status.textContent = message;
      status.hidden = !debug && message.startsWith("Ready");
    },
  });
  // The same recognizer/renderer as the app; this preview never sends provider input.
  recognizer = createGestureRecognizer(
    (gesture, fromContact) => avatar.reactToGesture(gesture, fromContact),
    (region) => avatar.setContact(region),
    () => {},
    (sample) => avatar.updateContact(sample),
  );
  recognizer.setEnabled(!document.hidden);
  const point = (event) =>
    portraitPoint(event.clientX, event.clientY, canvas.getBoundingClientRect());
  canvas.tabIndex = 0;
  canvas.setAttribute("role", "button");
  canvas.setAttribute(
    "aria-label",
    "Touch Sunny's head, cheeks or shoulders; H P C A D J K keyboard alternatives",
  );
  canvas.addEventListener("pointerdown", (event) => {
    if (!event.isPrimary || event.button !== 0) {
      recognizer.cancel();
      return;
    }
    const rect = canvas.getBoundingClientRect();
    if (
      recognizer.begin(
        event.pointerId,
        point(event),
        performance.now(),
        Math.min(rect.width, rect.height),
      )
    )
      canvas.setPointerCapture(event.pointerId);
  });
  canvas.addEventListener("pointermove", (event) =>
    recognizer.move(event.pointerId, point(event), performance.now()),
  );
  canvas.addEventListener("pointerup", (event) =>
    recognizer.end(event.pointerId, point(event), performance.now()),
  );
  for (const name of ["pointercancel", "lostpointercapture", "blur"])
    canvas.addEventListener(name, () => recognizer.cancel());
  canvas.addEventListener("keydown", (event) => {
    if (event.repeat || event.altKey || event.ctrlKey || event.metaKey) return;
    const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
    if (keyboardGesture(key)) {
      event.preventDefault();
      recognizer.key(key);
    }
  });
  const controller = Object.freeze({
    setExpression: (name, options) => avatar.setExpression(name, options),
    setSpeaking: (value) => avatar.setSpeaking(value),
    stopDemo: () => avatar.stopDemo(),
    setActive: (active) => {
      recognizer.setEnabled(active);
      avatar.setActive(active);
    },
  });
  window.sunnyAvatar = controller;
  let updateGrid;
  if (debug) {
    const expressionButtons = document.querySelector("#expressions");
    expressionButtons.replaceChildren(
      ...Object.keys(EXPRESSIONS).map((name) => {
        const button = document.createElement("button");
        button.dataset.expression = name;
        button.textContent = name;
        return button;
      }),
    );
    for (const button of document.querySelectorAll("button[data-expression]"))
      button.addEventListener("click", () => {
        avatar.setExpression(button.dataset.expression, { strength: 1, duration: 5 });
        document.querySelector("#expression-status").textContent =
          `${button.textContent} / simulated expression`;
      });
    for (const button of document.querySelectorAll("[data-state]"))
      button.addEventListener("click", () => {
        avatar.setState(button.dataset.state);
        for (const peer of document.querySelectorAll("[data-state]"))
          peer.setAttribute("aria-pressed", String(peer === button));
        document.querySelector("#mode").textContent = `${button.dataset.state} / simulation`;
        document.querySelector("#description").textContent = descriptions[button.dataset.state];
      });
    document
      .querySelector("#density")
      .addEventListener("change", (event) => avatar.setDensity(event.target.value));
    const toggle = document.querySelector("#toggle"),
      portrait = document.querySelector("#portrait");
    toggle.addEventListener("click", () => {
      portrait.hidden = !portrait.hidden;
      avatar.setActive(!portrait.hidden);
      toggle.textContent = portrait.hidden ? "Expand portrait" : "Collapse portrait";
      toggle.setAttribute("aria-expanded", String(!portrait.hidden));
    });
    updateGrid = new MutationObserver(() => {
      document.querySelector("#grid").textContent = canvas.dataset.grid;
    });
    updateGrid.observe(canvas, { attributes: true, attributeFilter: ["data-grid"] });
  }
  addEventListener(
    "pagehide",
    () => {
      recognizer.setEnabled(false);
      avatar.dispose();
      if (window.sunnyAvatar === controller) delete window.sunnyAvatar;
      updateGrid?.disconnect();
    },
    { once: true },
  );
} catch (error) {
  status.textContent = error.message;
  status.hidden = false;
  canvas.hidden = true;
}
