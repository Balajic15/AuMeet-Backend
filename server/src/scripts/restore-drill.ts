/**
 * Restore drill – proves a backup can actually be restored, without touching live data:
 *   node dist/scripts/restore-drill.js [--day YYYY-MM-DD]   (default: the newest backup)
 *
 * 1. restores every store of that day into separate `<db>_restore_<day>` databases (the safe restore path),
 * 2. checks every collection: documents restored = documents in the manifest, the restored count is what the
 *    database holds, and a sample document has the same _id type as in the live collection (types survived),
 * 3. drops the restore databases again, and prints a JSON report. Exit code 0 = restorable, 1 = not.
 */
import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { closeStores, connectStores, storeConnection, type Store } from '../db/stores.js';
import { backupDays, readManifest, restoreBackup, s3Storage } from '../services/backup.js';

const i = process.argv.indexOf('--day');
const storage = s3Storage();
const t0 = Date.now();
mongoose.set('strictQuery', true);
await mongoose.connect(env.MONGODB_URI);
await connectStores();

const day = i >= 0 ? process.argv[i + 1]! : (await backupDays(storage)).sort().at(-1);
if (!day) {
  console.error('No backups found.');
  process.exit(1);
}
const manifest = await readManifest(storage, day);
if (!manifest) {
  console.error(`No manifest for ${day}.`);
  process.exit(1);
}
const problems: string[] = [];
const restoreDbs = new Map<string, { store: Store; name: string }>();
let restored: Record<string, number> = {};
try {
  restored = await restoreBackup(storage, day);
  for (const [store, info] of Object.entries(manifest.stores) as Array<[Store, (typeof manifest.stores)[string]]>) {
    const client = storeConnection(store).getClient();
    const name = `${info.database}_restore_${day.replace(/-/g, '')}`;
    restoreDbs.set(`${store}:${name}`, { store, name });
    for (const [col, expected] of Object.entries(info.collections)) {
      const got = restored[`${store}/${col}`] ?? 0;
      if (got !== expected) problems.push(`${store}/${col}: manifest ${expected}, restored ${got}`);
      const held = await client.db(name).collection(col).estimatedDocumentCount();
      if (held !== expected) problems.push(`${store}/${col}: manifest ${expected}, restore database holds ${held}`);
      const sample = await client.db(name).collection(col).findOne({}, { projection: { _id: 1 } });
      const live = await client.db(info.database).collection(col).findOne({}, { projection: { _id: 1 } });
      if (sample && live && typeof sample._id !== typeof live._id) problems.push(`${store}/${col}: _id type changed (${typeof live._id} → ${typeof sample._id})`);
      if (sample && live && sample._id?.constructor?.name !== live._id?.constructor?.name) problems.push(`${store}/${col}: _id type changed (${live._id?.constructor?.name} → ${sample._id?.constructor?.name})`);
    }
  }
} catch (err) {
  problems.push(`restore failed: ${(err as Error).message}`);
} finally {
  for (const { store, name } of restoreDbs.values()) await storeConnection(store).getClient().db(name).dropDatabase().catch((err) => problems.push(`could not drop ${name}: ${(err as Error).message}`));
}
const report = {
  at: new Date().toISOString(),
  day,
  ok: problems.length === 0,
  collections: Object.keys(restored).length,
  documents: Object.values(restored).reduce((a, b) => a + b, 0),
  ms: Date.now() - t0,
  problems,
};
console.log(JSON.stringify(report, null, 2));
await closeStores();
await mongoose.disconnect();
process.exit(report.ok ? 0 : 1);
