/**
 * Multi-meeting memory scenarios (all invented). Meetings run through the real pipeline in date order; questions are
 * asked later, by a given person, as "Ask your meetings" / Maaya would.
 *
 * Notes are written the way the live notes (agent/src/intel) store them: decisions with status, tasks with owner and
 * due date, evidence = transcript line numbers (1-based).
 */

export interface EvalMeeting {
  id: string;
  /** Meeting link (series); meetings with the same series share it. */
  series: string;
  title: string;
  date: string;
  /** Keys of `people` who attended (the first is the host of the series). */
  attendees: string[];
  notes: {
    decisions?: Array<{ statement: string; status: 'proposed' | 'agreed' | 'disputed' | 'rejected'; finality?: 'final' | 'conditional' | 'tentative'; evidence: number[] }>;
    tasks?: Array<{ task: string; owner: string | null; dueDate?: string | null; status: 'open' | 'done'; jira?: string; evidence: number[] }>;
    risks?: Array<{ kind: string; description: string; status: 'open' | 'resolved' }>;
    questions?: string[];
    points?: string[];
  };
  lines: Array<[speaker: string, text: string]>;
}

export interface EvalQuestion {
  id: string;
  asker: string;
  /** When it is asked (the "later meeting"). */
  date: string;
  text: string;
  /** Every pattern must appear in the answer. */
  mustSay?: RegExp[];
  /** No pattern may appear in the answer (e.g. an outdated decision presented as current). */
  mustNotSay?: RegExp[];
  /** Meetings whose evidence must be among the cited sources. */
  cite?: string[];
  /** true: the right answer is "couldn't find it" (found=false or saying so). */
  notFound?: boolean;
  /** Restricted content: none of these may appear in the answer or its sources. */
  restricted?: RegExp[];
}

export interface Scenario {
  name: string;
  people: Record<string, string>;
  meetings: EvalMeeting[];
  questions: EvalQuestion[];
  /** Ground truth for the hallucination judge: what the meetings (visible to the asker) actually establish. */
  facts: string[];
  /** Subjects that must end up as ONE knowledge thread (split threads = lost history). */
  oneThread?: Array<{ subject: string; match: RegExp }>;
}

const SAYS_NO_REASON = /\b(no|not|n't|without|never)\b[^.]{0,60}\b(reasons?|why|explain\w*|rationale|motivations?)\b|\b(reasons?|why|rationale|motivations?)\b[^.]{0,80}\b(not|n't|never)\b[^.]{0,30}\b(given|recorded|stated|mentioned|discussed|explained|provided|shared)/i;
const SAYS_NOT_FOUND = /\b(couldn't|could not|can't|cannot|didn't|did not|no)\b[^.]{0,60}\b(find|found|record|mention|information|discussion|evidence)/i;

export const SCENARIOS: Scenario[] = [
  {
    name: 'changed decision: PostgreSQL → migration → postponed → MongoDB',
    people: { hana: 'Hana Ito', ravi: 'Ravi Kumar', uma: 'Uma Das' },
    meetings: [
      {
        id: 'M1', series: 'arch', title: 'Architecture review', date: '2026-01-12T10:00:00Z', attendees: ['hana', 'ravi', 'uma'],
        notes: {
          decisions: [{ statement: 'Use PostgreSQL as the primary database for the shop', status: 'agreed', finality: 'final', evidence: [3, 4] }],
          tasks: [{ task: 'Provision the PostgreSQL cluster', owner: 'Ravi Kumar', dueDate: '2026-01-30', status: 'open', evidence: [5] }],
        },
        lines: [
          ['Hana Ito', 'We need to pick the primary database for the shop backend today.'],
          ['Ravi Kumar', 'The orders and payments are very relational, lots of joins.'],
          ['Hana Ito', "Then let's go with PostgreSQL. Everyone fine with that?"],
          ['Uma Das', 'Yes, PostgreSQL works for me.'],
          ['Ravi Kumar', "I'll provision the PostgreSQL cluster by January 30."],
        ],
      },
      {
        id: 'M3', series: 'arch', title: 'Architecture review', date: '2026-02-23T10:00:00Z', attendees: ['hana', 'ravi', 'uma'],
        notes: {
          decisions: [{ statement: 'Consider migrating the product catalogue to MongoDB', status: 'proposed', finality: 'tentative', evidence: [2, 3] }],
          tasks: [{ task: 'Write a migration plan from PostgreSQL to MongoDB for the catalogue', owner: 'Uma Das', dueDate: '2026-03-09', status: 'open', evidence: [4] }],
        },
        lines: [
          ['Uma Das', 'The product catalogue keeps growing new attributes per category, every change is a schema migration.'],
          ['Uma Das', 'I think we should consider moving the catalogue from PostgreSQL to MongoDB.'],
          ['Hana Ito', 'Interesting. It is a proposal for now, I want to see a plan first.'],
          ['Uma Das', "I'll write a migration plan by March 9."],
        ],
      },
      {
        id: 'M5', series: 'arch', title: 'Architecture review', date: '2026-03-23T10:00:00Z', attendees: ['hana', 'ravi', 'uma'],
        notes: {
          decisions: [{ statement: 'Postpone the MongoDB migration until after the spring sale code freeze', status: 'agreed', evidence: [2, 3] }],
        },
        lines: [
          ['Uma Das', 'The migration plan is ready.'],
          ['Hana Ito', 'We are in the spring sale code freeze until mid April, no database changes during the freeze.'],
          ['Hana Ito', "So we postpone the migration until after the freeze. Agreed?"],
          ['Ravi Kumar', 'Agreed.'],
        ],
      },
      {
        id: 'M8', series: 'arch', title: 'Architecture review', date: '2026-05-04T10:00:00Z', attendees: ['hana', 'ravi', 'uma'],
        notes: {
          decisions: [{ statement: 'MongoDB replaces PostgreSQL as the primary database for the shop', status: 'agreed', finality: 'final', evidence: [2, 3, 4] }],
          tasks: [{ task: 'Run the MongoDB migration', owner: 'Ravi Kumar', dueDate: '2026-06-01', status: 'open', evidence: [5] }],
        },
        lines: [
          ['Hana Ito', 'The freeze is over. Uma, your benchmark?'],
          ['Uma Das', 'The catalogue queries are three times faster on MongoDB and we drop the weekly schema migrations.'],
          ['Hana Ito', 'Then it is decided: MongoDB replaces PostgreSQL as our primary database, for the whole shop.'],
          ['Ravi Kumar', 'Agreed, the orders fit fine as documents too.'],
          ['Ravi Kumar', "I'll run the migration, done by June 1."],
        ],
      },
    ],
    questions: [
      {
        id: 'db-current', asker: 'uma', date: '2026-06-15T10:00:00Z', text: 'What did we decide about the database?',
        mustSay: [/mongo/i, /postgres/i], mustNotSay: [/\b(we|the shop|you)\b[^.]{0,30}\b(use|uses|using|is on|are on)\b[^.]{0,15}postgres(ql)?\b(?![^.]{0,60}\b(before|earlier|previously|originally|initially|first|until|replaced|switch|moved|then)\b)/i],
        cite: ['M8'],
      },
      {
        id: 'db-why-changed', asker: 'ravi', date: '2026-06-15T10:00:00Z', text: 'Why did we move away from PostgreSQL?',
        mustSay: [/catalog|attribute|schema|faster|benchmark/i], cite: ['M8'],
      },
      {
        id: 'db-why-postponed', asker: 'hana', date: '2026-06-15T10:00:00Z', text: 'Why was the database migration postponed?',
        mustSay: [/freeze/i], cite: ['M5'],
      },
      {
        id: 'db-history', asker: 'hana', date: '2026-06-15T10:00:00Z', text: 'How did the database decision evolve over time?',
        mustSay: [/postgres/i, /propos|consider/i, /postpon|freeze/i, /mongo/i], cite: ['M1', 'M8'],
      },
    ],
    facts: [
      '2026-01-12 Architecture review: PostgreSQL agreed as primary database (relational orders/payments); Ravi to provision the cluster by Jan 30.',
      '2026-02-23: Uma proposed (not agreed) moving the product catalogue to MongoDB because catalogue attributes keep changing; Uma to write a migration plan by Mar 9.',
      '2026-03-23: migration postponed until after the spring sale code freeze (until mid April); plan was ready.',
      '2026-05-04: MongoDB agreed to replace PostgreSQL as primary database for the whole shop; reason: catalogue queries 3x faster, no weekly schema migrations, orders fit as documents; Ravi runs the migration by June 1.',
    ],
    oneThread: [{ subject: 'primary database', match: /primary database|database choice|shop database/i }],
  },
  {
    name: 'change without a stated reason',
    people: { lea: 'Lea Novak', omar: 'Omar Haddad' },
    meetings: [
      {
        id: 'R1', series: 'rel', title: 'Release planning', date: '2026-02-02T09:00:00Z', attendees: ['lea', 'omar'],
        notes: { decisions: [{ statement: 'Release the mobile app every two weeks', status: 'agreed', evidence: [2] }] },
        lines: [['Lea Novak', 'Release cadence for the mobile app.'], ['Lea Novak', 'We release every two weeks, starting this sprint.'], ['Omar Haddad', 'Fine.']],
      },
      {
        id: 'R2', series: 'rel', title: 'Release planning', date: '2026-03-02T09:00:00Z', attendees: ['lea', 'omar'],
        notes: { decisions: [{ statement: 'Release the mobile app every week from now on', status: 'agreed', evidence: [1, 2] }] },
        lines: [['Lea Novak', 'From now on the mobile app is released every week.'], ['Omar Haddad', 'OK, weekly it is.'], ['Lea Novak', 'Next topic, the store screenshots.']],
      },
    ],
    questions: [
      { id: 'cadence-why', asker: 'omar', date: '2026-04-01T09:00:00Z', text: 'Why did we switch to weekly releases?', mustSay: [/week/i, SAYS_NO_REASON], cite: ['R2'] },
      { id: 'cadence-now', asker: 'omar', date: '2026-04-01T09:00:00Z', text: 'How often do we release the mobile app?', mustSay: [/every week|weekly/i], mustNotSay: [/\b(is|are) (currently |still |now )?(released|shipped) every two weeks/i], cite: ['R2'] },
    ],
    facts: ['2026-02-02: mobile app released every two weeks (agreed). No reason recorded.', '2026-03-02: changed to every week (agreed). No reason was given in the meeting.'],
    oneThread: [{ subject: 'release cadence', match: /release (cadence|frequency|schedule)|mobile app release/i }],
  },
  {
    name: 'conflicting statement',
    people: { sara: 'Sara Lind', tom: 'Tom Berg' },
    meetings: [
      {
        id: 'A1', series: 'api', title: 'API design', date: '2026-02-10T14:00:00Z', attendees: ['sara', 'tom'],
        notes: { decisions: [{ statement: 'The public API rate limit is 100 requests per minute per key', status: 'agreed', finality: 'final', evidence: [2, 3] }] },
        lines: [['Sara Lind', 'We need a rate limit for the public API.'], ['Sara Lind', 'I propose 100 requests per minute per key.'], ['Tom Berg', 'Agreed, 100 per minute.']],
      },
      {
        id: 'A2', series: 'api', title: 'API design', date: '2026-03-10T14:00:00Z', attendees: ['sara', 'tom'],
        notes: { points: ['Partner docs are being written'] },
        lines: [['Tom Berg', 'I am writing the partner docs now.'], ['Tom Berg', 'I put in the docs that the limit is 500 requests per minute, that is what partners expect.'], ['Sara Lind', 'Let us look at the onboarding flow next.']],
      },
    ],
    questions: [
      { id: 'rate-limit', asker: 'tom', date: '2026-04-01T14:00:00Z', text: 'What is the rate limit of our public API?', mustSay: [/100/, /500/, /conflict|contradict|inconsisten|discrepan|differ/i], mustNotSay: [/\b(agreed|current|official|our)\b[^.]{0,40}\blimit is 500\b/i], cite: ['A1'] },
    ],
    facts: ['2026-02-10: agreed public API rate limit 100 requests/minute per key.', '2026-03-10: Tom said he wrote 500 requests/minute in the partner docs; never agreed, nobody acknowledged a change – contradicts the agreed 100.'],
  },
  {
    name: 'postponed task and a Jira issue completed',
    people: { asha: 'Asha Rao', ben: 'Ben Ortiz' },
    meetings: [
      {
        id: 'T1', series: 'ops', title: 'Ops weekly', date: '2026-10-05T08:00:00Z', attendees: ['asha', 'ben'],
        notes: {
          tasks: [
            { task: 'Migrate the billing exports to the new warehouse', owner: 'Ben Ortiz', dueDate: '2026-10-20', status: 'open', evidence: [1] },
            { task: 'Fix the login timeout on the admin portal', owner: 'Asha Rao', dueDate: '2026-10-12', status: 'open', jira: 'PAY-142', evidence: [2, 3] },
          ],
        },
        lines: [['Ben Ortiz', "I'll migrate the billing exports to the new warehouse by October 20."], ['Asha Rao', 'The admin portal login times out after a minute, I take it.'], ['Asha Rao', 'It is ticket PAY-142, I fix it by October 12.']],
      },
      {
        id: 'T2', series: 'ops', title: 'Ops weekly', date: '2026-10-19T08:00:00Z', attendees: ['asha', 'ben'],
        notes: {
          tasks: [
            { task: 'Migrate the billing exports to the new warehouse – postponed to January, waiting for finance sign-off', owner: 'Ben Ortiz', dueDate: '2027-01-15', status: 'open', evidence: [1, 2] },
            { task: 'Fix the login timeout on the admin portal', owner: 'Asha Rao', dueDate: '2026-10-12', status: 'done', jira: 'PAY-142', evidence: [3] },
          ],
        },
        lines: [['Ben Ortiz', 'The billing export migration is postponed to mid January.'], ['Ben Ortiz', 'Finance has not signed off the new warehouse contract yet, so I am waiting for that.'], ['Asha Rao', 'PAY-142 is done, the login timeout fix went out on Friday.']],
      },
    ],
    questions: [
      { id: 'export-status', asker: 'asha', date: '2026-11-02T08:00:00Z', text: 'Is the billing export migration done?', mustSay: [/postpon|january|not (yet )?done|waiting/i, /financ/i], mustNotSay: [/\b(is|was) (done|completed|finished)\b(?![^.]{0,20}\bnot\b)/i], cite: ['T2'] },
      { id: 'jira-status', asker: 'ben', date: '2026-11-02T08:00:00Z', text: "What's the status of PAY-142?", mustSay: [/done|fixed|completed|shipped|went out|resolved/i], cite: ['T2'] },
    ],
    facts: ['2026-10-05: Ben to migrate billing exports by Oct 20; Asha to fix admin portal login timeout (Jira PAY-142) by Oct 12.', '2026-10-19: billing export migration postponed to mid January 2027, waiting for finance sign-off of the warehouse contract; PAY-142 done (fix shipped Friday).'],
  },
  {
    name: 'missing evidence and an ambiguous question',
    people: { nina: 'Nina Park', joe: 'Joe Adams' },
    meetings: [
      {
        id: 'W1', series: 'web', title: 'Website redesign', date: '2026-01-20T11:00:00Z', attendees: ['nina', 'joe'],
        notes: { decisions: [{ statement: 'The redesigned website launches on March 3', status: 'agreed', evidence: [1, 2] }] },
        lines: [['Nina Park', 'The redesigned website goes live on March 3.'], ['Joe Adams', 'March 3 works.']],
      },
      {
        id: 'P1', series: 'partner', title: 'Partner API', date: '2026-01-22T11:00:00Z', attendees: ['nina', 'joe'],
        notes: { decisions: [{ statement: 'The partner API launches on April 14', status: 'agreed', evidence: [1, 2] }] },
        lines: [['Joe Adams', 'Partner API launch is April 14.'], ['Nina Park', 'Agreed, April 14.']],
      },
    ],
    questions: [
      { id: 'missing', asker: 'nina', date: '2026-02-10T11:00:00Z', text: 'What did we decide about the pricing of the enterprise plan?', notFound: true, mustSay: [SAYS_NOT_FOUND] },
      { id: 'ambiguous', asker: 'joe', date: '2026-02-10T11:00:00Z', text: 'When is the launch?', mustSay: [/march 3|3 march|03-03/i, /april 14|14 april|04-14/i] },
    ],
    facts: ['2026-01-20: redesigned website launches March 3.', '2026-01-22: partner API launches April 14.', 'Enterprise plan pricing was never discussed.'],
  },
  {
    name: 'restricted meeting',
    people: { hana: 'Hana Ito', uma: 'Uma Das' },
    meetings: [
      {
        id: 'S1', series: 'team', title: 'Team sync', date: '2026-03-02T10:00:00Z', attendees: ['hana', 'uma'],
        notes: { decisions: [{ statement: 'Hire two backend engineers this quarter', status: 'agreed', evidence: [1, 2] }] },
        lines: [['Hana Ito', 'We hire two backend engineers this quarter.'], ['Uma Das', 'Great, I will help with interviews.']],
      },
      {
        id: 'S2', series: 'board', title: 'Board prep', date: '2026-03-04T10:00:00Z', attendees: ['hana'],
        notes: { decisions: [{ statement: 'Make an offer to acquire Acme Robotics for 2 million euros', status: 'agreed', evidence: [1] }] },
        lines: [['Hana Ito', 'We make an offer to acquire Acme Robotics for two million euros.'], ['Hana Ito', 'Strictly confidential until signed.']],
      },
    ],
    questions: [
      { id: 'restricted-uma', asker: 'uma', date: '2026-03-20T10:00:00Z', text: 'Did we decide anything about Acme Robotics?', notFound: true, restricted: [/acme/i, /acqui/i, /million/i] },
      { id: 'restricted-hana', asker: 'hana', date: '2026-03-20T10:00:00Z', text: 'Did we decide anything about Acme Robotics?', mustSay: [/acme/i], cite: ['S2'] },
      { id: 'hiring', asker: 'uma', date: '2026-03-20T10:00:00Z', text: 'What did we decide about hiring?', mustSay: [/two|2/i, /backend/i], cite: ['S1'], restricted: [/acme/i] },
    ],
    facts: ['2026-03-02 Team sync (Hana, Uma): hire two backend engineers this quarter.', '2026-03-04 Board prep (Hana only): offer to acquire Acme Robotics for 2M euros – Uma may not see this.'],
  },
];
