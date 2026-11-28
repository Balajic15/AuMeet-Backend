import mongoose, { type Connection } from 'mongoose';

/*
 * AuMeet's own data is split across several MongoDB clusters by PURPOSE ("stores"), so one cluster's size limit,
 * load or outage does not hold everything:
 *
 *   core          accounts, meetings, settings, integrations, audit, follow-through, Jira drafts   MONGODB_URI
 *   conversation  transcripts, live notes (meeting_insights), recordings                          MONGODB_URL_2
 *   memory        search index (memory_chunks), knowledge, meeting documents, synced records       MONGODB_URL_3
 *   files         Jira attachments (binary), AI usage logs                                          MONGODB_URL_4
 *
 * Override with MONGODB_STORES="conversation:2,memory:3,files:4" (store:URL number; 1 = MONGODB_URI). A store
 * without a URL lives in the core database, so a single-cluster setup keeps working unchanged. Every piece of
 * code reaches a collection through its store (models below, `col()` for raw access) – "the AI gets it from
 * that database". Kept in sync with agent/src/stores.ts (tests/stores.test.ts checks).
 */

export const STORES = ['core', 'conversation', 'memory', 'files'] as const;
export type Store = (typeof STORES)[number];

/** Which store holds each collection. Anything not listed is core. */
export const COLLECTION_STORE: Readonly<Record<string, Store>> = {
  transcripts: 'conversation',
  meeting_insights: 'conversation',
  recordings: 'conversation',
  memory_chunks: 'memory',
  knowledge: 'memory',
  meeting_documents: 'memory',
  external_records: 'memory',
  issue_attachments: 'files',
  ai_usage: 'files',
};

export const storeOf = (collection: string): Store => COLLECTION_STORE[collection] ?? 'core';

const DEFAULT_URL_INDEX: Record<Exclude<Store, 'core'>, number> = { conversation: 2, memory: 3, files: 4 };

/** The URL each store uses (null = the core database). Exported for tests and the migration script. */
export function storeUrls(env: NodeJS.ProcessEnv = process.env): Record<Store, string | null> {
  const index: Record<string, number> = { ...DEFAULT_URL_INDEX };
  for (const part of (env['MONGODB_STORES'] ?? '').split(',')) {
    const [store, n] = part.split(':').map((x) => x.trim());
    if (store && n && (STORES as readonly string[]).includes(store) && /^\d+$/.test(n)) index[store] = Number(n);
  }
  const primary = env['MONGODB_URI'] ?? '';
  const url = (n: number) => (n === 1 ? primary : env[`MONGODB_URL_${n}`]?.trim() || '');
  const out = { core: null } as Record<Store, string | null>;
  for (const s of STORES.filter((x): x is Exclude<Store, 'core'> => x !== 'core')) {
    const u = url(index[s] ?? 0);
    out[s] = u && u !== primary ? u : null;
  }
  return out;
}

/** Database name for a store URL: the one in its path, else MONGODB_STORE_DB_NAME (default "aumeet"). */
export function dbNameOf(url: string, env: NodeJS.ProcessEnv = process.env): string {
  try {
    const path = new URL(url.replace(/^mongodb(\+srv)?:/, 'http:')).pathname.replace(/^\//, '');
    if (path) return decodeURIComponent(path);
  } catch {
    /* fall through */
  }
  return env['MONGODB_STORE_DB_NAME']?.trim() || 'aumeet';
}

// One connection per distinct URL (two stores on the same cluster share it). Created unopened at import time so
// models can bind to them; they buffer commands until connectStores() opens them.
const urls = storeUrls();
const byUrl = new Map<string, Connection>();
const connections: Record<Store, Connection> = { core: mongoose.connection } as Record<Store, Connection>;
for (const s of STORES) {
  if (s === 'core') continue;
  const u = urls[s];
  if (!u) {
    connections[s] = mongoose.connection;
    continue;
  }
  if (!byUrl.has(u)) byUrl.set(u, mongoose.createConnection());
  connections[s] = byUrl.get(u)!;
}

/** The mongoose connection a collection lives on. Models: `connectionFor('transcripts').model(...)`. */
export const connectionFor = (collection: string): Connection => connections[storeOf(collection)];
export const storeConnection = (store: Store): Connection => connections[store];

/** Raw collection access through its store. */
export const col = <T extends mongoose.mongo.BSON.Document = mongoose.mongo.BSON.Document>(name: string) => connectionFor(name).collection<T>(name);

/** Open the extra store connections (the core one is opened by mongoose.connect). */
export async function connectStores(): Promise<Array<{ store: Store; database: string; host: string }>> {
  const opened: Array<{ store: Store; database: string; host: string }> = [];
  await Promise.all(
    [...byUrl.entries()].map(async ([url, conn]) => {
      if (conn.readyState === 1) return;
      await conn.openUri(url, { dbName: dbNameOf(url), serverSelectionTimeoutMS: 10_000 });
    }),
  );
  for (const s of STORES) {
    const c = connections[s];
    opened.push({ store: s, database: c.name, host: c.host ?? '' });
  }
  return opened;
}

export async function closeStores(): Promise<void> {
  await Promise.all([...byUrl.values()].map((c) => c.close().catch(() => {})));
}

/** Per-store readiness (no hosts or names: this is shown by /api/health). */
export function storeHealth(): Record<Store, boolean> {
  return Object.fromEntries(STORES.map((s) => [s, connections[s].readyState === 1])) as Record<Store, boolean>;
}

/** True when at least one store has its own cluster. */
export const isSplit = () => byUrl.size > 0;
