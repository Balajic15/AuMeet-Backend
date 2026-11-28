/**
 * Run the nightly backup now (same as the worker's job):  node dist/scripts/backup-now.js
 */
import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { closeStores, connectStores } from '../db/stores.js';
import { backupBucket, backupsConfigured, pruneBackups, runBackup, s3Storage } from '../services/backup.js';

if (!backupsConfigured()) {
  console.error('Backups are not configured: set BACKUP_S3_BUCKET (or RECORDING_S3_BUCKET).');
  process.exit(2);
}
mongoose.set('strictQuery', true);
await mongoose.connect(env.MONGODB_URI);
await connectStores();
const storage = s3Storage();
const m = await runBackup(storage);
const pruned = await pruneBackups(storage, env.BACKUP_RETENTION_DAYS);
console.log(`Backup ${m.day} to bucket ${backupBucket()} in ${m.ms} ms:`);
for (const [store, s] of Object.entries(m.stores)) {
  console.log(`  ${store} (${s.database}): ${Object.entries(s.collections).map(([c, n]) => `${c}=${n}`).join(', ') || '(empty)'}`);
}
if (pruned.length) console.log(`Pruned: ${pruned.join(', ')}`);
await closeStores();
await mongoose.disconnect();
