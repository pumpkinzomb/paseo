import { expect, it, vi } from "vitest";
import { handoffWindowPress } from "./window-press.js";
import type { BrowserToolsExecuteInput, BrowserToolsBroker } from "../../browser-tools/broker.js";
const tab = {
  browserId: "22fcd8ae-2882-4561-81ad-d35189fcf960",
  workspaceId: "w",
  chromeStatus: "connected",
  url: "https://example.org/",
};
const request = { action: "press", ref: "native" };
const native = {
  ref: "native",
  dispatched: false,
  reason: "background_chrome_use_connected_tab",
  _chromeOrigin: "https://example.org",
  _chromeTarget: {
    digest: "a".repeat(64),
    role: "button",
    name: "Next",
    x: 1,
    y: 1,
    width: 800,
    height: 600,
  },
};
function fixture(tabs = [tab], matched = true, timeout = false) {
  const execute = vi.fn(async ({ command }: BrowserToolsExecuteInput) => {
    if (command.command === "click" && timeout) throw Error("timeout");
    return {
      ok: true,
      result: {
        command: command.command,
        tabs,
        browserId: tab.browserId,
        windowPressRef: matched ? "@e42" : undefined,
        ref: "@e42",
      },
    };
  });
  const run = (active = async () => true, data = native) =>
    handoffWindowPress(
      data,
      request,
      { execute } as unknown as Pick<BrowserToolsBroker, "execute">,
      { agentId: "lead", workspaceId: "w" },
      active,
    );
  return { execute, run };
}
it("only switches a deferred click to a single matching connected tab", async () => {
  const { run, execute } = fixture();
  expect(await run()).toMatchObject({
    route: "connected_chrome",
    dispatched: true,
    unconfirmed: true,
    retryAutomatically: false,
  });
  expect(execute.mock.calls.map(([r]) => r.command.command)).toEqual([
    "list_tabs",
    "snapshot",
    "click",
  ]);
  expect(execute.mock.calls[2]?.[0].command.args).toMatchObject({
    browserId: tab.browserId,
    ref: "@e42",
  });
});
it("never falls back to another window or exposes internal target data", async () => {
  for (const tabs of [
    [],
    [tab, tab],
    [{ ...tab, workspaceId: "else" }],
    [{ ...tab, chromeStatus: "view_only" }],
    [{ ...tab, url: "https://other.org/" }],
  ]) {
    const { run, execute } = fixture(tabs);
    expect(await run()).toEqual({
      ref: "native",
      dispatched: false,
      reason: native.reason,
      nextAction: expect.any(String),
    });
    expect(execute).toHaveBeenCalledTimes(1);
  }
  const old = fixture([tab], false);
  expect(await old.run()).toMatchObject({ dispatched: false });
  expect(old.execute).toHaveBeenCalledTimes(2);
  const revoked = fixture();
  let checks = 0;
  await revoked.run(async () => ++checks < 3);
  expect(revoked.execute).toHaveBeenCalledTimes(2);
  const sent = fixture();
  await sent.run(undefined, { ...native, dispatched: true });
  expect(sent.execute).not.toHaveBeenCalled();
});
it("reports uncertainty without replaying a timed out click", async () => {
  const { run, execute } = fixture([tab], true, true);
  expect(await run()).toMatchObject({
    unconfirmed: true,
    reason: "chrome_dispatch_unknown",
    retryAutomatically: false,
  });
  expect(execute).toHaveBeenCalledTimes(3);
});
