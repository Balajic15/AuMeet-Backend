import { DeleteObjectsCommand, GetObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { createGunzip, createGzip } from 'node:zlib';
import { PassThrough, Readable } from 'node:stream';
import { createInterface } from 'node:readline';
import { BSON, type Db } from 'mongodb';
import { env } from '../config/env.js';
import { STORES, storeConnection, type Store } from '../db/stores.js';

/*
 * Nightly backups of every AuMeet database (each store's cluster – free Atlas clusters have no backups of their
 * own) to S3-compatible storage: one gzip'd Extended-JSON file per collection (types such as ObjectId, Date and
 * Binary survive), a manifest with counts, server-side encryption, and old days pruned. restoreBackup() reads them
 * back – by default into a separate database, never over live data unless asked.
 *
 *   backups/index.json                                   the days kept and their files
 *   backups/<YYYY-MM-DD>/manifest.json
 *   backups/<YYYY-MM-DD>/<store>/<collection>.ndjson.gz
 *
 * The index means pruning and listing never need permission to list the bucket (narrow IAM policies often
 * allow only put / get / delete under one prefix).
 */

const { EJSON } = BSON;

/** Where backups go (S3 in production; tests use an in-memory one). */
export interface BackupStorage {
  put(key: string, body: Readable | Buffer, contentType: string): Promise<void>;
  get(key: string): Promise<Readable | null>;
  list(prefix: string): Promise<string[]>;
  remove(keys: string[]): Promise<void>;
}

export const backupBucket = () => env.BACKUP_S3_BUCKET || env.RECORDING_S3_BUCKET || '';
export const backupsConfigured = () => !!backupBucket() && env.BACKUP_ENABLED;

export function s3Storage(): BackupStorage {
  const bucket = backupBucket();
  const s3 = new S3Client({
    region: env.RECORDING_S3_REGION,
    ...(env.RECORDING_S3_ENDPOINT ? { endpoint: env.RECORDING_S3_ENDPOINT, forcePathStyle: env.RECORDING_S3_FORCE_PATH_STYLE } : {}),
    ...(env.RECORDING_S3_ACCESS_KEY && env.RECORDING_S3_SECRET ? { credentials: { accessKeyId: env.RECORDING_S3_ACCESS_KEY, secretAccessKey: env.RECORDING_S3_SECRET } } : {}),
  });
  return {
    async put(key, body, contentType) {
      if (Buffer.isBuffer(body)) {
        await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: contentType, ServerSideEncryption: 'AES256' }));
        return;
      }
      await new Upload({ client: s3, params: { Bucket: bucket, Key: key, Body: body, ContentType: contentType, ServerSideEncryption: 'AES256' } }).done();
    },
    async get(key) {
      try {
        const out = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        return out.Body as Readable;
      } catch (err) {
        if ((err as { name?: string }).name === 'NoSuchKey') return null;
        throw err;
      }
    },
    async list(prefix) {
      const keys: string[] = [];
      let token: string | undefined;
      do {
        const out = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }));
        keys.push(...(out.Contents ?? []).map((o) => o.Key!).filter(Boolean));
        token = out.IsTruncated ? out.NextContinuationToken : undefined;
      } while (token);
      return keys;
    },
    async remove(keys) {
      for (let i = 0; i < keys.length; i += 1000) {
        await s3.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: keys.slice(i, i + 1000).map((Key) => ({ Key })) } }));
      }
    },
  };
}

export interface Manifest {
  createdAt: string;
  day: string;
  stores: Record<string, { database: string; collections: Record<string, number> }>;
  ms: number;
}

const prefix = () => env.BACKUP_S3_PREFIX.replace(/\/?$/, '/');

/** The distinct databases behind the stores (stores on the same cluster are backed up once, under the first). */
function databases(): Array<{ store: Store; db: Db }> {
  const seen = new Set<unknown>();
  const out: Array<{ store: Store; db: Db }> = [];
  for (const s of STORES) {
    const c = storeConnection(s);
    if (seen.has(c) || !c.db) continue;
    seen.add(c);
    out.push({ store: s, db: c.db as unknown as Db });
  }
  return out;
}

async function dumpCollection(db: Db, name: string): Promise<{ stream: Readable; count: () => number }> {
  let n = 0;
  const gz = createGzip();
  const out = new PassThrough();
  gz.pipe(out);
  void (async () => {
    try {
      for await (const doc of db.collection(name).find({}, { batchSize: 500 })) {
        n++;
        if (!gz.write(`${EJSON.stringify(doc, { relaxed: false })}\n`)) await new Promise((r) => gz.once('drain', r));
      }
      gz.end();
    } catch (err) {
      gz.destroy(err as Error);
      out.destroy(err as Error);
    }
  })();
  return { stream: out, count: () => n };
}

/** Back up every collection of every store. */
export async function runBackup(storage: BackupStorage, now = new Date()): Promise<Manifest> {
  const t = Date.now();
  const day = now.toISOString().slice(0, 10);
  const manifest: Manifest = { createdAt: now.toISOString(), day, stores: {}, ms: 0 };
  for (const { store, db } of databases()) {
    const names = (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name).filter((n) => !n.startsWith('system.'));
    manifest.stores[store] = { database: db.databaseName, collections: {} };
    for (const name of names) {
      const { stream, count } = await dumpCollection(db, name);
      await storage.put(`${prefix()}${day}/${store}/${name}.ndjson.gz`, stream, 'application/gzip');
      manifest.stores[store]!.collections[name] = count();
    }
  }
  manifest.ms = Date.now() - t;
  await storage.put(`${prefix()}${day}/manifest.json`, Buffer.from(JSON.stringify(manifest, null, 2)), 'application/json');
  const index = await readIndex(storage);
  index.days[day] = [
    `${prefix()}${day}/manifest.json`,
    ...Object.entries(manifest.stores).flatMap(([store, st]) => Object.keys(st.collections).map((c) => `${prefix()}${day}/${store}/${c}.ndjson.gz`)),
  ];
  await writeIndex(storage, index);
  return manifest;
}

interface BackupIndex {
  days: Record<string, string[]>;
}

async function readJson<T>(storage: BackupStorage, key: string): Promise<T | null> {
  const body = await storage.get(key);
  if (!body) return null;
  const chunks: Buffer[] = [];
  for await (const c of body) chunks.push(Buffer.from(c as Buffer));
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as T;
}

export async function readIndex(storage: BackupStorage): Promise<BackupIndex> {
  return (await readJson<BackupIndex>(storage, `${prefix()}index.json`).catch(() => null)) ?? { days: {} };
}

const writeIndex = (storage: BackupStorage, index: BackupIndex) => storage.put(`${prefix()}index.json`, Buffer.from(JSON.stringify(index, null, 2)), 'application/json');

/** The backup days available, oldest first. */
export async function backupDays(storage: BackupStorage): Promise<string[]> {
  return Object.keys((await readIndex(storage)).days).sort();
}

/** When the newest backup was made (null when there is none). */
export async function lastBackupAt(storage: BackupStorage): Promise<Date | null> {
  const day = (await backupDays(storage)).at(-1);
  const manifest = day ? await readManifest(storage, day) : null;
  return manifest ? new Date(manifest.createdAt) : day ? new Date(`${day}T00:00:00Z`) : null;
}

/**
 * Watchdog check: alerts when the newest backup is older than `maxHours` (backups stopped without a failed job, e.g.
 * the nightly run fell into hours the worker was switched off). Reads the backup index at most once an hour.
 */
export function backupFreshnessCheck(storage: BackupStorage, maxHours: number, clock: () => Date = () => new Date()) {
  let cached: { at: number; last: Date | null } | null = null;
  return {
    key: 'backup-age',
    subject: 'Backups are out of date',
    run: async (): Promise<string | null> => {
      const now = clock();
      if (!cached || now.getTime() - cached.at >= 60 * 60_000) cached = { at: now.getTime(), last: await lastBackupAt(storage) };
      if (!cached.last) return 'There is no backup yet.';
      const hours = Math.floor((now.getTime() - cached.last.getTime()) / 3_600_000);
      return hours > maxHours ? `The newest backup is from ${cached.last.toISOString().slice(0, 10)} (${hours} hours ago); expected one at least every ${maxHours} hours.` : null;
    },
  };
}

/** Delete backup days older than `keepDays`. */
export async function pruneBackups(storage: BackupStorage, keepDays: number, now = new Date()): Promise<string[]> {
  const cutoff = new Date(now.getTime() - keepDays * 86_400_000).toISOString().slice(0, 10);
  const index = await readIndex(storage);
  const oldDays = Object.keys(index.days).filter((d) => d < cutoff);
  const keys = oldDays.flatMap((d) => index.days[d]!);
  if (keys.length) await storage.remove(keys);
  for (const d of oldDays) delete index.days[d];
  if (oldDays.length) await writeIndex(storage, index);
  return oldDays.sort();
}

export async function readManifest(storage: BackupStorage, day: string): Promise<Manifest | null> {
  return readJson<Manifest>(storage, `${prefix()}${day}/manifest.json`);
}

/**
 * Restore a backup day. By default into `<database>_restore_<day>` next to each store's live database; with
 * `intoLive` it upserts into the live collections (by _id). Returns the number of documents per collection.
 */
export async function restoreBackup(
  storage: BackupStorage,
  day: string,
  opts: { store?: Store; collection?: string; intoLive?: boolean } = {},
): Promise<Record<string, number>> {
  const manifest = await readManifest(storage, day);
  if (!manifest) throw new Error(`No backup for ${day}`);
  const restored: Record<string, number> = {};
  for (const [store, info] of Object.entries(manifest.stores) as Array<[Store, Manifest['stores'][string]]>) {
    if (opts.store && opts.store !== store) continue;
    const live = storeConnection(store).getClient().db(info.database);
    const target = opts.intoLive ? live : storeConnection(store).getClient().db(`${info.database}_restore_${day.replace(/-/g, '')}`);
    for (const name of Object.keys(info.collections)) {
      if (opts.collection && opts.collection !== name) continue;
      const body = await storage.get(`${prefix()}${day}/${store}/${name}.ndjson.gz`);
      if (!body) continue;
      let n = 0;
      let batch: Array<Record<string, unknown>> = [];
      const flush = async () => {
        if (!batch.length) return;
        await target.collection(name).bulkWrite(batch.map((d) => ({ replaceOne: { filter: { _id: d['_id'] }, replacement: d, upsert: true } })) as never, { ordered: false });
        batch = [];
      };
      for await (const line of createInterface({ input: body.pipe(createGunzip()), crlfDelay: Infinity })) {
        if (!line.trim()) continue;
        batch.push(EJSON.parse(line, { relaxed: false }) as Record<string, unknown>);
        n++;
        if (batch.length >= 500) await flush();
      }
      await flush();
      restored[`${store}/${name}`] = n;
    }
  }
  return restored;
}
