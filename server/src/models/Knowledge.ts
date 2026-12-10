import { Schema, type InferSchemaType } from 'mongoose';
import { connectionFor } from '../db/stores.js';

/*
 * Organisational memory as connected, versioned knowledge. One document = one VERSION of a piece of knowledge
 * (a decision, a commitment, a project update, a dependency or an issue) as one meeting stated it. Versions of
 * the same thing share a `threadId`: "we'll use Postgres" (March) → "we're moving to Mongo" (May) is one thread
 * with two versions.
 *
 * Access is per version: a version is visible exactly to the people who may see its source session. "What is
 * currently valid" and "what changed" are computed per viewer from the versions they may see (memory/knowledge.ts),
 * so a meeting someone was not in never shapes what they are told – not even that something changed.
 */

/** explanation = how something works as someone explained it (architecture, a concept, a process, a root cause). */
export const KNOWLEDGE_KINDS = ['decision', 'commitment', 'update', 'dependency', 'issue', 'explanation'] as const;
export type KnowledgeKind = (typeof KNOWLEDGE_KINDS)[number];

/** decision: agreed/proposed/disputed/rejected/reversed · commitment: open/done/blocked/postponed/dropped ·
 *  dependency: waiting/resolved · issue: open/resolved · update / explanation: current. Plus "outdated" (marked by a person). */
export const KNOWLEDGE_STATES = [
  'agreed', 'proposed', 'disputed', 'rejected', 'reversed',
  'open', 'done', 'blocked', 'postponed', 'dropped',
  'waiting', 'resolved', 'current', 'outdated',
] as const;

/** How this version relates to the one before it (as the consolidating model judged it). */
export const KNOWLEDGE_CHANGES = ['new', 'confirmed', 'changed', 'reversed', 'progressed', 'completed', 'conflicts'] as const;
/** How it was said: outright, as a tentative idea, or only implied by the discussion. */
export const KNOWLEDGE_CERTAINTIES = ['explicit', 'tentative', 'implied'] as const;
export type KnowledgeCertainty = (typeof KNOWLEDGE_CERTAINTIES)[number];

const EvidenceSchema = new Schema(
  {
    seq: { type: Number, required: true },
    speaker: { type: String, default: '' },
    quote: { type: String, required: true },
    at: { type: Date, default: null },
  },
  { _id: false },
);

const KnowledgeSchema = new Schema(
  {
    threadId: { type: String, required: true, index: true },
    kind: { type: String, enum: KNOWLEDGE_KINDS, required: true },
    /** Project / product / workstream this belongs to ("" when none was apparent). */
    project: { type: String, default: '' },
    projectKey: { type: String, default: '', index: true },
    /** Short, stable subject ("Primary database", "Pricing page launch"). */
    title: { type: String, required: true },
    /** What this source said, on its own terms. */
    statement: { type: String, required: true },
    state: { type: String, enum: KNOWLEDGE_STATES, required: true },
    change: { type: String, enum: KNOWLEDGE_CHANGES, default: 'new' },
    /** For changes and conflicts: what is different, in this source's words. */
    changeNote: { type: String, default: '' },
    /**
     * Why, as someone in this source said it ("" = recorded, and no reason was given). Absent on versions stored before
     * reasons were recorded: unknown, not "none given". Kept only together with the lines it rests on.
     */
    reason: { type: String, default: undefined },
    reasonEvidence: { type: [EvidenceSchema], default: undefined },
    /** How it was said (absent on versions stored before this was recorded: unknown). */
    certainty: { type: String, enum: KNOWLEDGE_CERTAINTIES, default: undefined },
    /** The work item in a project tool this is about (Jira …) – copied from the meeting notes, never from the model. */
    issue: {
      type: new Schema(
        {
          provider: { type: String, required: true },
          key: { type: String, required: true },
          url: { type: String, default: '' },
          /** When the tool's status was last read (memory/execution.ts). */
          checkedAt: { type: Date, default: null },
        },
        { _id: false },
      ),
      default: undefined,
    },
    owner: { type: String, default: null },
    ownerUserId: { type: String, default: null },
    people: { type: [String], default: [] },
    dueDate: { type: String, default: null },
    /** Threads this one depends on (blocked by / waits for). */
    dependsOn: { type: [String], default: [] },
    source: {
      sessionId: { type: String, required: true, index: true },
      meetingCode: { type: String, required: true, index: true },
      meetingTitle: { type: String, default: '' },
      date: { type: Date, required: true },
      evidence: { type: [EvidenceSchema], default: [] },
      /** The insights item this came from (decision/task/risk id), when there is one. */
      itemId: { type: String, default: null },
    },
    /**
     * 'meeting' = consolidated from a session; 'person' = someone marked it (outdated / still valid / done);
     * 'tool' = the project tool reported a status (memory/execution.ts).
     */
    origin: { type: String, enum: ['meeting', 'person', 'tool'], default: 'meeting' },
    markedBy: { type: String, default: null },
    /** For a person's mark: the version they saw. It only counts for viewers whose latest version is that one. */
    basedOn: { type: String, default: null },
    validFrom: { type: Date, required: true, index: true },
    /** After this, the knowledge should be re-confirmed (stored AI settings per kind). */
    reviewAfter: { type: Date, default: null },
    embedding: { type: [Number], default: [] },
    /** Hidden by the meeting's host (wrong or not to be kept): left out everywhere, kept for restoring. */
    hidden: {
      type: new Schema({ at: { type: Date, required: true }, by: { type: String, required: true }, reason: { type: String, default: '' } }, { _id: false }),
      default: undefined,
    },
  },
  { collection: 'knowledge', timestamps: true },
);
KnowledgeSchema.index({ 'source.sessionId': 1, origin: 1 });
KnowledgeSchema.index({ 'issue.key': 1 }, { sparse: true });
KnowledgeSchema.index({ threadId: 1, validFrom: 1 });
// Retrieval (memory/knowledge.ts relatedThreads): words, and the newest versions of the sessions in scope.
KnowledgeSchema.index({ title: 'text', statement: 'text', project: 'text' }, { name: 'knowledge_text', weights: { title: 3, project: 2, statement: 1 }, default_language: 'english', language_override: 'textLanguage' });
// (updatedAt last: the cache's data version – memory/cache.ts dataVersion – is answered from this index alone.)
KnowledgeSchema.index({ 'source.sessionId': 1, validFrom: -1, updatedAt: 1 });

export type Knowledge = InferSchemaType<typeof KnowledgeSchema> & { _id: unknown };
export const KnowledgeModel = connectionFor('knowledge').model('Knowledge', KnowledgeSchema);
