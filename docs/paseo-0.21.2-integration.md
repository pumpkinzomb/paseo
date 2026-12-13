# Paseo 0.21.2 changes adapted to Neko

Source: [upstream v0.21.2](https://github.com/getpaseo/paseo/releases/tag/v0.21.2),
commit `9cba276aeb07d8cdaa7e397fe7887554b641ed69`. This is a selective
integration on Neko's .31 plus the project-knowledge pilot, not a clean
upstream 0.21.2 rebase. Desktop/mobile release numbers are not changed here.

Included:
- Long-chat outline with a capped 24-tick rail and a scrollable prompt list (#12895).
- Markdown link destinations on hover or keyboard focus (#13047); compact desktop Enter behavior (#12055).
- Codex sleep events in live and restored timelines (#13088), retaining Neko's image plumbing.
- Explicit queue for top-level MCP prompts (#12431), preserving Neko's exact management assignment and notification behavior.
- Durable atomic file replacement (#13042), retaining Neko's explicit private mode; stable macOS socket-tool lookup (#12993); worktree-include symlink handling (#13024).
- OpenCode settings-log minimization (#13067), stricter invalid daemon environment handling (#13069), and selected runtime dependencies from #12622 and #12976. The app is not built or deployed by this branch alone.

Adapted instead of copied wholesale:
- Archived Command Center (#13053, #13117): one tab for workspaces and agents;
  Neko's established host identity, archive history and temporary navigation
  remain authoritative. Unreachable hosts are shown as incomplete, and older
  hosts can still use locally filtered, paged history. The sidebar's existing
  Lead, host and usage entries are preserved, including overflow.
- Image transfer (#13005): workspace previews and Markdown share an in-memory
  cache bounded by entries and bytes. Only an exact daemon-confirmed revision
  permits reuse. A changed file transfers again; a denial does not show stale
  bytes, and older hosts still use an ordinary full response. This does not
  add persistent caching across app restarts or duplicate image stores.

Android fixes and broader upstream build/CI changes remain outside this
selective integration. The source branch is not an app update.
