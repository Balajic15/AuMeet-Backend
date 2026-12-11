/**
 * Keyword side of hybrid retrieval (memory/search.ts, memory/knowledge.ts). Embeddings find meaning but often miss
 * exact terms – ticket numbers, names, figures, product codes. In production the words are matched by MongoDB text
 * indexes (`textSearchString` builds the query); the in-app BM25 below ranks small sets (ledger lines). Rankings are
 * combined by reciprocal rank fusion, which needs no calibration between their very different score scales.
 */

/** Words, numbers and identifiers (PAY-142 → "pay-142", "pay", "142"), lower case, any script. */
export function tokens(text: string): string[] {
  const out: string[] = [];
  for (const m of text.normalize('NFKC').toLowerCase().matchAll(/[\p{L}\p{N}]+(?:[-_./][\p{L}\p{N}]+)*/gu)) {
    const whole = m[0];
    out.push(whole);
    if (/[-_./]/.test(whole)) out.push(...whole.split(/[-_./]/).filter(Boolean));
  }
  return out;
}

const WORD = /[\p{L}\p{N}]/u;
/** How often a (lower-case) term occurs in a (lower-case) text as a whole word – letters/digits don't continue it. */
function occurrences(text: string, term: string): number {
  let n = 0;
  for (let i = text.indexOf(term); i >= 0; i = text.indexOf(term, i + term.length)) {
    if ((i === 0 || !WORD.test(text[i - 1]!)) && (i + term.length >= text.length || !WORD.test(text[i + term.length]!))) n++;
  }
  return n;
}

// Standard BM25 constants (term-frequency saturation, length normalisation).
const K1 = 1.2;
const B = 0.75;

/**
 * BM25 score of each document for the query (0 = no keyword match). A term found in more than half of the documents
 * does not discriminate and carries no weight (as in classic BM25), so common words never make a match on their own.
 */
export function keywordScores(query: string, docs: string[]): number[] {
  const q = [...new Set(tokens(query))];
  if (!q.length || !docs.length) return docs.map(() => 0);
  const n = docs.length;
  // A search scans thousands of rows per question: count only the query's terms in each text (whole words, as
  // tokens() would split them) instead of tokenising every text. Length normalisation uses characters.
  const lower = docs.map((d) => d.normalize('NFKC').toLowerCase());
  const avg = lower.reduce((s, d) => s + d.length, 0) / n || 1;
  const counts = lower.map((d) => {
    let tf: Map<string, number> | null = null;
    for (const t of q) {
      const f = occurrences(d, t);
      if (f) (tf ??= new Map()).set(t, f);
    }
    return tf;
  });
  const df = new Map<string, number>();
  for (const tf of counts) if (tf) for (const t of tf.keys()) df.set(t, (df.get(t) ?? 0) + 1);
  const idf = new Map<string, number>();
  for (const t of q) {
    const f = df.get(t) ?? 0;
    if (f > 0 && f <= Math.max(1, n / 2)) idf.set(t, Math.log(1 + (n - f + 0.5) / (f + 0.5)));
  }
  if (!idf.size) return docs.map(() => 0);
  return counts.map((tf, i) => {
    if (!tf) return 0;
    let s = 0;
    for (const [t, f] of tf) if (idf.has(t)) s += idf.get(t)! * ((f * (K1 + 1)) / (f + K1 * (1 - B + (B * lower[i]!.length) / avg)));
    return s;
  });
}

/** Reciprocal-rank-fusion constant (the usual 60: damps the influence of the very top ranks). */
const RRF_K = 60;

/** Fuse rankings (each: item ids, best first) into one order; items found by several rankings rise. */
export function fuseRanks<T>(rankings: T[][]): T[] {
  const score = new Map<T, number>();
  for (const r of rankings) r.forEach((id, i) => score.set(id, (score.get(id) ?? 0) + 1 / (RRF_K + i + 1)));
  return [...score.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);
}

/** Indexes of the documents with a keyword match, best first. */
export function keywordRanking(query: string, docs: string[]): number[] {
  const s = keywordScores(query, docs);
  return s.map((x, i) => [x, i] as const).filter(([x]) => x > 0).sort((a, b) => b[0] - a[0]).map(([, i]) => i);
}

/**
 * The words of a question as a MongoDB `$text` search string: plain words and numbers only, space-separated (any
 * term matches). Built from our own tokens, so text from a user can never use `$text` syntax – a leading "-" (not),
 * quotes (phrase). Identifiers are split the way the text index splits them (PAY-142 → "pay 142").
 */
export function textSearchString(query: string, maxTerms = 32): string {
  const out = new Set<string>();
  for (const t of tokens(query)) {
    for (const part of t.split(/[-_./]/)) if (part) out.add(part);
    if (out.size >= maxTerms) break;
  }
  return [...out].slice(0, maxTerms).join(' ');
}

/**
 * `textSearchString` without the words found in more than half of `sample` (rows already loaded – the newest ones in
 * scope): as in BM25 they carry no weight, and in a database text search they make every row containing them be read
 * ("hiring budget" in a team that talks budgets daily). Identifiers, names and rare words stay. No sample: all words.
 */
export function distinctiveSearch(query: string, sample: string[], maxTerms = 32): string {
  const terms = textSearchString(query, maxTerms).split(' ').filter(Boolean);
  if (!sample.length) return terms.join(' ');
  const docs = sample.map((d) => d.normalize('NFKC').toLowerCase());
  return terms.filter((t) => docs.reduce((n, d) => n + (occurrences(d, t) > 0 ? 1 : 0), 0) <= docs.length / 2).join(' ');
}
