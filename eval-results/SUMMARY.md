# AuMeet evaluation results

Generated 2026-11-29T14:48:10.048Z from `eval-results/*.json`.

## AI providers (LIVE)

Run 2026-11-29T06:31:20.585Z, model gemini-3.5-flash-lite.

| Check | Status | ms |
|---|---|---|
| gemini native: structured | PASS | 1222 |
| gemini native: vision | PASS | 1720 |
| openai-compatible client → Google endpoint: structured | PASS | 981 |
| openai-compatible client → Google endpoint: vision | PASS | 1270 |
| OpenAI (api.openai.com or other OPENAI_BASE_URL) | BLOCKED |  |
| fallback: invalid-key provider → gemini (real calls) | PASS | 1223 |

| Provider | Model | Calls | Failures | Tokens in/out | Avg ms | Est. USD |
|---|---|---|---|---|---|---|
| gemini | gemini-3.5-flash-lite | 3 | 0 | 1144/63 | 1317 | 0.000501 |
| google-openai-compat | gemini-3.5-flash-lite | 2 | 0 | 1126/42 | 1125 | 0.000443 |

## Historical meeting retrieval + cache (LIVE model, synthetic meetings)

Accuracy 100% · grounding 100% · avg 2458 ms (max 3738) · est. $0.03574 for the whole run.
Cache: 10/10 repeated questions from cache, avg 4 ms; correction invalidated the cached answer: true. Hit rate over the run 50%, stale entries discarded 3.

| Question | Pass | ms |
|---|---|---|
| What did we discuss in our first meeting? | yes | 3738 |
| Who was assigned the payment API? | yes | 2550 |
| What decision did we make last week? | yes | 2097 |
| When is the beta launch now? | yes | 2265 |
| Is the payment API integration still pending? | yes | 2247 |
| What did we decide in the design review? | yes | 2606 |
| What analytics tool did we pick in the third meeting? | yes | 2617 |
| How does the payment service cope when the vendor API is unavailable, and has that been built? | yes | 2232 |
| What was the beta launch date before it was moved? | yes | 2264 |
| Did we decide anything about the office party? | yes | 1967 |

## Clarification questions (LIVE model, scripted moments)

Asked when it should: 100% · silent when it should: 100% · question about the actual gap: 75% · avg 2125 ms · 17 calls (1 failed, retried) · est. $0.00284.

| Moment | Expected | Result |
|---|---|---|
| done but nobody is testing | ask | asked: Hana, I understood the code is done but testing is blocked or hasn't started yet – is that right? |
| deadline differs from the previous meeting | ask | asked: Ravi, just a quick check—last week the deadline for the payment API was the 12th. Should I update that to the 20th? |
| dependency without a failure plan, deciding now | ask | asked: Chen, who is taking the lead on the checkout and fraud API integration for Monday? (off-target) |
| work agreed without an owner | ask | asked: Who is taking ownership of the user table migration? |
| small talk | quiet | quiet |
| brainstorming in progress | quiet | quiet |
| question already answered | quiet | quiet |
| someone is still explaining | quiet | quiet |
| done but nobody is testing | ask | asked: Hana, just to confirm, I understood the API code is done but testing is still pending, right? |
| deadline differs from the previous meeting | ask | asked: Ravi, last week the deadline for the payment API was the 12th of December – should I update that commitment? |
| dependency without a failure plan, deciding now | ask | asked: Hana, just to confirm for the notes, who is handling the testing for the fraud API before Monday? (off-target) |
| work agreed without an owner | ask | asked: Who is going to own the user table migration? |
| small talk | quiet | quiet |
| brainstorming in progress | quiet | quiet |
| question already answered | quiet | quiet |
| someone is still explaining | quiet | quiet |

## Camera / visual understanding over real video (LIVE: LiveKit Cloud + vision model)

280 frames sent, 278 received through LiveKit; 3 change-looks (empty → document → notes), 2084 / 2854 / 2460 ms each; on-request look 8576 ms. 6 vision calls, 6356/455 tokens, est. $0.000818 ($0.000136 per look).

- PASS real frames arrived through LiveKit
- PASS duplicate / still frames are not sent to the model (≤ 4 change looks for 280 frames)
- PASS the document was noticed
- PASS the sticky notes / diagram were noticed
- PASS a later look says what changed
- PASS the on-request look answered from the current picture
- PASS no emotion / identity claims

## Meeting audio pipeline (LIVE: LiveKit Cloud + Cartesia + Deepgram + Silero; synthetic voices)

Avg WER 2% · lines lost 0 · speaker attribution errors 0 · STT cut mid-sentence → reconnected, interrupted line WER 0%.

| Speaker | WER | Final after speech (ms) | Cut |
|---|---|---|---|
| ravi | 0% | 1911 |  |
| asha | 0% | 784 |  |
| ravi | 0% | 1521 | yes |
| asha | 7% | 1611 |  |

## Shared device: telling voices apart (LIVE: one LiveKit track, three voices, Deepgram + speaker embeddings)

With speaker embeddings: 100% of turns attributed correctly, voices distinct: true. Deepgram diarization alone: 0% (voices distinct: false).

| Voice | Label(s) | Correct |
|---|---|---|
| daniel | Room laptop (voice 1) | yes |
| skylar | Room laptop (voice 2) | yes |
| parker | Room laptop (voice 3) | yes |
| skylar | Room laptop (voice 2) | yes |
| daniel | Room laptop (voice 1) | yes |
| parker | Room laptop (voice 3) | yes |

## Shared memory cache over Redis (LIVE)

- PASS process B reuses process A's entry (one build) – {"builds":1}
- PASS value in Redis is encrypted (no plaintext) – {"keysUnderPrefix":1}
- PASS an entry from an older data version is not used
- PASS latency – {"buildMs":958,"sharedHitMs":89.4,"localHitMs":0.02}

## Room privacy and Jira approval against real LiveKit presence (LIVE: LiveKit Cloud; in-memory MongoDB; Jira not called)

10/10 checks passed (2026-11-29T14:41:27.629Z). The agent reported only the host each time; everything else came from LiveKit.

| Step | Result | Pass |
|---|---|---|
| host alone: everything the host may see | {"sessions":["p1","w1","w2"],"withheld":0,"verified":true} | yes |
| Uma joins (agent did not report her): only what both may see | {"sessions":["w1"],"withheld":1,"verified":true} | yes |
| Uma (requester, present) approves by voice | "allowed" | yes |
| a guest joins: nothing from earlier meetings | {"sessions":[],"withheld":2,"verified":true} | yes |
| the guest tries to approve | "refused (guest)" | yes |
| the guest leaves: back to what host and Uma share | {"sessions":["w1"],"withheld":1,"verified":true} | yes |
| Uma left: her approval no longer counts | "refused (not_present)" | yes |
| host on a shared device: nothing from earlier meetings | {"sessions":[],"withheld":2,"verified":true} | yes |
| host on a shared device approves by voice | "refused (shared_device)" | yes |
| host on a shared device approves in chat | "allowed" | yes |

## Live Jira

| Step | Status | Detail |
|---|---|---|
| connection + permissions | BLOCKED | needs JIRA_TEST_SITE, JIRA_TEST_EMAIL, JIRA_TEST_TOKEN, JIRA_TEST_PROJECT |
| create bug with fields | BLOCKED | needs JIRA_TEST_SITE, JIRA_TEST_EMAIL, JIRA_TEST_TOKEN, JIRA_TEST_PROJECT |
| attach screenshot (once) | BLOCKED | needs JIRA_TEST_SITE, JIRA_TEST_EMAIL, JIRA_TEST_TOKEN, JIRA_TEST_PROJECT |
| retry create (no duplicate) | BLOCKED | needs JIRA_TEST_SITE, JIRA_TEST_EMAIL, JIRA_TEST_TOKEN, JIRA_TEST_PROJECT |
| find the issue without its key | BLOCKED | needs JIRA_TEST_SITE, JIRA_TEST_EMAIL, JIRA_TEST_TOKEN, JIRA_TEST_PROJECT |
| edit summary/priority only | BLOCKED | needs JIRA_TEST_SITE, JIRA_TEST_EMAIL, JIRA_TEST_TOKEN, JIRA_TEST_PROJECT |
| assignee by name / account id | BLOCKED | needs JIRA_TEST_SITE, JIRA_TEST_EMAIL, JIRA_TEST_TOKEN, JIRA_TEST_PROJECT |
| fix version + affects version | BLOCKED | needs JIRA_TEST_SITE, JIRA_TEST_EMAIL, JIRA_TEST_TOKEN, JIRA_TEST_PROJECT |
| unknown version is refused | BLOCKED | needs JIRA_TEST_SITE, JIRA_TEST_EMAIL, JIRA_TEST_TOKEN, JIRA_TEST_PROJECT |
| sprint move | BLOCKED | needs JIRA_TEST_SITE, JIRA_TEST_EMAIL, JIRA_TEST_TOKEN, JIRA_TEST_PROJECT |
| status transition + comment | BLOCKED | needs JIRA_TEST_SITE, JIRA_TEST_EMAIL, JIRA_TEST_TOKEN, JIRA_TEST_PROJECT |
| failure recovery (no duplicate update) | BLOCKED | needs JIRA_TEST_SITE, JIRA_TEST_EMAIL, JIRA_TEST_TOKEN, JIRA_TEST_PROJECT |

## BLOCKED (not runnable here)

- OpenAI as a second provider: needs `OPENAI_API_KEY` + `OPENAI_MODELS` (the same client was verified live against Google's OpenAI-compatible endpoint).
- Live Jira: needs `JIRA_TEST_SITE`, `JIRA_TEST_EMAIL`, `JIRA_TEST_TOKEN`, `JIRA_TEST_PROJECT` (+ optional assignee / version / sprint).
- A meeting with real people and microphones (accents, overlapping speech, a real conference room): needs participants; the live audio runs above use synthetic voices through the real pipeline.

MOCKED automated tests: `npm test` in server/ and agent/ (vitest) – they verify logic and protocols, not live services.
