import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.js';
import { DataSourceModel, ExternalRecordModel, PROVIDERS, type DataSource } from '../models/DataSource.js';
import { checkTarget, dropClient, mayUse, parseHosts, publicSource, sealSecret, testSource, type SourceSecret } from '../services/dataSources.js';
import { decryptSecret } from '../services/secrets.js';
import { UserModel } from '../models/User.js';
import { badRequest, forbidden, notFound } from '../utils/httpError.js';

/*
 * External MongoDB databases the AI may draw on (services/dataSources.ts). Owners register, test and configure
 * them; people they share with can see that they exist and what they hold – never the connection string.
 */

const router = Router();
router.use(requireAuth);

const MAX_SOURCES = 20;
const Uri = z.string().trim().max(2000);
const Field = z.string().trim().max(120).regex(/^[^$][^\0]*$/, 'Field names cannot start with $');
const Access = z.object({
  emails: z.array(z.string().trim().toLowerCase().email()).max(200).default([]),
  domains: z.array(z.string().trim().toLowerCase().regex(/^@?[a-z0-9.-]+\.[a-z]{2,}$/, 'Not a domain')).max(50).default([]),
});
const Collection = z.object({
  name: z.string().trim().min(1).max(120).regex(/^[^$][^\0]*$/),
  enabled: z.boolean().default(true),
  description: z.string().trim().max(500).default(''),
  textFields: z.array(Field).max(20).default([]),
  titleField: z.union([Field, z.literal('')]).default(''),
  timeField: z.union([Field, z.literal('')]).default(''),
  sync: z.boolean().default(false),
});
const Base = z.object({
  name: z.string().trim().min(1).max(80),
  provider: z.enum(PROVIDERS).default('other'),
  dbName: z.string().trim().max(64).optional(),
  purpose: z.string().trim().max(1000).default(''),
  orgField: z.union([Field, z.literal('')]).default(''),
  orgValue: z.string().trim().max(200).default(''),
  access: Access.default({ emails: [], domains: [] }),
});
const Create = Base.extend({ uri: Uri, fallbackUris: z.array(Uri).max(3).default([]) });
// No defaults here: a field that is not sent stays as it is.
const Update = z.object({
  name: z.string().trim().min(1).max(80),
  provider: z.enum(PROVIDERS),
  dbName: z.string().trim().max(64),
  purpose: z.string().trim().max(1000),
  orgField: z.union([Field, z.literal('')]),
  orgValue: z.string().trim().max(200),
  access: z.object({ emails: Access.shape.emails.removeDefault(), domains: Access.shape.domains.removeDefault() }),
}).partial().extend({
  uri: Uri.optional(),
  fallbackUris: z.array(Uri).max(3).optional(),
  enabled: z.boolean().optional(),
  collections: z.array(Collection).max(50).optional(),
});

const orgPair = (f: string, v: string) => {
  if (!!f !== !!v) throw badRequest('Set both the organisation field and its value, or neither');
};

async function validateUris(uris: string[]): Promise<void> {
  for (const u of uris) {
    const problem = await checkTarget(u);
    if (problem) throw badRequest(problem);
  }
}

const hostsOf = (uri: string) => parseHosts(uri).hosts.join(',').slice(0, 300);

async function owned(id: string, uid: string): Promise<DataSource> {
  const s = (await DataSourceModel.findById(id).lean().catch(() => null)) as DataSource | null;
  if (!s) throw notFound('Data source not found');
  if (s.ownerId !== uid) throw forbidden('Only the owner can change this data source');
  return s;
}

router.get('/', async (req, res) => {
  const uid = req.auth!.sub;
  const email = (await UserModel.findById(uid).select({ email: 1 }).lean())?.email?.toLowerCase() ?? null;
  const all = (await DataSourceModel.find({}).sort({ createdAt: -1 }).limit(500).lean()) as DataSource[];
  res.json({ sources: all.filter((s) => mayUse(s, uid, email)).map((s) => publicSource(s, uid)) });
});

router.post('/', async (req, res) => {
  const uid = req.auth!.sub;
  const body = Create.parse(req.body);
  orgPair(body.orgField, body.orgValue);
  if ((await DataSourceModel.countDocuments({ ownerId: uid })) >= MAX_SOURCES) throw badRequest(`At most ${MAX_SOURCES} data sources`);
  await validateUris([body.uri, ...body.fallbackUris]);
  const dbName = body.dbName || parseHosts(body.uri).db;
  if (!dbName) throw badRequest('Which database? Add it to the connection string or the database name field.');
  const created = await DataSourceModel.create({
    ownerId: uid, name: body.name, provider: body.provider, clusterHost: hostsOf(body.uri), dbName, purpose: body.purpose,
    orgField: body.orgField, orgValue: body.orgValue, access: body.access,
    secret: sealSecret({ uri: body.uri, fallbackUris: body.fallbackUris } satisfies SourceSecret),
  });
  const test = await testSource(String(created._id));
  const fresh = (await DataSourceModel.findById(created._id).lean()) as DataSource;
  res.status(201).json({ source: publicSource(fresh, uid), test });
});

router.patch('/:id', async (req, res) => {
  const uid = req.auth!.sub;
  const src = await owned(String(req.params.id), uid);
  const body = Update.parse(req.body);
  orgPair(body.orgField ?? src.orgField, body.orgValue ?? src.orgValue);
  const set: Record<string, unknown> = {};
  for (const k of ['name', 'provider', 'purpose', 'orgField', 'orgValue', 'access', 'enabled', 'dbName'] as const) if (body[k] !== undefined && body[k] !== '') set[k] = body[k];
  if (body.orgField === '' && body.orgValue === '') Object.assign(set, { orgField: '', orgValue: '' });
  if (body.collections) {
    const previous = new Map(src.collections.map((c) => [c.name, c]));
    set['collections'] = body.collections.map((c) => {
      const p = previous.get(c.name);
      // Keep the sync position unless the time field changed.
      return { ...c, lastSyncValue: p && p.timeField === c.timeField ? p.lastSyncValue : null, lastSyncAt: p?.lastSyncAt ?? null, syncedCount: p && p.timeField === c.timeField ? p.syncedCount : 0 };
    });
  }
  if (body.uri !== undefined || body.fallbackUris !== undefined) {
    const old = decryptSecret<SourceSecret>(src.secret);
    const next = { uri: body.uri || old.uri, fallbackUris: body.fallbackUris ?? old.fallbackUris };
    await validateUris([next.uri, ...next.fallbackUris]);
    Object.assign(set, { secret: sealSecret(next), clusterHost: hostsOf(next.uri), status: 'untested' });
    dropClient(String(src._id));
  }
  await DataSourceModel.updateOne({ _id: src._id }, { $set: set });
  // Collections that stopped syncing (or were removed) lose their copies.
  if (body.collections) {
    const keep = body.collections.filter((c) => c.sync && c.enabled).map((c) => c.name);
    await ExternalRecordModel.deleteMany({ sourceId: String(src._id), collectionName: { $nin: keep } });
  }
  if (body.orgField !== undefined || body.orgValue !== undefined) await ExternalRecordModel.deleteMany({ sourceId: String(src._id) });
  res.json({ source: publicSource((await DataSourceModel.findById(src._id).lean()) as DataSource, uid) });
});

/** Connect, check permissions, list collections with sampled fields (for configuring). */
router.post('/:id/test', async (req, res) => {
  const src = await owned(String(req.params.id), req.auth!.sub);
  res.json({ test: await testSource(String(src._id)) });
});

router.delete('/:id', async (req, res) => {
  const src = await owned(String(req.params.id), req.auth!.sub);
  dropClient(String(src._id));
  await Promise.all([DataSourceModel.deleteOne({ _id: src._id }), ExternalRecordModel.deleteMany({ sourceId: String(src._id) })]);
  res.json({ ok: true });
});

export default router;
