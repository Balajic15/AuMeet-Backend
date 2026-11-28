/**
 * Restore a nightly backup (services/backup.ts).
 *
 *   node dist/scripts/restore-backup.js --list
 *   node dist/scripts/restore-backup.js --day 2026-11-28                       into <db>_restore_20261128 (safe)
 *   node dist/scripts/restore-backup.js --day 2026-11-28 --store memory --collection knowledge
 *   node dist/scripts/restore-backup.js --day 2026-11-28 --into-live --yes     upsert into the live databases
 */
import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { closeStores, connectStores, STORES, type Store } from '../db/stores.js';
import { readManifest, restoreBackup, s3Storage } from '../services/backup.js';

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const flag = (name: string) => process.argv.includes(`--${name}`);

const storage = s3Storage();
if (flag('list')) {
  const days = [...new Set((await storage.list(env.BACKUP_S3_PREFIX)).map((k) => k.slice(env.BACKUP_S3_PREFIX.replace(/\/?$/, '/').length, -0).slice(0, 10)).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)))].sort();
  for (const d of days) {
    const m = await readManifest(storage, d);
    const docs = m ? Object.values(m.stores).reduce((a, s) => a + Object.values(s.collections).reduce((x, y) => x + y, 0), 0) : 0;
    console.log(`${d}  ${m ? `${docs} documents in ${Object.keys(m.stores).join(', ')}` : '(no manifest)'}`);
  }
  process.exit(0);
}

const day = arg('day');
if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) {
  console.error('Usage: --day YYYY-MM-DD [--store core|conversation|memory|files] [--collection name] [--into-live --yes] | --list');
  process.exit(2);
}
const store = arg('store') as Store | undefined;
if (store && !(STORES as readonly string[]).includes(store)) {
  console.error(`Unknown store ${store}`);
  process.exit(2);
}
const intoLive = flag('into-live');
if (intoLive && !flag('yes')) {
  console.error('--into-live overwrites documents in the live databases (by _id). Add --yes to confirm.');
  process.exit(2);
}

mongoose.set('strictQuery', true);
await mongoose.connect(env.MONGODB_URI);
await connectStores();
const restored = await restoreBackup(storage, day, { store, collection: arg('collection'), intoLive });
for (const [k, n] of Object.entries(restored)) console.log(`  ${k}: ${n}`);
console.log(intoLive ? 'Restored into the live databases.' : `Restored into *_restore_${day.replace(/-/g, '')} databases next to the live ones.`);
await closeStores();
await mongoose.disconnect();
