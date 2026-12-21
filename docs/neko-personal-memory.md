# Neko Agent personal memory

Personal memory is separate from the Lead persona, ordinary chat history, and project retrospectives. A native owner can open **Lead identity → Personal memory** on a host, review a note and its source, add or edit a note by name, remove it, or pause recall. In a private home Lead conversation, `/memory save reply style = Give a short summary first` saves the preference explicitly. `/memory` shows the syntax. In a private home Lead chat, repeated preferences matching a supported pattern become candidates. Compaction or retrospective review can save a confirmed preference. The candidate contains a canonical preference, not the original message. Other agents’ messages are excluded.

Desktop reads the local owner endpoint from `daemon status --home`. A missing endpoint can leave ordinary chat working over TCP while both personal memory capture and lookup are unavailable. Check the connection before interpreting an empty list.

The current version is intentionally host-local and direct-native-owner only. It works across providers in that host's personal home Leads. Project Leads, workers, bridged clients, and unverified callers never receive the memory snapshot. Installing the feature does not import past chats or sync notes to other hosts. Keep passwords and tokens out. Removing a note stops future recall from this store; it does not erase a snapshot already sent to a model or retained in provider history.

The memory store performs no polling, model summarization, vector indexing or transcript scans. The [coordinator brief](neko-coordinator.md) separately offers an opt-in review of recent messages for dated commitments. One daemon loads the small bounded store lazily and retains it in memory. Writes are atomic; editor revisions prevent a stale client from overwriting a newer edit. Only a bounded, relevance-ranked current snapshot is added to a direct user turn. Memory describes preferences, not permissions or standing approval. The chat timeline displays a redacted receipt for explicit save commands, not the private text.

## Local memory and project search

Each daemon database creates one random local profile ID and one installation ID. They survive restarts and model changes. Two devices start independently. Copying a database copies its identity. These IDs do not authenticate users. Account linking, device enrollment, team sharing and cloud sync are deferred.

The private JSON stores remain authoritative. On first access and subsequent writes, the daemon reconciles a metadata catalog in the existing SQLite database. Personal keys use a case-folded digest. Project records use the project ID and approved note UUID. Each record tracks a stable ID, version, source category, timestamp and fingerprint. Deletion or supersession clears the fingerprint and source and leaves a versioned deletion marker with its locator. Treat the database and backups as private. Hashes can reveal guesses about common keys. Catalog write errors leave canonical reads and writes working. Restart and read again to reconcile after an interruption.

Personal recall ranks titles and bodies within the existing prompt budget. Local scoring uses term rarity, Korean particle handling, a small bilingual vocabulary and recency for ties. Repeated explicit comparison table preferences use the existing evidence and review gates. No extra model calls, external memory service or transcript import are required.

Bound project Leads and workers can call `read_project_memory` with a short `query` to search active approved lessons. Up to six matches include links to other active lessons sharing evidence. The daemon resolves the current workspace and project before and after lookup. Empty results mean no lexical match. A worker cannot use this lookup to browse private memory, pending proposals or the Lead wiki. Review and replacement still require the original Lead checks.

## Release checks

- Save a note and verify the same host's fresh Codex and Claude home Leads get the same current note.
- Confirm uncredentialed clients and project Leads never get it; delete or pause and confirm new turns receive no prior note from the store.
- Measure duplicate status work separately from memory: one update-status in-flight request and one timer per desktop renderer, regardless of the number of subscribed project rows.
- Before claiming an app-level performance improvement, compare idle renderer CPU/RSS, update IPC count, wake/reconnect latency, and elapsed quit time on real builds and representative projects. The IPC regression test is not a measurement of overall CPU.
