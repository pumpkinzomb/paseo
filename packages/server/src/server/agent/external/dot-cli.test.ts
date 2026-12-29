import { expect, test, vi } from "vitest";
import { createDotScreen, dotScreen, submitDot, withDotCli, validateDotText } from "./dot-cli.js";
const active = async () => true;
function fixture() {
  const lines = [
    "  21:11 dot │ hi",
    "› Ask Codex to do anything",
    "",
    "  sunny",
    " Dot · idle · ⌃/ to switch · ⌃c to close",
  ];
  const writes: string[] = [];
  const io = {
    lines: () => lines,
    close: vi.fn(),
    write(data: string) {
      writes.push(data);
      if (data.startsWith("\x1b[200~")) lines[1] = "› " + data.slice(6, -6);
      if (data === "\r") {
        lines[0] = "  22:45 you │ " + lines[1].slice(2);
        lines[1] = "› Ask Codex to do anything";
      }
    },
  };
  return { io, lines, writes };
}
test("does not confuse an ordinary Codex composer with a Dot", () => {
  const { lines } = fixture();
  expect(dotScreen(lines)?.title).toBe("sunny");
  lines[4] = "? for shortcuts";
  expect(dotScreen(lines)).toBeUndefined();
});
test("only plain text is accepted", () => {
  for (const text of ["/exit", " !run", "hello\nworld", "\r", "\x1b[201~", "한".repeat(101)])
    expect(() => validateDotText(text)).toThrow();
});
test("checks the exact draft and submits once", async () => {
  const { io, writes } = fixture();
  expect(await submitDot(io, "sunny", "한글 test", active)).toEqual({ state: "accepted" });
  await expect(submitDot(io, "sunny", "한글 test", active)).rejects.toThrow(/recent/);
  expect(writes).toEqual(["\x1b[200~한글 test\x1b[201~", "\r"]);
});
test("no Enter after a role change or a switch", async () => {
  const { io, writes, lines } = fixture();
  await expect(submitDot(io, "other", "hello", active)).rejects.toThrow(/changed/);
  await expect(submitDot(io, "sunny", "hello", async () => writes.length === 0)).rejects.toThrow(
    /changed/,
  );
  expect(writes).not.toContain("\r");
  lines[1] = "› existing draft";
  await expect(submitDot(io, "sunny", "hello", active)).rejects.toThrow(/draft/);
});
test("unknown session ids cannot start a new terminal", async () => {
  const open = vi.fn();
  await expect(withDotCli("actor", "unknown", active, async () => true, open)).rejects.toThrow(
    /expired/,
  );
  expect(open).not.toHaveBeenCalled();
});

test("waits for Dot status to return after a paste before pressing Enter", async () => {
  vi.useFakeTimers();
  try {
    const { io, lines, writes } = fixture();
    const write = io.write;
    io.write = (data) => {
      write(data);
      if (!data.startsWith("\x1b[200~")) return;
      const footer = lines[4];
      lines[4] = "  ⌃/ to switch · ⌃c to close";
      setTimeout(() => {
        lines[4] = footer;
      }, 3500);
    };
    const result = submitDot(io, "sunny", "hello", active);
    await vi.advanceTimersByTimeAsync(3000);
    expect(writes).not.toContain("\r");
    await vi.advanceTimersByTimeAsync(1000);
    expect(await result).toEqual({ state: "accepted" });
    expect(writes.filter((w) => w === "\r")).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});

test("reads the Dot footer from the active VT viewport and answers only cursor queries", async () => {
  const replies: string[] = [];
  const screen = await createDotScreen((data) => replies.push(data));
  try {
    screen.write(
      "old\r\n".repeat(60) +
        "  21:11 dot │ 안녕\r\n› Ask Codex to do anything\r\n\r\n  sunny\r\n Dot · idle · ⌃/ to switch · ⌃c to close",
    );
    screen.write("\x1b[5n\x1b[6n");
    expect(replies).toHaveLength(1);
    expect(replies[0].startsWith("\x1b[38;")).toBe(true);
    expect(replies[0].slice(5)).toMatch(/^\d+R$/);
    expect(screen.lines()).toHaveLength(38);
    expect(dotScreen(screen.lines())).toMatchObject({
      title: "sunny",
      messages: ["  21:11 dot │ 안녕"],
    });
  } finally {
    screen.dispose();
  }
});
