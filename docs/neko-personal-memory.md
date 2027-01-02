# Neko Agent personal memory

The coordinator uses the host's shared owner memory. Each other lead uses a separate notebook keyed by the original conversation segment across provider handoffs. Lead identity opens the host notebook. The composer brain opens the current notebook and its recent timeline. Only coordinator settings offer proactive follow-up. Direct native owner access is required. Workers, forwarded messages and tool output cannot teach this store.

Repeated recognizable preferences from two distinct messages can be consolidated immediately. Candidates expire after 14 days. Supported repeated first-person statements include names, occupations, cities and hobbies. Authentication statements can only teach a recognized storage class and a requirement to ask before use. This is a heuristic filter, never a credential vault. Explicit `/memory save style = Give a short summary first` saves immediately. Turning off a notebook pauses its capture and recall. Existing host notes stay in the coordinator notebook. After an accepted owner message, the active notebook can recover missing preferences from matching historical evidence.

The history panel projects recent eligible plain user requests in up to six 30-minute groups from the existing timeline, reading at most 120 matching events per segment across the latest eight segments. This is an on-demand view, with no additional model calls or raw history copy. The latest five confirmed successful compactions show available summary excerpts or clearly labeled preceding requests. A Neko handoff checkpoint is separate. History is not a reconstruction of the model's hidden state.

Desktop reads the local owner endpoint from `daemon status --home`. A missing endpoint can leave ordinary chat working over TCP while both personal memory capture and lookup are unavailable. Check the connection before interpreting an empty list.

## Evidence-based consolidation inside a lead turn

On restart, the notebook uses the timeline's indexed message ID and agent scope. New references carry a SHA-256 digest of the admitted owner text bound to both IDs, without duplicating the message body. This lets a personalized turn survive a restart without changing rewind eligibility. Legacy references still require confirmed plain input. Ambiguous, retired, forwarded, edited and missing evidence is excluded. An intervening follow-up does not cancel a live offer for the same authorized lead and revision. Offers remain single-use and expire after five minutes.

Each notebook stages up to 16 distinct, eligible owner statements locally, retaining only references for recovery from the original timeline. Evidence expires after 14 days. The local embedding worker retrieves related statements and earlier observations. The pair model reranks a short list. Shared terms provide a fallback when the worker is absent. Ranking begins during an existing turn. Synthesis runs after admission without delaying the reply.

The daemon checks for a supported statement after capturing owner evidence. It extracts a durable statement shared across sources and skips ambiguous or conflicting evidence. Ordinary chat receives relevant context without a synthesis ticket, research assignment or MCP round trip. No additional provider turn is started. Each notebook offers at most one batch per five minutes. Weekly coaching has a separate private review envelope.

The server checks the bound caller, live owner connection, revision, source indices, credential indicators, quantity changes and relevance. A correction requires an explicit change in the latest source. Only previously inferred notes with ledger evidence may be revised. Manual notes stay protected. The ledger keeps references and earlier versions for review and restore. Relevance and phrase checks are heuristics and do not prove entailment. New features are covered in the owner memory daemon and memory intelligence suites.

## Local memory and project search

Each daemon database creates one random local profile ID and one installation ID. They survive restarts and model changes. Two devices start independently. Copying a database copies its identity. These IDs do not authenticate users. Account linking, device enrollment, team sharing and cloud sync are deferred.

The private JSON stores remain authoritative. On first access and subsequent writes, the daemon reconciles metadata in the existing SQLite database. Personal keys use a case-folded digest. Project records use the project ID and approved note UUID. Each record tracks a stable ID, version, source category, timestamp and fingerprint. Deletion or supersession clears the cached vector, fingerprint and source and leaves a versioned deletion marker with its locator. Treat the database and backups as private. Hashes can reveal guesses about common keys. Catalog write errors leave canonical reads and writes working. Restart and read again to reconcile after an interruption.

Personal recall ranks titles and bodies within the existing prompt budget. Local scoring uses term rarity, Korean particle handling, a small bilingual vocabulary and recency for ties. Repeated explicit comparison table preferences use the existing evidence and review gates. No extra model calls, external memory service or transcript import are required.

Bound project Leads and workers can call `read_project_memory` with a short `query` to search active approved lessons. Up to six matches include links to other active lessons sharing evidence. The daemon resolves the current workspace and project before and after lookup. A result can match semantically even when the wording differs. A worker cannot use this lookup to browse private memory, pending proposals or the Lead wiki. Review and replacement still require the original Lead checks.

## Local semantic recall

The desktop build prepares a separate worker with [multilingual MiniLM](https://huggingface.co/Xenova/paraphrase-multilingual-MiniLM-L12-v2), an int8 ONNX model, tokenizer and single-threaded WASM runtime. The [mMARCO multilingual cross-encoder](https://huggingface.co/cross-encoder/mmarco-mMiniLMv2-L12-H384-v1) loads lazily in the same worker. Both models and runtime assets add approximately 254 MiB unpacked. The packaging hook verifies four model files against pinned revisions and SHA-256 checksums. To build offline, set `NEKO_MEMORY_MODEL_DIR` to a directory containing `model_quantized.onnx`, `tokenizer.json` and `tokenizer_config.json`. Include a `cross` subdirectory with `model_qint8_arm64.onnx`. Both models share the same tokenizer. The ONNX graph runs through the same portable WASM backend. The packaged app loads the worker from its resources directory. Unpackaged daemons without those resources use local text search.

The engine borrows the separate retrieval channels and reciprocal rank fusion approach from [Hindsight](https://github.com/vectorize-io/hindsight/tree/main/hindsight-api-slim/hindsight_api/engine). It uses the existing preference and project review flows for extraction and consolidation. No Hindsight server is required.

- On first recall, embed missing approved notes on demand and cache 384 normalized floats per note in SQLite. Model or note changes invalidate the cache. Version checks prevent late writes after edits. Query vectors remain transient. Protect the database and its backups as private data, including derived vectors. Deleting a note logically clears its vector, without guaranteeing forensic removal from backups or WAL pages.
- Score text matches and cosine similarity separately. Match dates against the note edit or approval timestamp in the host timezone. Resolve explicit ISO dates and English or Korean expressions for today, yesterday, last week and recent history. Shared evidence and strong vector similarity create one-hop connections within the active snapshot. Combine ranks and reduce repetition using a diversity penalty. At four or more relevant hits, score up to eight query and passage pairs with the cross-encoder. Adjust relevance with bounded logit weights before the diversity pass. The second pass may consume up to one second of the remaining recall budget. Keep the original ranking if it fails or times out.
- Existing retrospective runs use relevant approved memories when producing a proposal. Equivalent normalized lessons are skipped. The selected reviewer can inspect up to three relevant earlier lessons alongside the new proposal. Conflicting or similar claims need a reviewed replacement. Similarity alone cannot overwrite a preference or approve a proposal.
- Reading the catalog does not start the worker. The first inference request starts it on demand. One inference runs at a time. Personal recall gives the first embedding request up to 1.5 seconds while starting the worker. Warm requests and reranking retain the 350 ms total budget for personal queries or 3 seconds for project queries. Late writes can warm the cache. Workers stop after two idle minutes. Failures trigger a five-minute cooldown. Embedding and reranking run offline. No additional schedule is registered.

To test the real model, call `prepareMemoryWorker(outputDirectory)` from `packages/server/scripts/build-memory-worker.mjs`, then set `NEKO_TEST_MEMORY_WORKER` to the absolute path of the resulting `worker.mjs` when running `semantic-memory.test.ts` and `memory-intelligence.test.ts`. Default unit tests need no network.

## Automatic synthesis and correction

Personal memory reviews fresh evidence at message admission and also supports compaction and retrospective triggers. Only supported durable signals are eligible. A local rule combines evidence across build, deployment, installation and update contexts and limits claims to the observed stages. Two distinct preference messages support a first inference. Repeated keywords alone cannot become automatic notes. On first access the notebook removes exact legacy conversation topic templates and retires superseded storage pages. Candidate storage drops the obsolete topic window and evidence tagged with the old topic variant. Manual notes and edited observations survive. Changing a preference requires three consistent new sources spanning multiple sessions or a day. Conflicting variants defer synthesis. Confidence measures support, not a probability.

The private SQLite ledger records up to twelve evidence references and five versions of each inferred preference. It contains the generated preference text, timestamps and source IDs. No original dialogue is stored there. In a native personal Lead, `/memory restore Reply length` restores the previous automatic value as a manually maintained preference. Manual edits and deletions retire inference history. Editing or deleting an entry remains available under Lead identity.

Project search computes recurring phrases from active approved notes with independent evidence. The selected Lead in an opted-in Codex retrospective can additionally receive an inferred conclusion across at least two approved notes, generated within the existing restricted turn. The daemon checks citations and stores the latest conclusion separately from approved instructions. Read it through the selected Lead's short project index. It cannot approve a proposal, grant permission or enter the worker wiki. Superseding source records invalidates the conclusion. No background provider calls are added. The extra prompt and output can increase token use on that existing turn.

## Release checks

- Verify a coordinator note follows a Codex-to-Claude handoff. Confirm a separate lead never receives the note and retains its own notebook after restart.
- Confirm uncredentialed clients and project Leads never get it; delete or pause and confirm new turns receive no prior note from the store.
- Measure duplicate status work separately from memory: one update-status in-flight request and one timer per desktop renderer, regardless of the number of subscribed project rows.
- Before claiming an app-level performance improvement, compare idle renderer CPU/RSS, update IPC count, wake/reconnect latency, and elapsed quit time on real builds and representative projects. The IPC regression test is not a measurement of overall CPU.

## Inspecting and recovering memories

Open the conversation memory panel to see the most recent confirmation, distinct message count and up to four related notes. Links use shared evidence or overlapping terms within one notebook. Three or more confirmations spanning two agent IDs or at least one day qualify as strong. After 90 days automatic observations are marked for confirmation and ranked lower. Explicit entries retain their priority.

The daemon checks the conversation notebook on message admission and when the owner opens it. It compares indexed row counts through each saved cursor once per pass. A changed count triggers a fresh scan within the same history boundary. Unchanged segments resume from their cursors. This check cannot detect equal-count replacements unless the timeline epoch changes. No manual selection is required. Removing a memory or toggling the notebook advances the history cutoff. Older notebooks without a cutoff use the last change time if already edited.

Answer checks compare questions about a single known attribute with subsequent answer text. The counts indicate visible agreement, possible numeric conflict or insufficient evidence. They cannot establish causal use of memory or factual correctness. Review makes no provider calls. The regression suite covers notebook isolation, evidence refresh, scoped recovery, toggle boundaries and answer diagnostics.

## Coordinator lookup across notebooks

Only a native owner request for the coordinator can aggregate other active lead notebooks. The owner's local lookup endpoint returns one host's results. The SSH helper verifies the exact destination server ID, forces local-only reads and returns only the projected hits. Connections expire after 60 seconds of inactivity. Automatic lookup waits up to 540 ms for each host in parallel. Manual lookup allows up to 6.2 seconds and reports unavailable hosts. Only verified SSH connections to the default daemon are eligible. Refresh the CLI and daemon on both devices. At most 15 remote hosts are searched concurrently.

The search enumerates current conversation anchors and indexed scopes. It reads enabled saved notes rather than replaying the timeline. All eligible notes participate in lexical matching. A shortlist of up to 24 per device is ranked with a single batched local embedding lookup that reuses versioned vectors. If the model is cold or slow, lexical matches are still usable. Manual browsing skips embeddings, returns 12 items per host per page, and never enters the model prompt. Automatic retrieval does not run for forwarded messages, attachments, slash commands or empty search terms. It includes up to three distinct source-labelled references inside the existing memory character allowance. Character limits are not tokenizer counts.

Regression coverage lives in connected-hosts/memory-search.test.ts, daemon-e2e/owner-memory.e2e.test.ts, the CLI delegation tests and the sidebar lead identity browser tests. Verify the real SSH route separately after deploying both ends.

## Incremental recovery

After a qualifying owner turn, the daemon scans that notebook's authorized conversation segments in pages of 64 user rows. It yields between pages and checkpoints each full page with the timeline epoch and sequence. Concurrent requests share one scan. No timer, model turn or remote data transfer is needed for extraction. A changed epoch invalidates the scan. An interrupted scan resumes on the next qualifying message.

Recovery uses confirmed plain messages with stable IDs, no forwarded source and no credential indicators. The candidate file keeps per-key variant fingerprints and up to twelve references, never a second transcript. Before writing, the daemon checks active rows again. It requires two distinct supporting messages, no conflicting variants and an unused key. Existing notes remain authoritative. A deletion or toggle advances the recovery boundary. Historical personal statements are limited to the local extractors. Related statements also pass through local evidence review. The coordinator searches relevant lead notes without copying their contents into shared memory.

The memory panel reports processed rows, eligible signals, recovered notes and conflicting groups since the boundary. Prior automatic wording comes from the local ledger only for the panel. It is excluded from the current prompt.

A separate episodic index keeps references and hashed terms for up to 256 historical decisions and 128 recent owner statements. It does not promote an episode to a general preference. Two matching terms are required. At most one short, still-active excerpt is revalidated and included as untrusted context in the same conversation, within the prompt budget, on a plain turn. The panel counts indexed candidates, which may include subsequently retired messages until the index rotates. This is lexical retrieval with concept aliases, distinct from the vector retrieval of saved notes.

### Historical synthesis

After a recovery pass, the local worker compares at most 48 recent episode references in the same notebook. Embeddings are held in memory and computed in batches of eight. A preference or decision signal, distinct wording, cosine similarity and cross-encoder relevance are required. At most four pairs are reranked. A busy worker defers work to a later owner message without a timer.

Only the two selected references, a scan fingerprint and bounded deduplication hashes are checkpointed for synthesis. The daemon can process one historical pair when live synthesis is idle. It skips common topics without a shared durable conclusion. Existing notes cannot be replaced through this path. Active evidence, authority, revision, expiry, source support and quantities are checked before saving. Live and historical requests share a bounded queue. A consumed pair is not repeatedly offered on restart. The request shares the live synthesis cooldown and does not start a separate agent turn.

### Unanswered synthesis requests

Issuing an offer checkpoints only the evidence identifiers and digests, related keys, revision and attempt metadata. Up to twelve outstanding offers can survive a restart. A successful response, including an explicit skip or a validated no-op, closes the offer. An unanswered or failed request may be retried on an eligible owner turn after five minutes and once more after another thirty minutes. There is no timer or independent agent invocation. A retry uses a fresh ticket and rechecks the active conversation segments, timeline rows, text digests, notebook revision and the live evidence expiry. Removal or pause clears pending work. Once attempts are exhausted, eligible experiences remain searchable without being promoted to permanent facts.

## Working context and notebook links

Neko uses one effective budget. The default checkpoint warning is at 85% and automatic compaction at 90%. A custom limit scales the warning proportionally. Older leads marked assistant with an unmarked 55 or 60 percent setting return to the default when loaded. New choices carry an explicit marker.

On an admitted owner message, recover working context from the live timeline when under pressure, during the first two turns after a successful compaction or provider handoff, or for a short continuation. Read up to 64 user rows, six assistant rows and one successful boundary per segment. Only the handoff path also reads the previous segment. Include up to three short confirmed requests, one possible response and a matching progress checkpoint, subject to memory controls and filtering. This temporary context does not create preference entries. The warning requests a verified checkpoint from the lead. A separate model call is not required for recovery.

Use [[Note key]] or [[Note key#Heading|Label]] to connect existing notes. Links and backlinks resolve at recall within the notebook. They rank ahead of inferred edges. No vault, network sync or recursive graph walk is required.

For a short continuation, rank bounded same-turn request and reply pairs by relevance, continuity and elapsed time. Resolve unambiguous numbered choices locally. Assistant proposals never establish user preferences or authorization. Do not send that query in place of the user's message. For historical decisions, include the newest matching evidence alongside highly ranked references. Deduplicate message identities before fetching excerpts and validate each against the active timeline. Present up to three distinct results by relevance with dates, reserving a candidate for later corrections, without treating any past action as current authorization. A linked note can name its source via relatedTo only when that source fits in the same prompt.

### Legacy admission repair

On the first authorized recovery after upgrading to extractor v6, rebuild the notebook index from the live timeline in pages of 64. Retain bounded message identifiers, timestamps and digests from the notebook's prior native capture records. Check the unique live message and exact original digest on each use. A missing confirmation flag is eligible for repair, an explicit rejection is not. Do not edit the chat timeline, copy transcripts, cross notebooks or reintroduce evidence from before the recovery boundary. Persist the scan cursor for subsequent incremental updates.

### Notebook retrieval and continuity

Notebook storage has no entry-count cutoff or automatic eviction. Snapshots sent to the client are still serialized as a whole, so practical capacity depends on disk, memory and transport. The memory sheet renders 25 notes per page. The complete personal-memory envelope uses a local o200k_base token budget, including metadata, work context, coaching and linked references. Use 1/64 of the reported window per role weight (worker 1, lead 2, coordinator 3), capped at 8,000, 16,000 and 32,000 tokens respectively. Unknown windows use 1,024 tokens per weight. Tiny windows use a floor of 512 subject to a hard ceiling of one eighth of the window. These limits do not grant notebook access. Restore work first after compaction or handoff. Unrelated background notes are omitted except for a small sample (at most 256 tokens) for open-ended coordinator suggestions or up to 128 tokens for questions without lexical matches when embeddings are unavailable. Other provider tokenizers may differ. Never truncate the user message to fit memory. All notes participate in initial ranking. Pairwise graph scoring and diversity ranking each use a shortlist of 64. Embedding cache misses are processed in batches of 32 notes. Direct notebook references can contribute up to three second-hop notes when the intermediate note fits. Shared vocabulary alone cannot trigger a second hop.

The daemon derives temporary working context from up to 64 recent requests, with at most three excerpts. Short acknowledgements do not displace the task. URLs are removed from excerpts. A revision change triggers a bounded retry, including the final check after linked recall. Persistent churn falls back to the original prompt.

### Incremental notebook persistence

Private JSON stays authoritative. Legacy single-file notebooks are read without mutation. On the first change above 64 notes the daemon writes immutable, checksummed pages of up to 64 entries and publishes their manifest at the original path by atomic rename. Later edits replace only the affected page. Deleting a note does not shift unrelated pages. Pausing a paged notebook updates only the manifest. Staged pages are cleaned on normal failure and retired pages after commit. The first paged commit after restart also sweeps unreferenced page files older than a day. Back up the whole notebook directory together. A paged notebook requires a reader supporting this format.

The SQLite catalog reconciles the complete index at load and updates only the changed locator on a normal write. Full reads, graph inspection and transport still scale with notebook size. Candidate evidence lives in a separate file.

### Automatic notebook links

Normal conversation maintenance, compaction and notebook reads refresh suggestions using cached local embeddings. Explicit wiki links remain authoritative. Without a local model, shared evidence and keywords still work. A matching vector suggests a relation and never establishes agreement or authorizes merging or deleting notes.

An active lead or coordinator can call `organize_own_memory` with no arguments when a notebook looks incomplete. The daemon resolves the current conversation across provider changes, reviews eligible history and reports note, direct link, suggested link, isolated note and missing target counts. The semantic flag indicates whether a vector graph was available for this revision. This operation does not require a synthesis ticket or a prompt on every turn.

Explicit repair rescans admitted history within the existing recovery boundary and refreshes the notebook index and semantic links even if no note changed. A rescan can yield zero new notes. A missing model result is tracked separately as a gap. The graph uses the same saved notes as the list. The sheet displays current content, provenance, confirmation evidence when available and unresolved gaps. It omits conversation excerpts and compaction history. An open lead notebook refreshes on the transition from running to idle and defers that refresh while editing.

## Notebook module boundaries

The public entry point is `packages/server/src/server/agent/owner-memory.ts`. Each logical notebook owns its candidate queue and its map cache. Keep authorization, scope selection and durable note mutations in the owner. Other code should use that entry point for writes.

| Module                      | Responsibility                                                                       | Invariant                                                                                                        |
| --------------------------- | ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| `memory-preferences.ts`     | Recognize durable preference signals                                                 | Live capture and historical replay use the same extractor.                                                       |
| `memory-candidate-store.ts` | Validate and migrate pending evidence, serialize updates and resume the consolidator | Publish state only after successful initialization or an atomic save. Candidate bounds do not cap durable notes. |
| `memory-history-scan.ts`    | Check cursors and process timeline pages                                             | Only scan admitted segments. The owner checks permission before persisting recovered notes.                      |
| `memory-map-index.ts`       | Cache semantic edges and share pending builds                                        | A revision and generation identify each build. Late vectors cannot undo a repair or enter a closed notebook.     |
| `memory-prompt.ts`          | Select, budget and serialize context                                                 | No file reads or model calls. Keep the serialized envelope compatible with old turns.                            |

The daily review reconciles eligible notebooks after committing a review. The history scan checks for missed messages, then the catalog compares the current notebook fingerprints and vector availability. Healthy entries stay intact. Rebuilding semantic links does not create user-confirmed links. Failed handoffs still require explicit retry.

For local quality checks, set `NEKO_TEST_MEMORY_WORKER` to the installed embedding worker and run the server's `memory-intelligence.test.ts`. The Korean scenarios cold-start a lead notebook with distractors and inspect the actual prompt under a 512-token memory budget. They check retrieval, conflicting updates to the same key, isolation and budget adherence. They do not measure remote model answers or provider compaction.
