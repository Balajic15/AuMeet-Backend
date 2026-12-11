import { Schema, type InferSchemaType } from 'mongoose';
import { connectionFor } from '../db/stores.js';

export const CHUNK_KINDS = ['recap', 'decision', 'task', 'transcript', 'document'] as const;

/**
 * A searchable piece of a past meeting with its embedding. Built by the worker
 * (memory/process.ts) after a session ends; read by "Ask your meetings" and the agent.
 *
 * Searched in the database (memory/search.ts): words through the text index below, meaning through an Atlas Vector
 * Search index when MEMORY_VECTOR_INDEX names one (else a bounded set of the newest rows is scored in the app).
 */
const MemoryChunkSchema = new Schema(
  {
    meetingCode: { type: String, required: true, index: true },
    sessionId: { type: String, required: true, index: true },
    title: { type: String, required: true },
    startedAt: { type: Date },
    kind: { type: String, enum: CHUNK_KINDS, required: true },
    /** Id of the decision/task this chunk describes, or the first transcript line. */
    ref: { type: String },
    text: { type: String, required: true },
    embedding: { type: [Number], required: true },
  },
  { collection: 'memory_chunks', timestamps: true },
);

// Words (memory/search.ts keyword side). English stemming and stop words; other languages match exact words.
// language_override names a field nothing writes: a `language` field with a value MongoDB doesn't know can't fail inserts.
MemoryChunkSchema.index({ title: 'text', text: 'text' }, { name: 'chunks_text', weights: { title: 2, text: 1 }, default_language: 'english', language_override: 'textLanguage' });
// The most recently indexed rows in scope (memory/search.ts recentChunks): of the newest sessions, and documents.
MemoryChunkSchema.index({ sessionId: 1, createdAt: -1 });
MemoryChunkSchema.index({ kind: 1, meetingCode: 1, createdAt: -1 });

export type MemoryChunk = InferSchemaType<typeof MemoryChunkSchema>;
export const MemoryChunkModel = connectionFor('memory_chunks').model('MemoryChunk', MemoryChunkSchema);
