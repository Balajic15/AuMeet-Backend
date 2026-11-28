import { createHash } from 'node:crypto';
import { promises as dns } from 'node:dns';
import { isIP } from 'node:net';
import { MongoClient, type Document } from 'mongodb';
import { z } from 'zod';
import type { AiClient } from '../ai/gemini.js';
import { fence, UNTRUSTED_RULES } from '../ai/untrusted.js';
import { env } from '../config/env.js';
import { storeUrls } from '../db/stores.js';
import { logger } from '../logger.js';
import { DataSourceModel, ExternalRecordModel, type DataSource } from '../models/DataSource.js';
import { UserModel } from '../models/User.js';
import { dot } from '../memory/search.js';
import { decryptSecret, encryptSecret } from './secrets.js';

/*
 * Connection manager for external MongoDB databases (Atlas on AWS / Azure / Google Cloud, self-hosted, any
 * compatible server). One cached client per source, short timeouts, fallback URIs, health and cool-down after
 * repeated failures. Questions are answered by federated, parallel, read-only queries over the sources the asker
 * may use; records keep where they came from (source, database, collection, id, time, organisation).
 */

export interface SourceSecret {
  uri: string;
  fallbackUris: string[];
}

/** Never let a connection string reach a log, an API response or a prompt. */
export function redact(text: string): string {
  return text.replace(/mongodb(\+srv)?:\/\/[^\s'"]+/gi, 'mongodb://[redacted]').replace(/\/\/[^/\s:@]+:[^@\s]+@/g, '//[redacted]@');
}

const URI_RE = /^mongodb(\+srv)?:\/\/[^\s]+$/i;

export function parseHosts(uri: string): { srv: boolean; hosts: string[]; db: string } {
  const srv = /^mongodb\+srv:/i.test(uri);
  const rest = uri.replace(/^mongodb(\+srv)?:\/\//i, '');
  const at = rest.lastIndexOf('@', rest.indexOf('/') === -1 ? rest.length : rest.indexOf('/'));
  const hostPart = (at >= 0 ? rest.slice(at + 1) : rest).split(/[/?]/)[0] ?? '';
  const path = rest.slice(rest.indexOf('/') === -1 ? rest.length : rest.indexOf('/') + 1).split('?')[0] ?? '';
  return { srv, hosts: hostPart.split(',').map((h) => h.replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase()).filter(Boolean), db: decodeURIComponent(path) };
}

const PRIVATE = [/^10\./, /^127\./, /^169\.254\./, /^172\.(1[6-9]|2\d|3[01])\./, /^192\.168\./, /^0\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./, /^::1$/, /^f[cd]/i, /^fe80/i, /^::ffff:(10|127|192\.168)\./i];

/**
 * A source may not point into AuMeet's own network (localhost, docker services, private ranges, link-local /
 * cloud metadata) nor at AuMeet's own clusters, unless ALLOW_PRIVATE_DATA_SOURCES is set (self-hosted setups).
 */
export async function checkTarget(uri: string): Promise<string | null> {
  if (!URI_RE.test(uri)) return 'Use a mongodb:// or mongodb+srv:// connection string.';
  const { srv, hosts } = parseHosts(uri);
  if (!hosts.length) return 'The connection string has no host.';
  const own = [env.MONGODB_URI, ...Object.values(storeUrls())].filter((u): u is string => !!u).flatMap((u) => parseHosts(u).hosts);
  if (hosts.some((h) => own.includes(h))) return "That is one of AuMeet's own databases.";
  if (process.env['ALLOW_PRIVATE_DATA_SOURCES'] === 'true') return null;
  let targets = hosts;
  if (srv) {
    try {
      targets = (await dns.resolveSrv(`_mongodb._tcp.${hosts[0]}`)).map((r) => r.name.toLowerCase());
    } catch {
      return 'Could not resolve the cluster address.';
    }
    if (targets.some((h) => own.includes(h))) return "That is one of AuMeet's own databases.";
  }
  for (const h of targets) {
    if (h === 'localhost' || !h.includes('.')) return 'Private network addresses are not allowed.';
    const ips = isIP(h) ? [h] : await dns.lookup(h, { all: true }).then((r) => r.map((x) => x.address)).catch(() => []);
    if (ips.some((ip) => PRIVATE.some((re) => re.test(ip)))) return 'Private network addresses are not allowed.';
  }
  return null;
}

export function sealSecret(s: SourceSecret): string {
  return encryptSecret(s);
}

// ---------------------------------------------------------------------------------------------------------------
// Clients
// ---------------------------------------------------------------------------------------------------------------

const clients = new Map<string, { client: MongoClient; key: string; usedAt: number }>();
const IDLE_MS = 10 * 60_000;

setInterval(() => {
  for (const [id, c] of clients) {
    if (Date.now() - c.usedAt > IDLE_MS) {
      clients.delete(id);
      void c.client.close().catch(() => {});
    }
  }
}, 60_000).unref();

/** Connect (primary URI, then each fallback). Cached per source until the secret changes or it idles. */
async function clientFor(src: Pick<DataSource, 'secret'> & { _id: unknown }): Promise<MongoClient> {
  const id = String(src._id);
  const key = createHash('sha256').update(src.secret).digest('hex');
  const cached = clients.get(id);
  if (cached && cached.key === key) {
    cached.usedAt = Date.now();
    return cached.client;
  }
  if (cached) {
    clients.delete(id);
    void cached.client.close().catch(() => {});
  }
  const secret = decryptSecret<SourceSecret>(src.secret);
  let last: unknown;
  for (const uri of [secret.uri, ...(secret.fallbackUris ?? [])]) {
    const client = new MongoClient(uri, { serverSelectionTimeoutMS: 6000, connectTimeoutMS: 6000, socketTimeoutMS: 10_000, maxPoolSize: 4, appName: 'aumeet-federated', retryReads: true });
    try {
      await client.connect();
      clients.set(id, { client, key, usedAt: Date.now() });
      return client;
    } catch (err) {
      last = err;
      await client.close().catch(() => {});
    }
  }
  throw last;
}

export function dropClient(id: string): void {
  const c = clients.get(id);
  clients.delete(id);
  void c?.client.close().catch(() => {});
}

type FailureKind = 'auth' | 'unavailable' | 'other';
export function classifyDbError(err: unknown): FailureKind {
  const e = err as { code?: number; codeName?: string; name?: string; message?: string };
  const m = `${e.name ?? ''} ${e.codeName ?? ''} ${e.message ?? ''}`;
  if (e.code === 18 || e.code === 8000 || e.code === 13 || /auth|unauthori[sz]ed|not authorized|bad auth/i.test(m)) return 'auth';
  if (/ServerSelection|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|timed out|getaddrinfo|Topology|network/i.test(m)) return 'unavailable';
  return 'other';
}

/** Record a success / failure: status, latency, consecutive failures and cool-down (exponential, capped). */
async function recordHealth(id: string, ok: boolean, latencyMs: number | null, err?: unknown): Promise<void> {
  if (ok) {
    await DataSourceModel.updateOne({ _id: id }, { $set: { status: 'healthy', 'health.checkedAt': new Date(), 'health.latencyMs': latencyMs, 'health.error': '', 'health.failures': 0, 'health.coolUntil': null } });
    return;
  }
  const kind = classifyDbError(err);
  const doc = await DataSourceModel.findById(id).select({ health: 1 }).lean();
  const failures = (doc?.health?.failures ?? 0) + 1;
  const coolMs = failures >= 2 ? Math.min(30 * 60_000, 30_000 * 2 ** (failures - 2)) : 0;
  await DataSourceModel.updateOne(
    { _id: id },
    {
      $set: {
        status: kind === 'auth' ? 'auth_failed' : failures >= 2 ? 'unavailable' : 'degraded',
        'health.checkedAt': new Date(), 'health.error': redact(String((err as Error)?.message ?? err)).slice(0, 300), 'health.failures': failures,
        'health.coolUntil': coolMs ? new Date(Date.now() + coolMs) : null,
      },
    },
  );
  if (kind !== 'other') dropClient(id);
}

// ---------------------------------------------------------------------------------------------------------------
// Testing / discovery
// ---------------------------------------------------------------------------------------------------------------

const WRITE_ACTIONS = new Set(['insert', 'update', 'remove', 'dropCollection', 'dropDatabase', 'createCollection', 'createIndex']);

export interface TestResult {
  ok: boolean;
  status: string;
  latencyMs: number | null;
  readOnly: boolean | null;
  error: string;
  collections: Array<{ name: string; count: number | null; fields: string[] }>;
}

/** Connect, ping, check whether the credentials can write, and list collections with sampled field names. */
export async function testSource(id: string): Promise<TestResult> {
  const src = await DataSourceModel.findById(id).lean();
  if (!src) throw new Error('not found');
  const t = Date.now();
  try {
    const client = await clientFor(src);
    const db = client.db(src.dbName);
    await db.command({ ping: 1 });
    const latencyMs = Date.now() - t;
    let readOnly: boolean | null = null;
    try {
      const st = await db.command({ connectionStatus: 1, showPrivileges: true });
      const privs = (st['authInfo']?.['authenticatedUserPrivileges'] ?? []) as Array<{ resource?: { db?: string; anyResource?: boolean; cluster?: boolean }; actions?: string[] }>;
      readOnly = !privs.some((p) => (p.resource?.anyResource || p.resource?.cluster || p.resource?.db === src.dbName || p.resource?.db === '') && (p.actions ?? []).some((a) => WRITE_ACTIONS.has(a)));
    } catch {
      readOnly = null;
    }
    const names = (await db.listCollections({}, { nameOnly: true, authorizedCollections: true }).toArray()).map((c) => c.name).filter((n) => !n.startsWith('system.')).slice(0, 100);
    const collections = await Promise.all(
      names.map(async (name) => {
        const sample = await db.collection(name).find({}, { limit: 20, maxTimeMS: 3000 }).toArray().catch(() => [] as Document[]);
        const fields = [...new Set(sample.flatMap((d) => Object.keys(d)))].filter((f) => f !== '_id').slice(0, 40);
        const count = await db.collection(name).estimatedDocumentCount({ maxTimeMS: 3000 }).catch(() => null);
        return { name, count, fields };
      }),
    );
    await recordHealth(id, true, latencyMs);
    await DataSourceModel.updateOne({ _id: id }, { $set: { readOnly } });
    return { ok: true, status: 'healthy', latencyMs, readOnly, error: '', collections };
  } catch (err) {
    await recordHealth(id, false, null, err);
    const kind = classifyDbError(err);
    return {
      ok: false, status: kind === 'auth' ? 'auth_failed' : 'unavailable', latencyMs: null, readOnly: null, collections: [],
      error: kind === 'auth' ? 'Authentication failed: check the user name and password.' : kind === 'unavailable' ? 'The database could not be reached.' : redact(String((err as Error).message)).slice(0, 200),
    };
  }
}

/** Periodic health check of every enabled source (worker). */
export async function checkAllSources(): Promise<{ checked: number; healthy: number }> {
  const sources = await DataSourceModel.find({ enabled: true }).lean();
  let healthy = 0;
  await Promise.all(
    sources.map(async (s) => {
      const t = Date.now();
      try {
        await (await clientFor(s)).db(s.dbName).command({ ping: 1 });
        await recordHealth(String(s._id), true, Date.now() - t);
        healthy++;
      } catch (err) {
        await recordHealth(String(s._id), false, null, err);
      }
    }),
  );
  return { checked: sources.length, healthy };
}

// ---------------------------------------------------------------------------------------------------------------
// Access
// ---------------------------------------------------------------------------------------------------------------

const emailOf = async (userId: string) => (await UserModel.findById(userId).select({ email: 1 }).lean())?.email?.toLowerCase() ?? null;

export function mayUse(src: Pick<DataSource, 'ownerId' | 'access'>, userId: string, email: string | null): boolean {
  if (src.ownerId === userId) return true;
  if (!email) return false;
  const domain = email.split('@')[1] ?? '';
  return (src.access?.emails ?? []).map((e) => e.toLowerCase()).includes(email) || (!!domain && (src.access?.domains ?? []).map((d) => d.toLowerCase().replace(/^@/, '')).includes(domain));
}

/** Sources every one of these users may use (all of them must be allowed). */
export async function sourcesFor(userIds: string[]): Promise<DataSource[]> {
  if (!userIds.length) return [];
  const emails = await Promise.all(userIds.map(emailOf));
  const all = (await DataSourceModel.find({ enabled: true }).lean()) as DataSource[];
  return all.filter((s) => userIds.every((u, i) => mayUse(s, u, emails[i]!)));
}

// ---------------------------------------------------------------------------------------------------------------
// Federated retrieval
// ---------------------------------------------------------------------------------------------------------------

export interface ExternalRecord {
  ref: string;
  sourceId: string;
  sourceName: string;
  provider: string;
  database: string;
  collection: string;
  recordId: string;
  title: string;
  text: string;
  timestamp: string | null;
  org: string;
  /** Other sources that hold the same record (duplicates folded into this one). */
  alsoIn: string[];
  /** Records about the same thing that say something different. */
  conflictsWith: string[];
}

const RouteOutput = z.object({
  targets: z.array(z.object({ source: z.string().describe('Source ref (S1 …)'), collection: z.string() })).describe('Collections likely to hold the answer; [] if none'),
  terms: z.array(z.string()).describe('2-6 short search terms / names / keys from the question'),
});

const ROUTE_SYSTEM = `You pick which external databases and collections might hold information for a question, from their
descriptions. Choose only plausible ones (none is fine), and give short search terms (names, ids, keywords).
${UNTRUSTED_RULES}`;

const get = (doc: Document, path: string): unknown => path.split('.').reduce<unknown>((v, k) => (v && typeof v === 'object' ? (v as Record<string, unknown>)[k] : undefined), doc);
const str = (v: unknown): string => (v === null || v === undefined ? '' : typeof v === 'string' ? v : v instanceof Date ? v.toISOString() : typeof v === 'object' ? JSON.stringify(v) : String(v));
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
const toDate = (v: unknown): Date | null => {
  const d = v instanceof Date ? v : typeof v === 'string' || typeof v === 'number' ? new Date(v) : null;
  return d && !Number.isNaN(d.getTime()) ? d : null;
};

type Col = DataSource['collections'][number];

function normalise(src: DataSource, c: Col, doc: Document): Omit<ExternalRecord, 'ref' | 'alsoIn' | 'conflictsWith'> {
  const fields = c.textFields.length ? c.textFields : Object.keys(doc).filter((k) => k !== '_id').slice(0, 8);
  const text = fields.map((f) => `${f}: ${str(get(doc, f))}`).filter((x) => !x.endsWith(': ')).join('\n').slice(0, 800);
  return {
    sourceId: String(src._id), sourceName: src.name, provider: src.provider, database: src.dbName, collection: c.name, recordId: str(doc['_id']),
    title: (c.titleField ? str(get(doc, c.titleField)) : '').slice(0, 200), text, timestamp: c.timeField ? toDate(get(doc, c.timeField))?.toISOString() ?? null : null,
    org: src.orgField ? str(get(doc, src.orgField)) : '',
  };
}

/** The filter every query of this source carries: its organisation (when configured). */
const orgFilter = (src: DataSource): Document => (src.orgField && src.orgValue ? { [src.orgField]: src.orgValue } : {});

async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (classifyDbError(err) !== 'unavailable') throw err;
    return fn();
  }
}

/** Fold duplicates (same text in several sources) and mark records about the same title that disagree. */
export function consolidate(records: Array<Omit<ExternalRecord, 'ref' | 'alsoIn' | 'conflictsWith'>>): ExternalRecord[] {
  const byText = new Map<string, ExternalRecord>();
  for (const r of records.sort((a, b) => (b.timestamp ?? '').localeCompare(a.timestamp ?? ''))) {
    const k = createHash('sha1').update(norm(`${r.title}\n${r.text.replace(/^[^:\n]+: /gm, '')}`)).digest('hex');
    const seen = byText.get(k);
    if (seen) {
      seen.alsoIn.push(`${r.sourceName}/${r.collection}`);
      continue;
    }
    byText.set(k, { ...r, ref: '', alsoIn: [], conflictsWith: [] });
  }
  const out = [...byText.values()].map((r, i) => ({ ...r, ref: `D${i + 1}` }));
  const byTitle = new Map<string, ExternalRecord[]>();
  for (const r of out) if (r.title) byTitle.set(norm(r.title), [...(byTitle.get(norm(r.title)) ?? []), r]);
  for (const group of byTitle.values()) {
    if (group.length < 2) continue;
    for (const r of group) r.conflictsWith = group.filter((x) => x !== r).map((x) => x.ref);
  }
  return out;
}

export interface FederatedResult {
  records: ExternalRecord[];
  /** Sources that could not be queried this time (shown, never their credentials). */
  unavailable: Array<{ source: string; reason: string }>;
  queried: number;
}

/**
 * Answer-time retrieval across the given sources: the model picks relevant collections from their descriptions,
 * then live collections are queried in parallel (read-only, with the organisation filter, time-limited, one retry)
 * and synced ones are searched semantically in AuMeet's memory store. Results are normalised and consolidated.
 */
export async function federatedSearch(ai: AiClient, sources: DataSource[], question: string, opts: { perCollection?: number; now?: Date } = {}): Promise<FederatedResult> {
  const now = opts.now ?? new Date();
  const usable = sources.filter((s) => s.enabled && !(s.health?.coolUntil && new Date(s.health.coolUntil) > now) && s.collections.some((c) => c.enabled));
  const unavailable: FederatedResult['unavailable'] = sources.filter((s) => s.health?.coolUntil && new Date(s.health.coolUntil) > now).map((s) => ({ source: s.name, reason: 'temporarily unavailable' }));
  if (!usable.length) return { records: [], unavailable, queried: 0 };

  const catalog = usable
    .map((s, i) => `S${i + 1} "${s.name}" (${s.purpose || 'no description'})\n${s.collections.filter((c) => c.enabled).map((c) => `  - ${c.name}: ${c.description || '(no description)'}; fields ${c.textFields.join(', ') || 'any'}`).join('\n')}`)
    .join('\n');
  const route = await ai.structured(RouteOutput, { system: ROUTE_SYSTEM, prompt: `QUESTION: ${question}\n\n${fence('EXTERNAL DATABASES', catalog)}`, temperature: 0, task: 'router' });
  const terms = [...new Set(route.terms.map((t) => t.trim()).filter((t) => t.length >= 2))].slice(0, 6);
  const targets = route.targets
    .map((t) => ({ src: usable[Number(t.source.replace(/\D/g, '')) - 1], name: t.collection.trim() }))
    .map((t) => ({ src: t.src, col: t.src?.collections.find((c) => c.enabled && c.name === t.name) }))
    .filter((t): t is { src: DataSource; col: Col } => !!t.src && !!t.col);
  const limit = opts.perCollection ?? 6;

  const found: Array<Omit<ExternalRecord, 'ref' | 'alsoIn' | 'conflictsWith'>> = [];
  const synced = targets.filter((t) => t.col.sync);
  const live = targets.filter((t) => !t.col.sync);

  const jobs: Array<Promise<void>> = live.map(async ({ src, col }) => {
    const t = Date.now();
    try {
      const fields = col.textFields.length ? col.textFields : [col.titleField].filter(Boolean);
      const match: Document = terms.length && fields.length ? { $or: fields.flatMap((f) => terms.map((term) => ({ [f]: { $regex: escapeRe(term), $options: 'i' } }))) } : {};
      const docs = await withRetry(async () =>
        (await clientFor(src)).db(src.dbName).collection(col.name)
          .find({ $and: [orgFilter(src), match] }, { limit, maxTimeMS: 4000, sort: col.timeField ? { [col.timeField]: -1 } : undefined })
          .toArray(),
      );
      found.push(...docs.map((d) => normalise(src, col, d)).filter((r) => !src.orgField || !src.orgValue || r.org === src.orgValue));
      await recordHealth(String(src._id), true, Date.now() - t);
    } catch (err) {
      unavailable.push({ source: src.name, reason: classifyDbError(err) === 'auth' ? 'authentication failed' : 'could not be reached' });
      await recordHealth(String(src._id), false, null, err);
      logger.warn({ source: String(src._id), err: redact(String((err as Error).message)) }, 'federated query failed');
    }
  });

  if (synced.length) {
    jobs.push(
      (async () => {
        const [q] = await ai.embed([question], 'query');
        if (!q) return;
        const rows = await ExternalRecordModel.find({ $or: synced.map(({ src, col }) => ({ sourceId: String(src._id), collectionName: col.name, ...(src.orgValue ? { org: src.orgValue } : {}) })) })
          .sort({ timestamp: -1 }).limit(3000).lean();
        const bySource = new Map(synced.map(({ src }) => [String(src._id), src]));
        rows
          .map((r) => ({ r, s: dot(q, r.embedding as number[]) }))
          .filter((x) => x.s >= 0.35)
          .sort((a, b) => b.s - a.s)
          .slice(0, limit * synced.length)
          .forEach(({ r }) => {
            const src = bySource.get(r.sourceId)!;
            found.push({
              sourceId: r.sourceId, sourceName: src.name, provider: src.provider, database: src.dbName, collection: r.collectionName, recordId: r.recordId,
              title: r.title, text: r.text, timestamp: r.timestamp ? new Date(r.timestamp).toISOString() : null, org: r.org,
            });
          });
      })(),
    );
  }
  await Promise.all(jobs);
  return { records: consolidate(found), unavailable, queried: targets.length };
}

/** For the answer prompt (fenced as untrusted by the caller). */
export function renderRecords(records: ExternalRecord[]): string {
  return records
    .map((r) => `[${r.ref}] ${r.sourceName} › ${r.collection}${r.timestamp ? ` (${r.timestamp.slice(0, 10)})` : ''}${r.title ? ` "${r.title}"` : ''}${r.conflictsWith.length ? ` – DIFFERS from ${r.conflictsWith.join(', ')}` : ''}\n${r.text}`)
    .join('\n\n');
}

// ---------------------------------------------------------------------------------------------------------------
// Selective synchronisation (only collections with sync on)
// ---------------------------------------------------------------------------------------------------------------

export async function syncSource(ai: AiClient, id: string, batch = 200): Promise<{ synced: number }> {
  const src = (await DataSourceModel.findById(id).lean()) as DataSource | null;
  if (!src?.enabled) return { synced: 0 };
  let synced = 0;
  for (const col of src.collections.filter((c) => c.enabled && c.sync)) {
    try {
      const after: Document = col.timeField && col.lastSyncValue ? { [col.timeField]: { $gt: col.lastSyncValue } } : {};
      const docs = await withRetry(async () =>
        (await clientFor(src)).db(src.dbName).collection(col.name)
          .find({ $and: [orgFilter(src), after] }, { limit: batch, maxTimeMS: 8000, sort: col.timeField ? { [col.timeField]: 1 } : { _id: 1 } })
          .toArray(),
      );
      if (!docs.length) continue;
      const recs = docs.map((d) => normalise(src, col, d));
      const vectors = await ai.embed(recs.map((r) => `${r.title}\n${r.text}`), 'document');
      await ExternalRecordModel.bulkWrite(
        recs.map((r, i) => ({
          updateOne: {
            filter: { sourceId: r.sourceId, collectionName: r.collection, recordId: r.recordId },
            update: { $set: { title: r.title, text: r.text, timestamp: r.timestamp ? new Date(r.timestamp) : null, org: r.org, embedding: vectors[i] ?? [], hash: createHash('sha1').update(r.text).digest('hex') } },
            upsert: true,
          },
        })),
      );
      const last = col.timeField ? get(docs.at(-1)!, col.timeField) : null;
      await DataSourceModel.updateOne(
        { _id: id, 'collections.name': col.name },
        { $set: { 'collections.$.lastSyncValue': last ?? null, 'collections.$.lastSyncAt': new Date() }, $inc: { 'collections.$.syncedCount': docs.length } },
      );
      synced += docs.length;
      await recordHealth(id, true, null);
    } catch (err) {
      await recordHealth(id, false, null, err);
      logger.warn({ source: id, collection: col.name, err: redact(String((err as Error).message)) }, 'source sync failed');
    }
  }
  return { synced };
}

export async function syncAllSources(ai: AiClient): Promise<{ synced: number }> {
  let synced = 0;
  for (const s of await DataSourceModel.find({ enabled: true, 'collections.sync': true }).select({ _id: 1, health: 1 }).lean()) {
    if (s.health?.coolUntil && new Date(s.health.coolUntil) > new Date()) continue;
    synced += (await syncSource(ai, String(s._id))).synced;
  }
  return { synced };
}

/** What a source looks like to the people who may use it (never the connection string). */
export function publicSource(s: DataSource, viewerId: string) {
  const own = s.ownerId === viewerId;
  return {
    id: String(s._id), name: s.name, provider: s.provider, clusterHost: s.clusterHost, dbName: s.dbName, purpose: s.purpose, enabled: s.enabled,
    status: s.status, readOnly: s.readOnly, owner: own,
    health: { checkedAt: s.health?.checkedAt ?? null, latencyMs: s.health?.latencyMs ?? null, error: own ? s.health?.error ?? '' : '', coolUntil: s.health?.coolUntil ?? null },
    ...(own
      ? {
          collections: s.collections.map((c) => ({ name: c.name, enabled: c.enabled, description: c.description, textFields: c.textFields, titleField: c.titleField, timeField: c.timeField, sync: c.sync, lastSyncAt: c.lastSyncAt, syncedCount: c.syncedCount })),
          orgField: s.orgField, orgValue: s.orgValue, access: s.access,
        }
      : { collections: s.collections.filter((c) => c.enabled).map((c) => ({ name: c.name, description: c.description })) }),
  };
}
