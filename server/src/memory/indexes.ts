import { MeetingInsightModel } from '../models/Insights.js';
import { KnowledgeModel } from '../models/Knowledge.js';
import { MemoryChunkModel } from '../models/MemoryChunk.js';
import { logger } from '../logger.js';

/*
 * Indexes the memory read paths rely on (docs/superpowers/specs/2026-12-10-memory-search-scale-design.md).
 * memory_chunks and knowledge declare theirs in their schemas; meeting_insights is written by the agent
 * (autoIndex off, agent/src/intel/store.ts creates its own), so the access-scope index is created here.
 * createIndex is idempotent and builds online: safe at every start, no data is changed.
 */
export async function ensureMemoryIndexes(): Promise<void> {
  await Promise.all([
    // accessScope(): sessions a user was recorded in, newest first – without it every question scans meeting_insights.
    MeetingInsightModel.collection.createIndex({ participantUserIds: 1, startedAt: -1 }, { name: 'participants_started' }),
    // dataVersion() (memory/cache.ts) before every question: answered from this index alone, no notes are read.
    // (startedAt too: newestSessions() in memory/search.ts sorts the scope's sessions from it.)
    MeetingInsightModel.collection.createIndex({ sessionId: 1, updatedAt: 1, cacheStamp: 1, startedAt: 1 }, { name: 'session_version' }),
    // buildLedger(): tasks, decisions and risks of any visible meeting by the question's words (memory/ledger.ts).
    MeetingInsightModel.collection.createIndex(
      { title: 'text', 'insights.actionItems.task': 'text', 'insights.decisions.statement': 'text', 'insights.risks.description': 'text' },
      { name: 'ledger_text', default_language: 'english', language_override: 'textLanguage' },
    ),
    MemoryChunkModel.createIndexes(),
    KnowledgeModel.createIndexes(),
  ]);
}

/** At start, in the background: a failure is logged, never fatal (queries still work, only slower). */
export function ensureMemoryIndexesInBackground(): void {
  ensureMemoryIndexes().catch((err) => logger.warn({ err }, 'memory indexes could not be created – searches will be slower'));
}
