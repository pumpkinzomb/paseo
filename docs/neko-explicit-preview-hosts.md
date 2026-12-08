# Neko Agent: explicit preview hosts

In desktop Explorer's new-tab box or in the internal browser address bar:

- `@macmini:3170` opens the registered host's `http://localhost:3170/`.
- `@host:121.21.33.44:3000` also works when that address belongs to a registered direct or SSH host entry. It does not pair a new host.
- `@macmini http://192.168.1.20:3000/` opens an HTTP(S) address from the registered host's network.
- An ordinary non-loopback HTTP(S) address entered in Explorer opens directly. An unqualified loopback address retains the workspace's existing routing behavior.

The new browser tab belongs to the workspace where the user opened it, while the proxy uses the selected host's stable ID. The host icon copies the stable `@host-id URL` address. Paste it in another desktop that already knows and can reach that host. An offline or missing host does not silently use the current device's network instead. No SSH allowlist changes, public forwarding, or changes to the existing tunnel destination policy are needed.

When the user asks the assistant to show another Lead’s work, the current Lead can ask the owning Lead to start or verify the service. The owning Lead reports the HTTP(S) address and port. The requesting Lead calls `browser_new_tab` with `previewAddress` in its own workspace, using the registered host ID. Neither a shared project nor a source workspace ID is required; if the address is already known, the requesting Lead can open it directly. An unsolicited report is not permission to open a tab. Browser tools still use their existing opt-in and permissions, and the selected desktop must support conversation previews. A new-tab response is not proof the page loaded: verify with a snapshot or a bounded wait.

The preview does not transfer isolated agent tabs, their cookies, or their history between workspaces. Mobile/web do not yet provide a live viewer for this route.

Release smoke check: from a MacBook workspace, enter a Mac mini preview address in Explorer while a fixture is listening only on the Mini loopback interface. Verify the page title/body and a websocket event (if applicable), the current conversation stays selected, and the tab is in its side pane. Restart the candidate and verify the saved tab keeps the same host. Disconnect the Mini and check the page does not open on the Book's loopback; reconnect and retry. Check the direct URL, the workspace's original unqualified loopback behavior, and Files/Changes shortcuts.

## Neko 0.20.2 integration

The private MacBook candidate incorporates the upstream 0.20.2 tag and the 0.20.1 MCP dependency alignment. Neko keeps its existing worker handoff, linked-Lead, and caller policy; upstream's broader cross-provider permission change is not enabled in this candidate. This does not change who may access a remote session or stop/start another agent. Preview routing has no source-project or source-session requirement.
