// Desktop automation must not interrupt a real user's Mac or Windows desktop.
export function assertDesktopTestWindowPolicy({
  background = false,
  platform = process.platform,
  allowVisible = process.env.PASEO_DESKTOP_ALLOW_VISIBLE_TESTS === "1",
} = {}) {
  if (background || allowVisible || !["darwin", "win32"].includes(platform)) return;
  throw new Error(
    "This Electron test uses a visible window. Ask for permission before rerunning with " +
      "PASEO_DESKTOP_ALLOW_VISIBLE_TESTS=1, or choose a background test.",
  );
}
