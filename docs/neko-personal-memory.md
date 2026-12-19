# Neko Agent personal memory

Personal memory is separate from the Lead persona, ordinary chat history, and project retrospectives. A native owner can open **Lead identity → Personal memory** on a host, review a note and its source, add or edit a note by name, remove it, or pause recall. In a private home Lead conversation, `/memory save reply style = Give a short summary first` saves the preference explicitly. `/memory` shows the syntax. Notes are not inferred from ordinary chats or other agents' messages.

The current version is intentionally host-local and direct-native-owner only. It works across providers in that host's personal home Leads. Project Leads, workers, bridged clients, and unverified callers never receive the memory snapshot. Installing the feature does not import past chats or sync notes to other hosts. Keep passwords and tokens out. Removing a note stops future recall from this store; it does not erase a snapshot already sent to a model or retained in provider history.

The memory store performs no polling, model summarization, vector indexing or transcript scans. The [coordinator brief](neko-coordinator.md) separately offers an opt-in review of recent messages for dated commitments. One daemon loads the small bounded store lazily and retains it in memory. Writes are atomic; editor revisions prevent a stale client from overwriting a newer edit. Only a bounded, relevance-ranked current snapshot is added to a direct user turn. Memory describes preferences, not permissions or standing approval. The chat timeline displays a redacted receipt for explicit save commands, not the private text.

## Release checks

- Save a note and verify the same host's fresh Codex and Claude home Leads get the same current note.
- Confirm uncredentialed clients and project Leads never get it; delete or pause and confirm new turns receive no prior note from the store.
- Measure duplicate status work separately from memory: one update-status in-flight request and one timer per desktop renderer, regardless of the number of subscribed project rows.
- Before claiming an app-level performance improvement, compare idle renderer CPU/RSS, update IPC count, wake/reconnect latency, and elapsed quit time on real builds and representative projects. The IPC regression test is not a measurement of overall CPU.
