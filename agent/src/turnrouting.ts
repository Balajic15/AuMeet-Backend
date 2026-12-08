import type { Utterance } from './transcript.js';

/*
 * One "should I answer?" decision per turn, not one per line. Speech-to-text splits a turn at pauses ("No. I don't
 * have any" … "idea."), and people repeat themselves while they wait ("Have you left?" … "Hello?"). Each line used
 * to be judged on its own, the judgements ran side by side, and every "yes" became a reply: measured in a live
 * meeting, three double replies in two minutes, one of them only "(No speech detected)".
 *
 * Now a newer line from the same speaker supersedes the decision still pending for their earlier lines, and is
 * judged together with them (the lines are joined), so whatever the earlier decision says is dropped and the person
 * gets one answer to everything they said.
 */

interface Turn {
  lines: Utterance[];
  /** The newest decision for this speaker; older ones are superseded. */
  token: number;
}

export interface TurnDecision {
  token: number;
  /** The speaker's lines not yet decided, joined: the newest line, with the earlier ones' words in front. */
  turn: Utterance;
}

export class TurnRouting {
  private readonly turns = new Map<string, Turn>();
  private next = 0;

  /** @param maxLines How many undecided lines are joined at most (the oldest are dropped). */
  constructor(private readonly maxLines = 6) {}

  /** A new line from `speaker`, to be decided now (together with their lines still waiting for a decision). */
  begin(speaker: string, line: Utterance): TurnDecision {
    const t = this.turns.get(speaker) ?? { lines: [], token: 0 };
    t.lines.push(line);
    if (t.lines.length > this.maxLines) t.lines.splice(0, t.lines.length - this.maxLines);
    t.token = ++this.next;
    this.turns.set(speaker, t);
    const text = t.lines.map((l) => l.text.trim()).filter(Boolean).join(' ');
    return { token: t.token, turn: { ...line, text } };
  }

  /** Still the newest decision for this speaker (no newer line has come since)? */
  current(speaker: string, token: number): boolean {
    return this.turns.get(speaker)?.token === token;
  }

  /** The decision was made: the lines it covered are done. False (and nothing changes) when it was superseded. */
  settle(speaker: string, token: number): boolean {
    if (!this.current(speaker, token)) return false;
    this.turns.delete(speaker);
    return true;
  }

  /** They left (a participant: also each voice on their shared device, `identity#voiceN`). */
  forget(identity: string): void {
    for (const k of [...this.turns.keys()]) if (k === identity || k.startsWith(`${identity}#`)) this.turns.delete(k);
  }
}
