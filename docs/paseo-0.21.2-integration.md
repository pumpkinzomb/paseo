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

Deferred: the replacement Archived Command Center UI and cross-surface image
cache need adapters for Neko's linked-host/Lead sidebar, existing archived links,
and file/attachment lifecycle. The two features are promising, but applying the
upstream implementations wholesale would cross those existing customizations.
Android fixes and broader upstream build/CI changes are outside this candidate.
