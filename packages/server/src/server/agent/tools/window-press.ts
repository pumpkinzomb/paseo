import {
  WindowPressTargetSchema,
  isAgentBrowserId,
} from "@getpaseo/protocol/browser-automation/rpc-schemas";
import type { BrowserToolsBroker } from "../../browser-tools/broker.js";

export async function handoffWindowPress(
  native: Record<string, unknown>,
  input: { action: string; ref?: string },
  broker: Pick<BrowserToolsBroker, "execute"> | null | undefined,
  scope: { agentId: string; workspaceId?: string; cwd?: string },
  active: () => Promise<boolean>,
): Promise<Record<string, unknown>> {
  const { _chromeTarget, _chromeOrigin, ...result } = native;
  if (
    !broker ||
    !scope.workspaceId ||
    typeof _chromeOrigin !== "string" ||
    !isDeferredPress(input, result)
  )
    return result;
  const target = WindowPressTargetSchema.safeParse(_chromeTarget);
  if (!target.success) return result;
  const blocked = {
    ...result,
    nextAction:
      "Keep recording in the background. Check the intended shared tab and refresh the window snapshot. Do not raise the window or retry automatically.",
  };
  let attempted = false;
  const uncertain = {
    ref: input.ref,
    route: "connected_chrome",
    refreshRequired: true,
    retryAutomatically: false,
    unconfirmed: true,
    nextAction:
      "Verify the outcome in the recording or snapshot before any further action. Never repeat this click automatically.",
  };
  try {
    if (!(await active())) return blocked;
    const list = await broker.execute({ ...scope, command: { command: "list_tabs", args: {} } });
    if (!list.ok || list.result.command !== "list_tabs") return blocked;
    const tabs = list.result.tabs.filter(
      (t) =>
        t.chromeStatus === "connected" &&
        !isAgentBrowserId(t.browserId) &&
        (!t.workspaceId || t.workspaceId === scope.workspaceId) &&
        t.url === _chromeOrigin + "/",
    );
    if (tabs.length !== 1 || !(await active())) return blocked;
    const { browserId } = tabs[0]!;
    const probe = await broker.execute({
      ...scope,
      command: { command: "snapshot", args: { browserId, windowPress: target.data } },
    });
    if (
      !probe.ok ||
      probe.result.command !== "snapshot" ||
      probe.result.browserId !== browserId ||
      !probe.result.windowPressRef ||
      !(await active())
    )
      return blocked;
    attempted = true;
    const click = await broker.execute({
      ...scope,
      command: {
        command: "click",
        args: {
          browserId,
          ref: probe.result.windowPressRef,
          button: "left",
          modifiers: [],
          doubleClick: false,
        },
      },
    });
    if (matchesClick(click, browserId, probe.result.windowPressRef))
      return { ...uncertain, dispatched: true };
  } catch {
    /* A timeout can follow navigation. Never replay. */
  }
  return attempted ? { ...uncertain, reason: "chrome_dispatch_unknown" } : blocked;
}
function matchesClick(
  click: Awaited<ReturnType<BrowserToolsBroker["execute"]>>,
  browserId: string,
  ref: string,
) {
  return (
    click.ok &&
    click.result.command === "click" &&
    click.result.browserId === browserId &&
    click.result.ref === ref
  );
}
function isDeferredPress(input: { action: string; ref?: string }, result: Record<string, unknown>) {
  return (
    input.action === "press" &&
    !!input.ref &&
    result.ref === input.ref &&
    result.reason === "background_chrome_use_connected_tab" &&
    result.dispatched === false
  );
}
