/*
 * Content of one session that was BORROWED from other sessions: what the AI said from earlier meetings (agent
 * transcript lines with `sources`), and live-notes links to earlier meetings (a decision that `contradicts` an earlier
 * one, a risk that repeats an `earlier` item, the `carryover` from the previous meeting). The agent tags each with the
 * session ids it came from (`sessionIds` / `sources`).
 *
 * Someone who may see this session may not see those sessions (they attended, but left before; the host alone heard
 * it). So:
 *  - readers get borrowed content only when they may see every source session (redact*); untagged links (older notes)
 *    only the host;
 *  - recaps, search chunks and knowledge are built from the session's OWN content only (ownLines / ownInsights) – they
 *    are shared with everyone who may see the session, and the borrowed facts live in their own sessions anyway.
 */

type Doc = Record<string, unknown>;
const tags = (x: unknown): string[] | null => (Array.isArray((x as Doc | null)?.['sessionIds']) ? ((x as Doc)['sessionIds'] as string[]) : null);
const allIn = (ids: string[] | null, visible: ReadonlySet<string>, host: boolean) => (ids === null ? host : ids.every((id) => visible.has(id)));

/** A line the AI said that drew on other sessions. */
export const borrowedLine = (l: { isAgent?: boolean | null; sources?: unknown }) => !!l.isAgent && Array.isArray(l.sources) && l.sources.length > 0;

export const REDACTED_LINE = '(The AI referred to an earlier meeting you do not have access to.)';

export function redactLines<T extends { isAgent?: boolean | null; sources?: unknown; text?: string | null }>(lines: T[], visible: ReadonlySet<string>): T[] {
  return lines.map((l) => (borrowedLine(l) && !(l.sources as string[]).every((id) => visible.has(id)) ? { ...l, text: REDACTED_LINE } : l)).map(({ sources: _s, ...l }) => l as T);
}

/** The session's own lines (no AI lines that repeat other sessions). */
export const ownLines = <T extends { isAgent?: boolean | null; sources?: unknown }>(lines: T[]): T[] => lines.filter((l) => !borrowedLine(l));

function mapInsights(insights: unknown, keep: (ids: string[] | null) => boolean): unknown {
  if (!insights || typeof insights !== 'object') return insights;
  const i = { ...(insights as Doc) };
  if (Array.isArray(i['decisions'])) i['decisions'] = (i['decisions'] as Doc[]).map((d) => (d['contradicts'] && !keep(tags(d['contradicts'])) ? { ...d, contradicts: null } : d));
  for (const k of ['risks', 'actionItems', 'questions']) {
    if (Array.isArray(i[k])) i[k] = (i[k] as Doc[]).map((x) => (x['earlier'] && !keep(tags(x['earlier'])) ? { ...x, earlier: null } : x));
  }
  if (i['carryover'] && !keep(tags(i['carryover']))) i['carryover'] = null;
  // Copilot hints "from history" are not tagged per hint: only the host sees them later.
  const cp = i['copilot'] as Doc | null | undefined;
  if (cp && Array.isArray(cp['suggestions']) && !keep(null)) i['copilot'] = { ...cp, suggestions: (cp['suggestions'] as Doc[]).filter((s) => s['kind'] !== 'from_history') };
  return i;
}

/** Notes as one reader may see them. */
export const redactInsights = (insights: unknown, visible: ReadonlySet<string>, isHost: boolean) => mapInsights(insights, (ids) => allIn(ids, visible, isHost));

/** Notes without anything borrowed (for recaps, search and knowledge). */
export const ownInsights = <T>(insights: T): T => mapInsights(insights, () => false) as T;
