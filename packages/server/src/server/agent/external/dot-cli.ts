import { homedir } from "node:os";
import { setTimeout as wait } from "node:timers/promises";
import { randomBytes } from "node:crypto";

type Active = () => Promise<boolean>;
interface Console {
  lines(): string[];
  write(data: string): void;
  close(): void;
}

export async function createDotScreen(reply: (data: string) => void) {
  const [{ createHeadlessTerminalEmulator }, { resolveTerminalPalette }] = await Promise.all([
    import("../../../terminal/headless-terminal.js"),
    import("../../../terminal/terminal-palette.js"),
  ]);
  const terminal = await createHeadlessTerminalEmulator({
    cols: 120,
    rows: 38,
    scrollbackLines: 0,
    palette: resolveTerminalPalette(undefined),
    callbacks: {
      onTitleChange: () => {},
      onCommandFinished: () => {},
      onWritePty(data) {
        if (data.startsWith("\x1b[") && /^\d+;\d+R$/.test(data.slice(2))) reply(data);
      },
    },
  });
  return {
    cols: terminal.cols,
    rows: terminal.rows,
    write: (data: string) => terminal.write(data),
    lines: () =>
      terminal.captureLines({ start: -terminal.rows }).lines.map((line) => line.trimEnd()),
    dispose: () => terminal.dispose(),
  };
}

async function openTerminal(): Promise<Console> {
  if (process.platform !== "darwin") throw Error("The bundled Dot CLI requires macOS");
  const pty = await import("node-pty");
  let ended = false;
  const terminal = await createDotScreen((data) => {
    if (!ended) child.write(data);
  });
  const { cols, rows } = terminal;
  const child = (() => {
    try {
      return pty.spawn(
        "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
        ["--no-daemon", "--enable", "tui_dots", "--no-alt-screen"],
        {
          cwd: homedir(),
          name: "xterm-256color",
          cols,
          rows,
          env: { ...process.env, TERM: "xterm-256color", NO_COLOR: "1" },
        },
      );
    } catch (error) {
      terminal.dispose();
      throw error;
    }
  })();
  child.onExit(() => {
    ended = true;
  });
  child.onData((data) => {
    if (!ended) terminal.write(data);
  });
  return {
    lines() {
      if (ended) throw Error("Dot CLI closed");
      return terminal.lines();
    },
    write(data) {
      if (ended) throw Error("Dot CLI closed");
      child.write(data);
    },
    close() {
      if (!ended) child.kill();
      ended = true;
      terminal.dispose();
    },
  };
}

export function dotScreen(lines: string[]) {
  const footer = lines.at(-1)?.trim() ?? "";
  const title = lines.at(-2)?.trim();
  if (!title || !/(?:^|· )(?:Dot · idle|[+] react to latest) · .*to close$/.test(footer)) return;
  const editor = lines.at(-4)?.trim();
  const history = lines.slice(0, -4);
  const messages = history.filter((line) => /^\s*\d{1,2}:\d{2}\s+(?:dot|you)\s+│/.test(line));
  if (!messages.length) return;
  return { title, editor, history, messages };
}

async function until<T>(read: () => T | undefined, timeout = 10000, stage?: string) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = read();
    if (value !== undefined) return value;
    await wait(125);
  }
  if (stage) throw Error(`Dot CLI timed out waiting for ${stage}. No message was sent.`);
  throw Error("Dot CLI did not confirm the expected screen. Do not retry a send.");
}

async function enterDot(io: Console, active: Active) {
  await until(
    () => {
      const screen = io.lines().join("\n");
      if (/trust.*(?:folder|directory|files)|sign in to chatgpt/i.test(screen))
        throw Error("Dot CLI requires local setup");
      return /for shortcuts|context left/i.test(screen) ? true : undefined;
    },
    20000,
    "Codex startup",
  );
  if (!(await active())) throw Error("Session changed");
  await wait(2800);
  io.write("/dot");
  await until(
    () =>
      io.lines().some((l) => /^\s*› \/dot\s+open your Dot conversation\s*$/i.test(l))
        ? true
        : undefined,
    10000,
    "the /dot menu",
  );
  if (!(await active())) throw Error("Session changed");
  await wait(700);
  if (!io.lines().some((l) => /^\s*› \/dot\s+open your Dot conversation\s*$/i.test(l)))
    throw Error("Dot menu changed");
  io.write("\r");
  return until(() => dotScreen(io.lines()), 30000, "the personal conversation");
}

export function validateDotText(text: string) {
  if (
    !text.trim() ||
    text.length > 100 ||
    /^[!/]/.test(text.trim()) ||
    /[\p{Cc}\p{Zl}\p{Zp}]/u.test(text)
  )
    throw Error("Dot CLI requires one plain message of at most 100 characters");
}

export async function submitDot(io: Console, title: string, text: string, active: Active) {
  validateDotText(text);
  if (!(await active())) throw Error("Session changed");
  const start = dotScreen(io.lines());
  if (start?.title !== title || start.editor !== "› Ask Codex to do anything")
    throw Error("Dot conversation or draft changed");
  const posted = (line: string) => line.replace(/^\s*\d{1,2}:\d{2}\s+you\s+│ /, "") === text;
  if (start.messages.some(posted))
    throw Error("Matching message in recent Dot history. Verify before sending.");
  io.write("\x1b[200~" + text + "\x1b[201~");
  // The CLI temporarily hides its Dot status while rendering pasted input.
  // Wait for the complete identity and draft before considering Enter.
  await until(
    () => (dotScreen(io.lines())?.editor === "› " + text ? true : undefined),
    10000,
    "Dot status and the exact draft",
  );
  if (!(await active())) throw Error("Session changed");
  const ready = dotScreen(io.lines());
  if (
    ready?.title !== title ||
    ready.editor !== "› " + text ||
    ready.messages.at(-1) !== start.messages.at(-1)
  )
    throw Error("Dot changed before send");
  io.write("\r");
  try {
    await until(() => {
      const after = dotScreen(io.lines());
      return after?.title === title && after.messages.some(posted) ? true : undefined;
    });
    return { state: "accepted" };
  } catch {
    return { state: "unknown" };
  }
}

// A title is not an identity. Keep the exact terminal opened by read for a
// short follow-up; never use a fresh process to satisfy an old send request.
interface Link {
  io: Console;
  title: string;
  id: string;
  timer: NodeJS.Timeout;
}
const links = new Map<string, Link>();
const busy = new Set<string>();
export async function withDotCli<T>(
  key: string,
  expected: string | undefined,
  active: Active,
  operation: (link: {
    id: string;
    title: string;
    history: string[];
    send: (text: string) => Promise<{ state: string }>;
  }) => Promise<T>,
  open = openTerminal,
) {
  if (busy.has(key)) throw Error("Dot CLI busy");
  let link = links.get(key);
  if (expected && link?.id !== expected) throw Error("Dot CLI session expired. Read Dot again.");
  busy.add(key);
  function close() {
    if (!link) return;
    links.delete(key);
    clearTimeout(link.timer);
    link.io.close();
  }
  try {
    if (!link) {
      const io = await open();
      try {
        const { title } = await enterDot(io, active);
        link = {
          io,
          title,
          id: randomBytes(32).toString("hex"),
          timer: setTimeout(close, 120000).unref(),
        };
        links.set(key, link);
      } catch (error) {
        io.close();
        throw error;
      }
    }
    link.timer.refresh();
    if (!(await active())) throw Error("Session changed");
    const { io, title, id } = link;
    const screen = await until(() => dotScreen(io.lines()), 4000);
    if (screen.title !== title) throw Error("Dot CLI conversation changed or unavailable");
    const result = await operation({
      id,
      title,
      history: screen.history,
      send: (text) => submitDot(io, title, text, active),
    });
    if (!(await active())) throw Error("Session changed");
    return result;
  } catch (error) {
    close();
    throw error;
  } finally {
    busy.delete(key);
  }
}
