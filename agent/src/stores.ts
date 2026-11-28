import { MongoClient, type Db } from 'mongodb';

/*
 * AuMeet's data is split across MongoDB clusters by purpose (see server/src/db/stores.ts – keep the two maps
 * identical; the server's tests/stores.test.ts compares them). The agent gets ONE `Db` whose `collection(name)`
 * returns that collection from the cluster that holds it, so the rest of the agent code is unchanged.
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

export function dbNameOf(url: string, env: NodeJS.ProcessEnv = process.env): string {
  try {
    const path = new URL(url.replace(/^mongodb(\+srv)?:/, 'http:')).pathname.replace(/^\//, '');
    if (path) return decodeURIComponent(path);
  } catch {
    /* fall through */
  }
  return env['MONGODB_STORE_DB_NAME']?.trim() || 'aumeet';
}

/** A Db that routes each collection to its store's database (everything else behaves like the core Db). */
export function routedDb(core: Db, stores: Partial<Record<Store, Db>>): Db {
  return new Proxy(core, {
    get(target, prop, receiver) {
      if (prop === 'collection') {
        return (name: string, options?: unknown) => (stores[storeOf(name)] ?? target).collection(name, options as never);
      }
      const v = Reflect.get(target, prop, receiver);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}

/** Connect the core database and every configured store; one client per distinct cluster. */
export async function connectStores(coreUri: string, env: NodeJS.ProcessEnv = process.env): Promise<{ db: Db; close: () => Promise<void> }> {
  const clients = new Map<string, MongoClient>();
  const open = async (uri: string) => {
    if (!clients.has(uri)) {
      const c = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
      clients.set(uri, c);
      await c.connect();
    }
    return clients.get(uri)!;
  };
  const core = (await open(coreUri)).db();
  const urls = storeUrls({ ...env, MONGODB_URI: coreUri });
  const stores: Partial<Record<Store, Db>> = {};
  await Promise.all(
    STORES.filter((s) => s !== 'core' && urls[s]).map(async (s) => {
      stores[s] = (await open(urls[s]!)).db(dbNameOf(urls[s]!, env));
    }),
  );
  return { db: routedDb(core, stores), close: async () => void (await Promise.all([...clients.values()].map((c) => c.close()))) };
}
