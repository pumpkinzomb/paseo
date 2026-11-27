export interface DesktopStartupDependencies {
  hasPendingGuiLaunchRequest: boolean;
  runCliPassthroughIfRequested: () => Promise<boolean>;
  inheritLoginShellEnv: () => void;
  bootstrapGui: () => Promise<void>;
}

export async function runDesktopStartup(deps: DesktopStartupDependencies): Promise<void> {
  if (!deps.hasPendingGuiLaunchRequest && (await deps.runCliPassthroughIfRequested())) {
    return;
  }

  deps.inheritLoginShellEnv();
  await deps.bootstrapGui();
}

export type StartupIssue = "installed-update" | "registered-server";

/** Keep failed authority checks out of the normal renderer and IPC setup. */
export async function checkDesktopStartup<T>(
  resumeUpdate: () => Promise<T>,
  connectServer: () => Promise<void>,
): Promise<{ ok: true; update: T } | { ok: false; issue: StartupIssue; cause: unknown }> {
  let update: T;
  try {
    update = await resumeUpdate();
  } catch (cause) {
    return { ok: false, issue: "installed-update", cause };
  }
  try {
    await connectServer();
  } catch (cause) {
    return { ok: false, issue: "registered-server", cause };
  }
  return { ok: true, update };
}
