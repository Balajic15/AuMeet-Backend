/**
 * Move existing data into the stores it now belongs to (src/db/stores.ts). Run once after configuring extra
 * clusters, with the server, worker and agent stopped:
 *
 *   node dist/scripts/migrate-stores.js                 copy + verify (the originals stay in the core database)
 *   node dist/scripts/migrate-stores.js --drop-source   ... and then delete the copied collections from core
 *
 * Safe to re-run: documents are upserted by _id, indexes are recreated, counts are compared per collection.
 * --drop-source only drops a collection whose copy has at least as many documents.
 */
import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { COLLECTION_STORE, connectStores, closeStores, storeConnection, storeUrls, type Store } from '../db/stores.js';

const BATCH = 500;

export interface MigrationReport {
  collection: string;
  store: Store;
  source: number;
  copied: number;
  target: number;
  indexes: number;
  dropped: boolean;
}

export async function migrateStores(opts: { dropSource?: boolean; log?: (m: string) => void } = {}): Promise<MigrationReport[]> {
  const log = opts.log ?? (() => {});
  const urls = storeUrls();
  const core = mongoose.connection.db!;
  const existing = new Set((await core.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));
  const report: MigrationReport[] = [];

  for (const [collection, store] of Object.entries(COLLECTION_STORE)) {
    if (!urls[store] || !existing.has(collection)) continue;
    const target = storeConnection(store).db!;
    const from = core.collection(collection);
    const to = target.collection(collection);
    const source = await from.countDocuments();

    let copied = 0;
    let batch: Array<Record<string, unknown>> = [];
    const flush = async () => {
      if (!batch.length) return;
      await to.bulkWrite(batch.map((d) => ({ replaceOne: { filter: { _id: d['_id'] }, replacement: d, upsert: true } })) as never, { ordered: false });
      copied += batch.length;
      batch = [];
    };
    for await (const doc of from.find({})) {
      batch.push(doc as Record<string, unknown>);
      if (batch.length >= BATCH) await flush();
    }
    await flush();

    let indexes = 0;
    for (const ix of await from.listIndexes().toArray()) {
      if (ix['name'] === '_id_') continue;
      const { key, name, v: _v, ns: _ns, ...options } = ix as Record<string, unknown>;
      await to.createIndex(key as never, { ...(options as object), name: name as string }).catch((err: Error) => log(`  index ${String(name)} on ${collection}: ${err.message}`));
      indexes++;
    }

    const targetCount = await to.countDocuments();
    let dropped = false;
    if (opts.dropSource && targetCount >= source) {
      await from.drop();
      dropped = true;
    }
    report.push({ collection, store, source, copied, target: targetCount, indexes, dropped });
    log(`  ${collection} → ${store}: ${source} in core, ${targetCount} in ${store}${dropped ? ' (core copy dropped)' : ''}`);
  }
  return report;
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` || process.argv[1]?.endsWith('migrate-stores.js') || process.argv[1]?.endsWith('migrate-stores.ts')) {
  const dropSource = process.argv.includes('--drop-source');
  mongoose.set('strictQuery', true);
  await mongoose.connect(env.MONGODB_URI);
  await connectStores();
  console.log(`Moving data into its stores${dropSource ? ' (dropping core copies after verification)' : ''}:`);
  const report = await migrateStores({ dropSource, log: console.log });
  const short = report.filter((r) => r.target < r.source);
  console.log(short.length ? `\nINCOMPLETE: ${short.map((r) => r.collection).join(', ')}` : `\nDone: ${report.length} collections verified.`);
  await closeStores();
  await mongoose.disconnect();
  process.exit(short.length ? 1 : 0);
}
