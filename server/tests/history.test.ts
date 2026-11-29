import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { z } from 'zod';
import { normalizeVector, type AiClient } from '../src/ai/gemini.js';
import { answerFromMeetings, meetingCatalog } from '../src/memory/answer.js';
import { memoryCache } from '../src/memory/cache.js';

/*
 * Questions about earlier meetings (server/src/memory/answer.ts): with ten meetings behind them, "what did we discuss
 * in our first meeting?" must be answered from meeting #1's own evidence (its transcript lines), sources must point
 * at lines that really exist, meetings outside the asker's scope never reach the model, and nothing is answered when
 * there is nothing to answer from.
 */

const embed = (text: string) => {
  const v = new Array(32).fill(0);
  for (const w of text.toLowerCase().match(/[a-z]+/g) ?? []) if (w.length > 3) v[[...w].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 32, 0)] += 1;
  return normalizeVector(v);
};

const prompts: Array<{ system: string; prompt: string }> = [];
let resolveTo: string[] = [];
let answer: { found: boolean; answer: string; citations: string[] } = { found: false, answer: '', citations: [] };
const ai: AiClient = {
  async structured<T>(schema: z.ZodType<T>, opts: { system: string; prompt: string }) {
    prompts.push({ system: opts.system, prompt: opts.prompt });
    if (opts.prompt.includes('CATALOG (oldest first)')) return schema.parse({ meetings: resolveTo });
    if (opts.prompt.includes('QUESTION:')) return schema.parse(answer);
    // Anything else (e.g. thread extraction) is not part of these scenarios.
    return schema.parse({});
  },
  async embed(texts) {
    return texts.map(embed);
  },
};

let mongo: MongoMemoryServer;
beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

const db = () => mongoose.connection.db!;
const day = (n: number) => new Date(Date.UTC(2026, 10, 2 + n * 2, 10));

/** Ten sessions of the team's weekly (s1 oldest) and one of another organisation. */
async function seed() {
  for (let i = 1; i <= 10; i++) {
    await db().collection('meeting_insights').insertOne({
      sessionId: `s${i}`, meetingCode: 'team-weekly', title: i === 1 ? 'Kickoff' : `Team weekly ${i}`, startedAt: day(i), endedAt: day(i),
      recap: { headline: i === 1 ? 'Project kickoff: payments and onboarding' : `Weekly ${i}`, overview: '', highlights: [], nextSteps: [] },
      insights: {
        summary: '',
        decisions: i === 1 ? [{ statement: 'Use Stripe for payments', status: 'agreed' }] : [],
        actionItems: i === 1 ? [{ task: 'Build the payment API', owner: 'Ravi', status: 'open', dueDate: '2026-11-20' }] : [],
        openQuestions: [],
      },
    });
    const lines = i === 1
      ? ['Welcome to the kickoff.', 'Ravi, you take the payment API.', 'We go with Stripe.']
      : [`Status update number ${i}.`, 'Nothing new on payments.'];
    await db().collection('transcripts').insertMany(lines.map((text, k) => ({ sessionId: `s${i}`, meetingCode: 'team-weekly', seq: k + 1, speakerName: k % 2 ? 'Asha' : 'Maya', text, isAgent: false, at: day(i) })));
  }
  await db().collection('meeting_insights').insertOne({ sessionId: 'other', meetingCode: 'other-org', title: 'Secret acquisition', startedAt: day(0), insights: {} });
  await db().collection('transcripts').insertOne({ sessionId: 'other', meetingCode: 'other-org', seq: 1, speakerName: 'X', text: 'We are buying Acme.', isAgent: false, at: day(0) });
}
const scope = { meetingCodes: ['team-weekly'], sessionIds: Array.from({ length: 10 }, (_, i) => `s${i + 1}`) };

beforeEach(async () => {
  memoryCache.clear();
  await db().dropDatabase();
  prompts.length = 0;
  resolveTo = [];
  answer = { found: false, answer: '', citations: [] };
});

describe('answers about earlier meetings', () => {
  it('numbers the meetings the asker may see, oldest first, without anyone else\'s', async () => {
    await seed();
    const c = await meetingCatalog(scope);
    expect(c.map((m) => m.sessionId)).toEqual(scope.sessionIds);
    expect(c[0]).toMatchObject({ ref: 'M1', n: 1, seriesN: 1, title: 'Kickoff' });
    expect(c.some((m) => m.title === 'Secret acquisition')).toBe(false);
  });

  it('"our first meeting" is answered from meeting #1\'s own evidence, with real line references only', async () => {
    await seed();
    resolveTo = ['M1'];
    answer = { found: true, answer: 'In the kickoff Ravi was given the payment API [M1-L2] and you chose Stripe [M1]. Also [M1-L99] and [M7].', citations: ['M1-L2', 'M1', 'M1-L99', 'M7'] };
    const now = new Date(Date.UTC(2026, 10, 29, 9));
    const out = await answerFromMeetings(ai, scope, 'What did we discuss in our first meeting?', { now, currentCode: 'team-weekly' });

    const resolver = prompts.find((p) => p.prompt.includes('CATALOG (oldest first)'))!;
    expect(resolver.prompt).toContain('TODAY: Sun 2026-11-29');
    expect(resolver.prompt).toContain("[M1] #1 · Wed 2026-11-04 · \"Kickoff\" (#1 of team-weekly, THIS meeting's series)");
    const final = prompts.find((p) => p.prompt.includes('QUESTION:') && !p.prompt.includes('CATALOG (oldest first)'))!.prompt;
    // The evidence of the meeting asked about: its transcript lines, decisions and tasks.
    expect(final).toContain('[M1-L2] Asha: Ravi, you take the payment API.');
    expect(final).toContain('Decisions: [agreed] Use Stripe for payments');
    expect(final).toContain('Build the payment API – Ravi, due 2026-11-20');
    expect(final).not.toContain('Status update number 10'); // other meetings' lines are not presented as this meeting's
    // Nothing from outside the asker's scope reaches the model.
    for (const p of prompts) expect(p.prompt).not.toMatch(/Secret acquisition|buying Acme/);

    expect(out.found).toBe(true);
    expect(out.meetings).toEqual([{ sessionId: 's1', meetingCode: 'team-weekly', title: 'Kickoff', date: '2026-11-04', n: 1 }]);
    const refs = out.sources.map((s) => s.ref);
    expect(refs).toEqual(expect.arrayContaining(['M1-L2', 'M1']));
    // A line that is not in the evidence, or a meeting that was not looked at, is never a source.
    expect(refs).not.toContain('M1-L99');
    expect(refs).not.toContain('M7');
    expect(out.sources.find((s) => s.ref === 'M1-L2')).toMatchObject({ kind: 'meeting', sessionId: 's1', line: 2, speaker: 'Asha', meetingTitle: 'Kickoff' });
  });

  it('a question about something across meetings still sees the whole history, labelled by meeting number', async () => {
    await seed();
    resolveTo = [];
    answer = { found: false, answer: "I couldn't find that in your meetings.", citations: [] };
    const out = await answerFromMeetings(ai, scope, 'Who was assigned the onboarding emails?', { now: new Date(Date.UTC(2026, 10, 29)) });
    expect(out.found).toBe(false);
    expect(out.sources).toEqual([]);
    const final = prompts.find((p) => p.prompt.includes('QUESTION:') && !p.prompt.includes('CATALOG (oldest first)'))!.prompt;
    expect(final).toContain('MEETING CATALOG');
    expect(final).toContain('#10 ·');
  });

  it('with no meetings in scope it answers nothing and does not ask the model', async () => {
    await seed();
    const out = await answerFromMeetings(ai, { meetingCodes: [], sessionIds: [] }, 'What did we decide last week?');
    expect(out).toEqual({ answer: '', found: false, sources: [], meetings: [] });
    expect(prompts).toEqual([]);
  });

  it('a resolver that names a meeting outside the catalog is ignored', async () => {
    await seed();
    resolveTo = ['M42', 'm2'];
    answer = { found: true, answer: 'x [M2]', citations: ['M2'] };
    const out = await answerFromMeetings(ai, scope, 'What happened in the second meeting?');
    expect(out.meetings.map((m) => m.n)).toEqual([2]);
  });
});
