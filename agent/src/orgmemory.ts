import type { EarlierItemRef, PastDecisionRef } from './intel/schema.js';
import type { InternalPost } from './jira/server.js';
import { fence } from './untrusted.js';

/*
 * Organisational memory in a live meeting. The server keeps versioned knowledge (decisions, commitments, project
 * updates, dependencies, issues – server/src/memory/knowledge.ts) and decides what this room may hear
 * (server/src/memory/roomScope.ts): only sessions EVERY person present may see, checked against LiveKit's own list of
 * who is in the room; nothing earlier while a guest or a shared device is present, unless the host explicitly shares
 * this meeting's history. The agent only asks – also for which earlier sessions its own background may come from.
 *
 *  - background: knowledge related to what is being discussed, refreshed as the discussion and the people change;
 *    it feeds the instructions and the live analyzer (earlier decisions it can link to or flag as contradicted,
 *    open commitments / dependencies it can connect).
 *  - questions: "who owns the pricing page?", "what did we decide about the database?" – answered with sources.
 */

export interface OrgThread {
  threadId: string;
  kind: 'decision' | 'commitment' | 'update' | 'dependency' | 'issue' | 'explanation';
  project: string;
  title: string;
  state: string;
  statement: string;
  owner: string | null;
  dueDate: string | null;
  date: string;
  meetingTitle: string;
  flags: { conflict: boolean; changed: boolean; stale: boolean; overdue: boolean; open: boolean };
  earlier: Array<{ date: string; state: string; statement: string }>;
  /** A later statement contradicting the valid one, not settled yet. */
  conflict?: { date: string; meetingTitle: string; statement: string } | null;
  /** The sessions behind it (what the AI says from it is tagged with them). */
  sessions?: string[];
  /** How it was said: outright, as a tentative idea, or only implied (absent for older knowledge). */
  certainty?: 'explicit' | 'tentative' | 'implied' | null;
}

export interface RoomPeople {
  userIds: string[];
  guests: boolean;
  /** A device several people share is present (voices there never count as accounts). */
  sharedDevice?: boolean;
}

/** Earlier sessions this room may hear (null = could not be asked: use none). */
export interface RoomSessions {
  sessionIds: string[];
  withheld: number;
}

interface Options {
  internal: InternalPost;
  meetingCode: string;
  sessionId: string;
  people: () => RoomPeople;
  /** What the meeting is about right now (title, goal, agenda, summary, recent lines). */
  topic: () => string;
  onChange: () => void;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

export class OrgMemory {
  threads: OrgThread[] = [];
  private lastKey = '';
  private inFlight: Promise<void> | null = null;

  constructor(private readonly o: Options) {}

  private room() {
    const p = this.o.people();
    return { meetingCode: this.o.meetingCode, sessionId: this.o.sessionId, userIds: [...new Set(p.userIds)].sort(), guests: p.guests, sharedDevice: !!p.sharedDevice };
  }

  /** Which earlier sessions the AI's background (summaries, carry-over) may come from for the people here now. */
  async sessions(): Promise<RoomSessions | null> {
    const r = await this.o.internal('/memory/scope', this.room());
    if (r.status !== 200) return null;
    return { sessionIds: ((r.body['sessionIds'] as string[] | undefined) ?? []).slice().sort(), withheld: Number(r.body['withheld'] ?? 0) };
  }

  /** Someone joined: forget the background until the server has said what the new room may hear. */
  narrow(): void {
    this.generation++;
    this.lastKey = '';
    if (!this.threads.length) return;
    this.threads = [];
    this.o.onChange();
  }

  /** Reload the background when the people or the subject changed (never two at once). */
  /** Bumped when the room changes (narrow()); an answer for an earlier room is discarded. */
  private generation = 0;

  refresh(force = false): Promise<void> {
    if (this.inFlight) return this.inFlight;
    const startedAt = this.generation;
    const room = this.room();
    const query = this.o.topic().slice(0, 6000);
    const key = JSON.stringify([room.userIds, room.guests, room.sharedDevice, query]);
    if (!force && key === this.lastKey) return Promise.resolve();
    this.inFlight = (async () => {
      let rerun = false;
      try {
        const r = await this.o.internal('/memory/context', { ...room, query });
        if (r.status !== 200) {
          this.o.log?.('organisational memory unavailable', { status: r.status });
          return;
        }
        // Someone joined or left while the server answered: that answer was for another room – ask again.
        const now = this.room();
        if (JSON.stringify([now.userIds, now.guests, now.sharedDevice]) !== JSON.stringify([room.userIds, room.guests, room.sharedDevice]) || this.generation !== startedAt) {
          rerun = true;
          return;
        }
        this.lastKey = key;
        const next = (r.body['threads'] as OrgThread[] | undefined) ?? [];
        const changed = JSON.stringify(next.map((t) => [t.threadId, t.state, t.statement])) !== JSON.stringify(this.threads.map((t) => [t.threadId, t.state, t.statement]));
        this.threads = next;
        if (changed) this.o.onChange();
      } finally {
        this.inFlight = null;
        if (rerun) void this.refresh(true);
      }
    })();
    return this.inFlight;
  }

  /** Agreed decisions for the analyzer, numbered after the ones it already has (P…), without repeats. */
  pastDecisions(existing: readonly PastDecisionRef[]): PastDecisionRef[] {
    const seen = new Set(existing.map((d) => d.statement.trim().toLowerCase()));
    const out: PastDecisionRef[] = [];
    for (const t of this.threads) {
      // Only what was agreed outright: an implied or tentative decision is not something to hold people to.
      if (t.kind !== 'decision' || t.state !== 'agreed' || (t.certainty && t.certainty !== 'explicit') || seen.has(t.statement.trim().toLowerCase())) continue;
      seen.add(t.statement.trim().toLowerCase());
      out.push({ ref: `P${existing.length + out.length + 1}`, sessionIds: t.sessions ?? [], statement: `${t.project ? `[${t.project}] ` : ''}${t.statement}`, date: t.date, title: t.meetingTitle });
    }
    return out;
  }

  /** Open commitments, dependencies and issues for the analyzer (E…), without repeats. */
  earlierItems(existing: readonly EarlierItemRef[]): EarlierItemRef[] {
    const seen = new Set(existing.map((d) => d.text.trim().toLowerCase()));
    const out: EarlierItemRef[] = [];
    for (const t of this.threads) {
      if (!t.flags.open || t.kind === 'decision' || t.kind === 'update' || t.kind === 'explanation' || seen.has(t.statement.trim().toLowerCase())) continue;
      seen.add(t.statement.trim().toLowerCase());
      out.push({
        ref: `E${existing.length + out.length + 1}`, sessionIds: t.sessions ?? [], kind: t.kind === 'commitment' ? 'task' : 'risk', text: t.statement, owner: t.owner, dueDate: t.dueDate,
        date: t.date, title: t.meetingTitle,
      });
    }
    return out;
  }

  /** Instructions block for the voice assistant ('' when there is nothing). */
  render(): string {
    if (!this.threads.length) return '';
    const lines = this.threads.map((t) => {
      const flags = [t.certainty === 'implied' && 'implied, not said outright', t.certainty === 'tentative' && 'tentative', t.flags.conflict && 'in conflict with earlier', t.flags.changed && 'changed over time', t.flags.stale && 'possibly outdated', t.flags.overdue && 'overdue']
        .filter(Boolean)
        .join(', ');
      const before = t.earlier.length ? ` (before: ${t.earlier.map((e) => `${e.date} ${e.statement}`).join(' → ')})` : '';
      const clash = t.conflict ? ` UNRESOLVED CONFLICT: on ${t.conflict.date} ("${t.conflict.meetingTitle}") ${t.conflict.statement}` : '';
      return `- ${t.kind}${t.project ? ` · ${t.project}` : ''} · ${t.title}: [${t.state}${flags ? `; ${flags}` : ''}] ${t.statement}${t.owner ? ` – ${t.owner}` : ''}${t.dueDate ? `, due ${t.dueDate}` : ''} (${t.date}, "${t.meetingTitle}")${before}${clash}`;
    });
    return fence(
      'ORGANISATIONAL MEMORY (knowledge from earlier meetings everyone here may see; say which meeting and date)',
      `When the discussion touches one of these, connect it – especially when someone contradicts an agreed decision, plans against an open dependency, or a commitment is overdue. For details or anything not listed here, use answer_from_past_meetings.\n${lines.join('\n')}`,
    );
  }

  /** A question asked in the room, answered from what everyone present may see, with sources. */
  /** Sessions behind the background knowledge right now. */
  sessionsInUse(): string[] {
    return [...new Set(this.threads.flatMap((t) => t.sessions ?? []))];
  }

  async ask(question: string, asker?: string): Promise<{ found: boolean; answer: string; error?: string; withheld?: number; sessionIds?: string[]; sources: Array<{ ref: string; meetingTitle: string; date: string | null; speaker: string | null; excerpt: string }> }> {
    // One retry: a question someone asked out loud deserves a second attempt before "can't reach memory".
    for (let attempt = 0; attempt < 2; attempt++) {
      const r = await this.o.internal('/memory/ask', { ...this.room(), question: question.slice(0, 500), ...(asker ? { asker: asker.slice(0, 120) } : {}) });
      if (r.status === 200) return { found: !!r.body['found'], answer: String(r.body['answer'] ?? ''), withheld: Number(r.body['withheld'] ?? 0), sessionIds: (r.body['sessionIds'] as string[] | undefined) ?? [], sources: (r.body['sources'] as never) ?? [] };
      if (r.status > 0 && r.status < 500) return { found: false, answer: '', sources: [], error: `status ${r.status}` };
      if (attempt === 0) await new Promise((res) => setTimeout(res, 600));
      else return { found: false, answer: '', sources: [], error: r.status ? `status ${r.status}` : 'unreachable' };
    }
    return { found: false, answer: '', sources: [], error: 'unreachable' };
  }
}
