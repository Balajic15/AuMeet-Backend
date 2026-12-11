/*
 * Atlas Vector Search indexes for memory retrieval (docs/superpowers/specs/2026-12-10-memory-search-scale-design.md).
 *
 *   npm run memory:search-indexes              print the definitions and what exists (changes nothing)
 *   npm run memory:search-indexes -- --create  create the missing ones on the memory store's cluster
 *
 * Then set MEMORY_VECTOR_INDEX=memory_chunks_vectors and KNOWLEDGE_VECTOR_INDEX=knowledge_vectors in server/.env
 * (both server and worker) once Atlas reports them READY. Until then – or on a database without Atlas Search – the
 * search uses its bounded in-app fallback. An index created under an older definition (filter on meetingCode only)
 * makes the new queries fail over to that fallback: drop and recreate it, or create these names and switch the env.
 * Free (M0) clusters allow 3 search indexes in total; these are 2.
 */
import { env } from '../config/env.js';
import { connectDb, disconnectDb } from '../db.js';
import { KnowledgeModel } from '../models/Knowledge.js';
import { MemoryChunkModel } from '../models/MemoryChunk.js';

export const SEARCH_INDEXES = [
  {
    model: MemoryChunkModel,
    name: 'memory_chunks_vectors',
    env: 'MEMORY_VECTOR_INDEX',
    definition: {
      fields: [
        { type: 'vector', path: 'embedding', numDimensions: 768, similarity: 'cosine' },
        { type: 'filter', path: 'sessionId' },
        { type: 'filter', path: 'meetingCode' },
        { type: 'filter', path: 'kind' },
      ],
    },
  },
  {
    model: KnowledgeModel,
    name: 'knowledge_vectors',
    env: 'KNOWLEDGE_VECTOR_INDEX',
    definition: {
      fields: [
        { type: 'vector', path: 'embedding', numDimensions: 768, similarity: 'cosine' },
        { type: 'filter', path: 'source.sessionId' },
      ],
    },
  },
] as const;

if (process.argv[1]?.endsWith('search-indexes.ts') || process.argv[1]?.endsWith('search-indexes.js')) {
  const create = process.argv.includes('--create');
  await connectDb(env.MONGODB_URI);
  try {
    for (const ix of SEARCH_INDEXES) {
      const collection = ix.model.collection;
      console.log(`\n${collection.collectionName} – ${ix.name} (set ${ix.env}=${ix.name})`);
      console.log(JSON.stringify(ix.definition, null, 2));
      let existing: Array<{ name: string; status?: string; latestDefinition?: unknown }> = [];
      try {
        existing = (await collection.listSearchIndexes().toArray()) as typeof existing;
      } catch (err) {
        console.log(`  cannot list search indexes here (${(err as Error).message}) – not an Atlas cluster?`);
        continue;
      }
      for (const e of existing) console.log(`  exists: ${e.name} (${e.status ?? '?'})`);
      if (existing.some((e) => e.name === ix.name)) continue;
      if (!create) {
        console.log('  missing – run with --create to create it');
        continue;
      }
      await collection.createSearchIndex({ name: ix.name, type: 'vectorSearch', definition: ix.definition });
      console.log('  created – building; Atlas shows it READY when done');
    }
  } finally {
    await disconnectDb();
  }
}
