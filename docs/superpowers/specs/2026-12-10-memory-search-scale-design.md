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
