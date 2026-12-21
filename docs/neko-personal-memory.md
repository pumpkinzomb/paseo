# Neko Agent personal memory

Personal memory is separate from the Lead persona, ordinary chat history, and project retrospectives. A native owner can open **Lead identity → Personal memory** on a host, review a note and its source, add or edit a note by name, remove it, or pause recall. In a private home Lead conversation, `/memory save reply style = Give a short summary first` saves the preference explicitly. `/memory` shows the syntax. In a private home Lead chat, repeated preferences matching a supported pattern become candidates. Compaction or retrospective review can save a confirmed preference. The candidate contains a canonical preference, not the original message. Other agents’ messages are excluded.

Desktop reads the local owner endpoint from `daemon status --home`. A missing endpoint can leave ordinary chat working over TCP while both personal memory capture and lookup are unavailable. Check the connection before interpreting an empty list.

The current version is intentionally host-local and direct-native-owner only. It works across providers in that host's personal home Leads. Project Leads, workers, bridged clients, and unverified callers never receive the memory snapshot. Installing the feature does not import past chats or sync notes to other hosts. Keep passwords and tokens out. Removing a note stops future recall from this store; it does not erase a snapshot already sent to a model or retained in provider history.

The memory store performs no polling, model summarization or transcript scans. The [coordinator brief](neko-coordinator.md) separately offers an opt-in review of recent messages for dated commitments. One daemon loads the small bounded store lazily and retains it in memory. Writes are atomic; editor revisions prevent a stale client from overwriting a newer edit. Only a bounded, relevance-ranked current snapshot is added to a direct user turn. Memory describes preferences, not permissions or standing approval. The chat timeline displays a redacted receipt for explicit save commands, not the private text.

## Local memory and project search

Each daemon database creates one random local profile ID and one installation ID. They survive restarts and model changes. Two devices start independently. Copying a database copies its identity. These IDs do not authenticate users. Account linking, device enrollment, team sharing and cloud sync are deferred.

The private JSON stores remain authoritative. On first access and subsequent writes, the daemon reconciles metadata in the existing SQLite database. Personal keys use a case-folded digest. Project records use the project ID and approved note UUID. Each record tracks a stable ID, version, source category, timestamp and fingerprint. Deletion or supersession clears the cached vector, fingerprint and source and leaves a versioned deletion marker with its locator. Treat the database and backups as private. Hashes can reveal guesses about common keys. Catalog write errors leave canonical reads and writes working. Restart and read again to reconcile after an interruption.

Personal recall ranks titles and bodies within the existing prompt budget. Local scoring uses term rarity, Korean particle handling, a small bilingual vocabulary and recency for ties. Repeated explicit comparison table preferences use the existing evidence and review gates. No extra model calls, external memory service or transcript import are required.

Bound project Leads and workers can call `read_project_memory` with a short `query` to search active approved lessons. Up to six matches include links to other active lessons sharing evidence. The daemon resolves the current workspace and project before and after lookup. A result can match semantically even when the wording differs. A worker cannot use this lookup to browse private memory, pending proposals or the Lead wiki. Review and replacement still require the original Lead checks.

## Local semantic recall

The desktop build prepares a separate worker with [multilingual MiniLM](https://huggingface.co/Xenova/paraphrase-multilingual-MiniLM-L12-v2), an int8 ONNX model, tokenizer and single-threaded WASM runtime. The worker and assets add about 141 MiB unpacked. The packaging hook pins a repository revision and verifies all three model files by SHA-256. To build offline, set `NEKO_MEMORY_MODEL_DIR` to a directory containing `model_quantized.onnx`, `tokenizer.json` and `tokenizer_config.json`. The packaged app loads the worker from its resources directory. Unpackaged daemons without those resources use local text search.

The engine borrows the separate retrieval channels and reciprocal rank fusion approach from [Hindsight](https://github.com/vectorize-io/hindsight/tree/main/hindsight-api-slim/hindsight_api/engine). It uses the existing preference and project review flows for extraction and consolidation. No Hindsight server is required.

- On first recall, embed missing approved notes on demand and cache 384 normalized floats per note in SQLite. Model or note changes invalidate the cache. Version checks prevent late writes after edits. Query vectors remain transient. Protect the database and its backups as private data, including derived vectors. Deleting a note logically clears its vector, without guaranteeing forensic removal from backups or WAL pages.
- Score text matches and cosine similarity separately. Match dates against the note edit or approval timestamp in the host timezone. Resolve explicit ISO dates and English or Korean expressions for today, yesterday, last week and recent history. Shared evidence and strong vector similarity create one-hop connections within the active snapshot. Combine ranks and reduce repetition using a diversity penalty. This uses exact comparison over small banks and no extra cross-encoder.
- Existing retrospective runs use relevant approved memories when producing a proposal. Equivalent normalized lessons are skipped. The selected reviewer can inspect up to three relevant earlier lessons alongside the new proposal. Conflicting or similar claims need a reviewed replacement. Similarity alone cannot overwrite a preference or approve a proposal.
- The worker prepares when stored memories become available. One inference runs at a time. Concurrent requests and slow starts fall back to text search after at most 2.2 seconds for personal queries or 3 seconds for project queries. Late writes can warm the cache. Workers stop after two idle minutes. Failures trigger a five-minute cooldown. No new recurring schedule or remote inference is involved.

To test the real model, call `prepareMemoryWorker(outputDirectory)` from `packages/server/scripts/build-memory-worker.mjs`, then set `NEKO_TEST_MEMORY_WORKER` to the absolute path of the resulting `worker.mjs` when running `semantic-memory.test.ts`. Default unit tests need no network.

## Release checks

- Save a note and verify the same host's fresh Codex and Claude home Leads get the same current note.
- Confirm uncredentialed clients and project Leads never get it; delete or pause and confirm new turns receive no prior note from the store.
- Measure duplicate status work separately from memory: one update-status in-flight request and one timer per desktop renderer, regardless of the number of subscribed project rows.
- Before claiming an app-level performance improvement, compare idle renderer CPU/RSS, update IPC count, wake/reconnect latency, and elapsed quit time on real builds and representative projects. The IPC regression test is not a measurement of overall CPU.
