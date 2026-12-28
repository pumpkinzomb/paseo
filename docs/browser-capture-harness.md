# Browser Capture Harness

The desktop capture harness is the real-Electron verification path for browser screenshots.
It validates the compositor behavior that unit tests cannot see:

- the resident automation `<webview>` starts in the production parking state;
- the parked guest remains paintable and has a copyable viewport frame;
- a never-presented resident webview guest defaults to 1280x800 logical pixels;
- multiple resident webviews are parked as an overlapping stack without per-capture
  stacking changes;
- a newly attached resident webview whose first useful frame is delayed can be captured
  by retrying until the frame appears;
- both viewport `capturePage` and full-page CDP screenshots return real pixels from
  the permanent production parking state;
- parked guests remain capturable with Chromium background throttling enabled;
- the real-Electron host-composer sentinel proves guest Enter cannot submit a focused
  host composer;
- the automation group loads the compiled production keyboard boundary and guest
  preload, then proves that initial page window handlers get first refusal, unhandled
  shortcuts synchronously suppress editable browser defaults before crossing the host
  boundary, shortcuts marked unavailable in editable targets retain the browser field's
  native behavior, handlers registered after preload still get first refusal, focused
  iframes share the same boundary, digit wildcard shortcuts cross, and background automation
  stays in the guest.

Run it with the repo Electron:

```bash
pnpm --filter @getpaseo/desktop run capture-harness
```

Build the desktop main process before the automation group so its production guest
preload is available:

```bash
pnpm --filter @getpaseo/desktop run build:main
PASEO_CAPTURE_HARNESS_GROUP=automation pnpm --filter @getpaseo/desktop run capture-harness
```

Run the persistent browser profile fixture with:

```bash
PASEO_CAPTURE_HARNESS_GROUP=browser-profile pnpm --filter @getpaseo/desktop run capture-harness
```

On macOS, test native titlebar dragging after scrolling with:

```bash
PASEO_CAPTURE_HARNESS_GROUP=titlebar-drag pnpm --filter @getpaseo/desktop run capture-harness
```

This group needs Xcode Command Line Tools and Accessibility permission for the
terminal running it. It sends real mouse input to its test window and checks
window movement, including button clicks and a portal over the titlebar. Leave
the mouse idle during this group. It reads the app's production CSS and writes
screenshots and window bounds to the output directory.

The browser profile group launches two Electron processes against the same test origin
and user data. It matches renderer registrations to the main-process guests, checks sharing
within a profile and isolation between named profiles, and verifies that a child popup
inherits its opener’s session. The second launch checks the saved cookies and local storage.
The toolbar profile journey runs in the [desktop browser regression](testing.md#desktop-browser-regression).

The automation group uses a real guest webview to verify the page-side ref contract:
ARIA-like snapshot text includes headings, static text, and controls; refs survive
`pushState` when the element still matches; same-URL rerenders stale old refs; and a
file-input ref can be resolved to a CDP backend node id for upload. It also verifies
page-context evaluation, including passing a resolved ref element as the function argument.
Keyboard containment runs last because the host-composer sentinel intentionally leaves
native focus in the host. It reuses an existing fixture button: adding a test-only control
changes the inline fixture geometry exercised by the earlier actionability checks.

On macOS the harness process must set `app.setActivationPolicy("accessory")` and
hide the Dock icon before creating any window. `showInactive()` only prevents window
focus; a normal Electron app launch can still activate the app and steal focus.
Harness windows are then created hidden, positioned in a screen corner, skipped from
the taskbar where Electron supports it, and revealed with `showInactive()` from
`ready-to-show`. Do not replace this with `show()`, `focus()`, or `app.focus()`:
the compositor only needs visible inactive windows, and harness runs must not steal
focus from the person using the machine.

The harness writes PNG evidence and `results.json` to:

```text
packages/desktop/capture-harness/out/
```

A passing run prints `PASS` lines for the production P1 default-throttling parking state,
including fresh, settled, 75-second soak, multi-tab, viewport, and full-page checks. The
PNG sizes may be device-pixel scaled; on a Retina display the 1280x800 logical viewport
is usually saved as 2560x1600.

The existing `pnpm --filter @getpaseo/desktop run test:e2e:browser-tabs` journey
verifies that a hidden window stops guest animation, captures fresh viewport pixels,
and resumes animation after restoring the window. Its artifacts include the screenshot
and animation measurements. Full-page content correctness remains separately tracked in
[the full-page repetition bug](https://github.com/getpaseo/paseo/issues/3196).

## Mechanism

Electron captures copy from the guest web contents' compositor surface. A resident
webview parked with `display:none`, offscreen coordinates, or `opacity:0` can lose its
copyable surface. Each production webview keeps one permanent body-level surface. Presenting
or parking changes that surface's geometry without reparenting the webview. The parking state
uses `left:0`, `top:0`, `width:1px`, `height:1px`, `overflow:hidden`, `opacity:1`, and
`pointer-events:none`. The webview stays at its resolved logical viewport, defaulting to
1280x800 before first presentation, with `display:inline-flex` at `left:0`, `top:0`.
Presentation resolves responsive guests to the pane's exact pixel dimensions after the surface
has visible bounds. Do not apply percentage guest sizing against the parked surface: Electron
exposes the 1x1 parking geometry as a real guest resize before expanding it again.

The permanent browser host and `overlay-root` are explicit sibling paint planes. The browser
plane stays below the overlay plane regardless of body insertion order; menus keep their relative
layering inside `overlay-root`. Activating a presented browser also focuses its registered guest
`WebContents` in main so macOS assigns keyboard first-responder ownership to the page.

Both planes sit above the app, so a `zIndex` inside `#root` cannot paint over a browser page.
The page also takes the pointer events over it. An app drag that crosses a browser pane holds
`suspendBrowserSurfacePointerEvents()` until the drag ends.

There is no renderer prep/restore handshake or lifetime background-throttling override.
Screenshot capture temporarily enables frame production inside the shared serialized queue,
restores the previous throttling policy on success or failure, and retains a 5-second capture budget.
The browser tool takes one viewport frame through Electron's frame subscription and releases the
subscription on completion or cancellation. Guest pages have a transparent base background, so a page
that has painted nothing yet (a dev server hiding `body` until its JS boots) produces frames where
every pixel is transparent. Both screenshot paths skip those frames and return `screenshot_no_frame`
when the capture budget expires without a painted one. A resized resident guest can produce fresh pixels
while `capturePage()` leaves its surface-copy request pending; waiting for animation frames or
retrying the copy does not repair that state. Full-page screenshots retain the CDP path with layout
metrics and screenshot clip.

## Connecting a browser tab on macOS

The built-in browser uses a persistent profile. Saved sites in the toolbar menu
open in that profile. A bookmark stores only its HTTPS origin. A bookmark does
not indicate successful authentication. Hidden agents and proxied sessions
do not offer this menu.

For an existing login, choose **Connect browser tab** and an installed Chromium
browser. The helper can mirror one tab with the browser's screen picker.
View-only sharing continues as the user navigates. Stop it before entering
credentials. Sign in directly in the browser before sharing.

For control, load the bundled extension from **Open extension folder** via
the browser's extensions page (developer mode, Load unpacked). Reload an older
installation after upgrading to 1.1.1. Open the site link or choose **Connect signed-in tab**, click
the extension on the target tab, and compare the code with the Neko panel.
The extension supports viewport capture, snapshots, clicks, fill and typing.
It uses activeTab and keeps credentials in the browser. A page change pauses
control until a fresh check of the main document on the same origin. A new
origin or a detected login form ends control. Refresh the snapshot after navigation.
The reconnect shortcut remembers a browser choice per profile and origin,
without restoring a grant. Bookmark a connected tab to show its browser
alongside the built-in profile in Saved sites. Select the browser-labelled entry
to start a new connection for that exact site, independently of the open page.
Clicking the extension too early on a Google challenge leaves the connection
waiting for the intended site. Stop in Chrome or Neko to discard the mirror.

The loopback listener checks the host, origin and per-share secret. It keeps
only the latest frame in memory. Explicit screenshots follow the usual result
retention rules. This bridge does not import cookies or support full-page capture.

For release verification, share a non-sensitive fixture tab, compare the pane
and browser_screenshot after changing its contents, then stop and verify the
original pane is restored. Automated tests cover local transport, scope, stale
target isolation and teardown. Chrome's native picker requires manual selection.

## WebAuthn release checks

The Electron harness exercises WebAuthn creation and assertion on localhost using
a temporary virtual authenticator. It never accesses the macOS keychain or
Google. Use the signed build and a test account for the separate hardware check.

For device-bound credentials on macOS, supply the absolute path of the Neko
Developer ID provisioning profile as `NEKO_WEB_AUTHN_PROFILE` to the managed
signing attempt. The profile must authorize the signing team's
`sh.paseo.local.webauthn` keychain group. The packaging step checks the app ID,
team, expiry and group, then verifies the embedded profile and signed group.
No profile means device-bound Touch ID is disabled. A supplied but incompatible
profile fails packaging. The native account picker cancels on navigation or
loss of its original frame.

Device-bound credentials are scoped to the Neko browser partition. For an
existing Google passkey in another browser, choose that installed browser at
the challenge, sign in personally, and connect only the destination tab.
No session cookies or sign-in URLs are transferred.

## Chromium update checks

The embedded engine follows the pinned Electron release. Run
`node packages/desktop/scripts/browser-runtime.cjs` from the repository root to
compare both pins with the stable Electron release feed and check the three
supported major lines. Review patches and major upgrades in a branch with the
hidden viewport and WebAuthn harness above before packaging. Never replace
Chromium independently inside a signed app.

The Browser compatibility workflow runs weekly, on manual dispatch and for
relevant pull requests. It tests the unpacked extension in fresh headless
Chrome for Testing Stable and Beta profiles. To repeat locally after build:main,
set NEKO_TEST_CHROME to the test executable and run
`node packages/desktop/e2e/chrome-bridge.e2e.cjs`. Only loopback requests are
allowed by the page fixture. A picker must connect, reject a competing share,
release its extension even before the first frame, and permit a second connection.
Google account authentication, the toolbar gesture and native passkeys require
separate interactive verification. Packaging compares the extension manifest
and worker with their build sources before signing.
