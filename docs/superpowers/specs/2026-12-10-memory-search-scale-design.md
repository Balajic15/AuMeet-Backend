# Memory search that scales – design

Date: 2026-12-10 · Branch: `memory-scale` (from `memory-layers`) · Status: decisions delegated by the owner ("which is best, go with that")

Part 1 of the "Priority 2" request. Part 2 (one shared AI configuration for server, agent and web) is a separate
design that follows this one.

## Why

Every question about past meetings (web "Ask your meetings", Maaya live, linking a new meeting to earlier knowledge)
loads up to 5 000 memory chunks **and** up to 5 000 knowledge versions with their 768-number embeddings into the
server and scores them there. Measured: ~700 ms per search at 5 000 rows locally, most of it moving embeddings; from
Atlas add ~30 MB of transfer per question. It also silently ignores everything older than the newest 5 000 rows.
Production is tiny today (60 chunks), so this is about the growth path – without giving up access control,
citations or the no-Atlas fallback.

## Goals

- Ranking happens in the database (indexes), the server receives only the top candidates, without embeddings
  unless it must score them.
- Access control unchanged and applied inside every query (session-id scope), re-checked in the app before
  anything reaches a model.
- Works on any MongoDB (tests, a non-Atlas host, an Atlas index that is missing or still building).
- Measured before/after at 5k, 25k, 100k rows: latency, server heap, documents examined, recall.

## Non-goals / anti-goals

- No new service, no paid tier, no change to who may see what.
- No data migration: only new indexes (built online) and optional Atlas search indexes created by an operator.
- Not lowering answer quality to win speed: the real-model evaluation must not get worse.

## What the code does today (verified)

| Path | Today |
|---|---|
| Access (`access.ts accessScope`) | meetings by host/participant (indexed), then `meeting_insights` by `meetingCode ∈ … OR participantUserIds = user` – **`participantUserIds` has no index** (agent creates only `{sessionId}`, `{meetingCode, startedAt}`, `{insights.actionItems.ownerUserId}`) |
| Excerpts (`search.ts searchMemory`) | Atlas `$vectorSearch` if `MEMORY_VECTOR_INDEX` (filter: meetingCode only, sessions filtered after → lost recall), plus keyword side loading ≤5 000 texts; else ≤5 000 rows with embeddings, cosine + BM25 in app |
| Knowledge (`knowledge.ts relatedThreads`) | ≤5 000 versions with embeddings, cosine + BM25 in app; no Atlas path |
| Ledger (`ledger.ts buildLedger`) | all items of the **newest 60 sessions** only – an open task from meeting 61 is invisible |
| Knowledge page (`GET /memory/knowledge`) | `visibleThreads` twice (≤3 000 versions each), returns 200 threads |
| Catalog (`meetingCatalog`) | newest 400 sessions, small projection, cached |

## Approaches considered

1. **Atlas Search + Atlas Vector Search for everything** (`$search` BM25 and `$vectorSearch`). Best ranking, but
   Atlas-only (tests and fallback need a second implementation anyway) and three search indexes – the free-tier
   maximum – for chunks, knowledge and keywords.
2. **Chosen: Atlas Vector Search for meaning + MongoDB text indexes for words, with a bounded fallback.**
   `$text` works on every MongoDB (Atlas any tier, the in-memory test server), so the keyword side is identical
   everywhere; vectors use Atlas when an index is configured, otherwise a small shortlist is scored in the app.
   Two Atlas search indexes (chunks, knowledge) – within free-tier limits.
3. **Keep scanning, cache vectors per scope.** Rejected earlier (memory on a 1.8 GB host) and does not scale.

## Design

**Keyword side (all paths).** Text index per collection, `default_language: 'english'` (stemming + stop words for
English; other languages still match exact words), weights title > text:
`memory_chunks {title: 'text', text: 'text'}`, `knowledge {title: 'text', statement: 'text', project: 'text'}`.
The `$text` query string is built from our own tokens (`keyword.tokens`), space-joined, so user text can never
use `$text` syntax (negation, phrases). Query = scope filter + `$text`, sorted by `textScore`, limit `KW_LIMIT`,
projection without `embedding`.

**Meaning side.**
- Atlas configured (`MEMORY_VECTOR_INDEX`, new `KNOWLEDGE_VECTOR_INDEX`): `$vectorSearch` with the **scope inside
  the index filter** – chunks: `sessionId ∈ scope OR (kind = document AND meetingCode ∈ scope)`; knowledge:
  `source.sessionId ∈ scope`. Filter fields are declared in the index. Hidden knowledge versions are dropped after
  (projected `hidden`), with oversampling.
- Not configured / failed (logged once per minute, not per question): shortlist = keyword hits ∪ the newest
  `FALLBACK_WINDOW` rows in scope; only the shortlist's embeddings are loaded and scored in the app.

**Fusion.** Reciprocal-rank fusion of the two rankings, as today (`keyword.fuseRanks`). The in-app BM25 stays only
for tests/eval compatibility; production ranking of words is the database's.

**Authorization.** Unchanged source of truth: `accessScope` / `roomScope` produce the session list; every query
carries it; `inScope` re-checks every row in the app before it is returned (defence in depth – an index filter is
never the only check).

**Ledger.** Two database-side parts, merged and de-duplicated: (a) everything from the newest 60 sessions (today's
behaviour); (b) **open** tasks, open risks and not-final decisions from all older visible sessions
(`$unwind` aggregation, newest first, capped). Old open work becomes visible; nothing that was shown disappears.

**Knowledge page.** One `visibleThreads` load, filtered in memory for the view; `offset`/`limit` query parameters
(default 200, max 500); totals unchanged.

**Indexes (all online builds, idempotent `createIndex`, created by the server at start like `audit_events`):**

| Collection (store) | Index | Serves |
|---|---|---|
| `meeting_insights` (conversation) | `{participantUserIds: 1, startedAt: -1}` | access scope (today a collection scan) |
| `memory_chunks` (memory) | `{title: text, text: text}` | keyword side |
| `memory_chunks` | `{meetingCode: 1, startedAt: -1}` | fallback newest window |
| `knowledge` (memory) | `{title: text, statement: text, project: text}` | keyword side |
| `knowledge` | `{'source.sessionId': 1, validFrom: -1}` | scope + newest window, thread loading |

Atlas search indexes (operator creates them; `npm run memory:search-indexes` prints/creates the definitions):

```json
memory_chunks: { "fields": [
  { "type": "vector", "path": "embedding", "numDimensions": 768, "similarity": "cosine" },
  { "type": "filter", "path": "sessionId" }, { "type": "filter", "path": "meetingCode" }, { "type": "filter", "path": "kind" } ] }
knowledge: { "fields": [
  { "type": "vector", "path": "embedding", "numDimensions": 768, "similarity": "cosine" },
  { "type": "filter", "path": "source.sessionId" } ] }
```

**Caching.** The answer cache already keys on the exact session set (permission changes → new key) and checks a
data version built from `meeting_insights` and `knowledge` (`updatedAt`, counts) – corrections and hiding change
it. Tests are added to prove each invalidation; the access scope itself stays uncached (join-token windows change
it without a write we could hook).

**Tunables** (env, read at use, defaults in `.env.example`): `MEMORY_KEYWORD_LIMIT` (50),
`MEMORY_FALLBACK_WINDOW` (500), `KNOWLEDGE_VECTOR_INDEX` (unset).

## Measurement

`eval/retrieval-bench.ts` grows to: sizes 5k / 25k / 100k (chunks, knowledge versions, sessions), the search paths
(excerpts, knowledge, ledger, access scope), p50/p95 latency, server heap delta, documents examined
(`explain('executionStats')`), and recall@k on planted needles (an exact identifier, a meaning-only match, an old
open task). Run once on the current code (baseline) and once after. The Atlas path cannot run on the in-memory
server; it is covered by contract tests (mocked aggregate) and, if memory allows, a run against the local Atlas
image. The real-model evaluation (`eval/memory-eval.ts`) checks answer quality did not drop.

## Steps

1. Benchmark v2 + baseline numbers on the current code.
2. Indexes (incl. access-scope index), created at start; tests.
3. Excerpt search: `$text` keyword side, Atlas filter on sessions, bounded fallback; tests (scope, fallback, failure).
4. Knowledge search: same, with `KNOWLEDGE_VECTOR_INDEX`; tests (hidden, scope).
5. Ledger: old open items; tests.
6. Knowledge page: one load + pagination; web passes offset.
7. Cache invalidation tests; search-index script; docs; after-numbers; real-model evaluation.

## Left to the builder

Exact defaults of the tunables (from measurements), log wording, test file layout.

## What changed while building (measured, 2026-12-11)

- **Common words.** A `$text` search reads every row containing any of its words; a question of everyday words
  ("hiring budget") took 1.7 s at 25k rows. The words found in more than half of the newest rows (loaded anyway) are
  left out (`keyword.distinctiveSearch`, the BM25 rule), and the search has a time limit (`MEMORY_KEYWORD_TIMEOUT_MS`,
  300 ms) after which words are matched in the app over the newest rows. → 190 ms.
- **The "newest rows" window** first used `{meetingCode, createdAt}` with `meetingCode ∈ scope`; MongoDB merges an
  `$in` in sort order only up to 200 ranges, beyond that it read all 100k rows. The window now starts from the
  scope's newest 200 sessions (`search.newestSessions`, from an index) plus the meetings' documents. Ordered by
  `createdAt` – documents have no meeting date.
- **Cache version check** (`cache.dataVersion`, before every question) read every knowledge version and notes
  document in scope (~290 ms at 25k). Covering indexes (`meeting_insights {sessionId, updatedAt, cacheStamp,
  startedAt}`, `knowledge {source.sessionId, validFrom, updatedAt}`) answer it from the index alone. → 25 ms.
- **Documents** never invalidated cached answers (pre-existing): indexing or deleting one now stamps the meeting's
  sessions (`cache.touchMeetingMemory`).
- **Ledger** also finds items by the question's words in any visible meeting (text index on the notes, `ledger_text`)
  and ranks the lines on each item's own words.
- `MEMORY_FALLBACK_WINDOW` default 1000 (measured ~0.17 ms and ~10 KB per row): 500 lost meaning-only recall that the
  old 5000-row scan had at small sizes; 2000 costs ~360 ms.

## Results

`eval/retrieval-bench.ts`, in-memory MongoDB, no vector index, user sees ~40% (before = `memory-layers`):

| path | 5k | 25k | 100k |
|---|---|---|---|
| excerpt search | 335 → 190 ms | 1240 → 200 ms | 4530 → 210 ms |
| knowledge search | 322 → 200 ms | 844 → 200 ms | 908 → 220 ms |
| documents read per excerpt search | 5000 → 1000 | 25000 → 1000 | 100000 → 1000 |
| data moved per excerpt search | 20 → 10 MB | 50 → 10 MB | 50 → 10 MB |
| server heap per search | 47 → 27 MB | 132 → 26 MB | 118 → 28 MB |
| cache version check | – → 11 ms | 286 → 25 ms | – → 74 ms |
| old exact identifier found | yes → yes | no → yes | no → yes |
| old open task in the answer's ledger | no → yes | no → yes | no → yes |
| old meaning-only match (no vector index) | yes → no | no → no | no → no |
| forbidden copy returned | never | never | never |

Real-model evaluation (1 repetition, 14 questions): 93% correct, attribution 100%, 0 leaks (main: 90% over 3).

## Limits

- Without Atlas Vector Search, meaning-only matches older than the window are not found (the old code had the same
  limit at 5000 rows). The Atlas path is covered by contract tests (mocked `$vectorSearch`, filter fields checked
  against the index definitions); it was not run against a real Atlas index.
- The access scope is still computed per question from the session list (~70 ms at 2000 visible sessions), uncached:
  join-token windows change it without a write that could invalidate a cache.
- `$text` uses English stemming and stop words; other languages match exact words only.
- Text indexes add write cost to `memory_chunks`, `knowledge` and `meeting_insights` (live notes are updated during
  meetings).
