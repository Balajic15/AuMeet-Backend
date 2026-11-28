import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoClient } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { z } from 'zod';
import type { AiClient } from '../src/ai/gemini.js';

/*
 * External databases: each source is its own MongoDB server (one with authentication). The model is scripted:
 * routing picks every listed collection; the answer cites every record ref it was given.
 */
process.env.ALLOW_PRIVATE_DATA_SOURCES = 'true'; // in-memory servers listen on 127.0.0.1

const prompts: string[] = [];
const embed = (t: string) => {
  const v = new Array(64).fill(0);
  for (const w of t.toLowerCase().match(/[a-z]{3,}/g) ?? []) {
    let h = 0;
    for (const c of w) h = (h * 31 + c.charCodeAt(0)) % 64;
    v[h] += 1;
  }
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map((x) => x / n);
};
const fakeAi: AiClient = {
  async structured<T>(schema: z.ZodType<T>, opts: { prompt: string }) {
    prompts.push(opts.prompt);
    if (opts.prompt.includes('EXTERNAL DATABASES')) {
      const targets: Array<{ source: string; collection: string }> = [];
      let src = '';
      for (const line of opts.prompt.split('\n')) {
        const s = /^(S\d+) "/.exec(line);
        if (s) src = s[1]!;
        const c = /^\s+- ([^:]+):/.exec(line);
        if (c && src) targets.push({ source: src, collection: c[1]! });
      }
      return schema.parse({ targets, terms: ['checkout'] });
    }
    const refs = [...new Set(opts.prompt.match(/\[(D\d+)\]/g)?.map((r) => r.slice(1, -1)) ?? [])];
    return schema.parse({ found: refs.length > 0, answer: refs.length ? `Per the records ${refs.map((r) => `[${r}]`).join(' ')}.` : 'Nothing found.', citations: refs });
  },
  async embed(texts: string[]) {
    return texts.map(embed);
  },
};
vi.mock('../src/ai/gemini.js', async (orig) => ({ ...(await orig<typeof import('../src/ai/gemini.js')>()), getAi: () => fakeAi, aiConfigured: () => true }));

const { createApp } = await import('../src/app.js');
const { federatedSearch, sourcesFor, syncSource, checkTarget, consolidate, redact } = await import('../src/services/dataSources.js');
const { DataSourceModel, ExternalRecordModel } = await import('../src/models/DataSource.js');
const { tokenFrom } = await import('./session.js');

const app = createApp();
let core: MongoMemoryServer;
let projects: MongoMemoryServer;
let tickets: MongoMemoryServer;
let secured: MongoMemoryServer;
let gone: string;

beforeAll(async () => {
  [core, projects, tickets, secured] = await Promise.all([
    MongoMemoryServer.create(), MongoMemoryServer.create(), MongoMemoryServer.create(),
    MongoMemoryServer.create({ auth: { enable: true, customRootName: 'root', customRootPwd: 'rootpw' } }),
  ]);
  const dead = await MongoMemoryServer.create();
  gone = dead.getUri();
  await dead.stop();
  await mongoose.connect(core.getUri());

  const p = await MongoClient.connect(projects.getUri());
  await p.db('pm').collection('projects').insertMany([
    { name: 'Checkout', status: 'Checkout launch moved to May 2', tenant: 'acme', updatedAt: new Date('2026-04-20') },
    { name: 'Checkout', status: 'Globex checkout is private', tenant: 'globex', updatedAt: new Date('2026-04-21') },
    { name: 'Search', status: 'Search on Elasticsearch', tenant: 'acme', updatedAt: new Date('2026-04-01') },
  ]);
  await p.close();
  const t = await MongoClient.connect(tickets.getUri());
  await t.db('jira').collection('tickets').insertMany([
    { key: 'SHOP-1', summary: 'Checkout', body: 'Checkout launch on April 30', at: new Date('2026-04-10') },
    { key: 'SHOP-9', summary: 'Search', body: 'Search on Elasticsearch', at: new Date('2026-04-01') },
  ]);
  await t.close();
  const s = await MongoClient.connect(secured.getUri(), { auth: { username: 'root', password: 'rootpw' }, authSource: 'admin' });
  await s.db('crm').collection('accounts').insertOne({ name: 'Acme checkout account' });
  await s.db('crm').command({ createUser: 'reader', pwd: 'readpw', roles: [{ role: 'read', db: 'crm' }] });
  await s.close();
}, 120_000);
afterAll(async () => {
  await mongoose.disconnect();
  await Promise.all([core, projects, tickets, secured].map((m) => m.stop()));
});
beforeEach(() => void (prompts.length = 0));

const withDb = (uri: string, db: string) => uri.replace(/\/?$/, `/${db}`);
const securedUri = (user: string, pw: string, db: string) => secured.getUri().replace('mongodb://', `mongodb://${user}:${pw}@`).replace(/\/?$/, `/${db}?authSource=${db === 'crm' && user === 'reader' ? 'crm' : 'admin'}`);

let n = 0;
async function user(domain = 'acme.dev') {
  n++;
  const res = await request(app).post('/api/auth/register').send({ email: `u${n}@${domain}`, name: `User ${n}`, password: 'password123' });
  return { id: res.body.user.id as string, email: `u${n}@${domain}`, auth: { Authorization: `Bearer ${tokenFrom(res)}` } };
}

async function addSource(auth: Record<string, string>, body: Record<string, unknown>, collections: Array<Record<string, unknown>>) {
  const r = await request(app).post('/api/data-sources').set(auth).send(body);
  expect(r.status).toBe(201);
  const p = await request(app).patch(`/api/data-sources/${r.body.source.id}`).set(auth).send({ collections });
  expect(p.status).toBe(200);
  return { id: r.body.source.id as string, created: r.body };
}

describe('external databases (federated)', () => {
  it('queries several databases in parallel, keeps provenance, folds duplicates, flags disagreements and isolates organisations', async () => {
    const u = await user();
    const a = await addSource(u.auth, { name: 'Projects', provider: 'atlas_aws', uri: withDb(projects.getUri(), 'pm'), purpose: 'Project status', orgField: 'tenant', orgValue: 'acme' },
      [{ name: 'projects', description: 'Project status', textFields: ['status'], titleField: 'name', timeField: 'updatedAt' }]);
    expect(a.created.test).toMatchObject({ ok: true, status: 'healthy' });
    expect(a.created.test.collections[0]).toMatchObject({ name: 'projects', fields: expect.arrayContaining(['status', 'tenant']) });
    await addSource(u.auth, { name: 'Jira mirror', provider: 'atlas_gcp', uri: withDb(tickets.getUri(), 'jira'), purpose: 'Tickets' },
      [{ name: 'tickets', description: 'Jira tickets', textFields: ['body'], titleField: 'summary', timeField: 'at' }]);

    const r = await request(app).post('/api/memory/ask').set(u.auth).send({ question: 'When does the checkout launch?' });
    expect(r.body.found).toBe(true);
    const ext = r.body.sources.filter((s: { kind: string }) => s.kind === 'external');
    expect(ext.map((s: { external: { sourceName: string } }) => s.external.sourceName).sort()).toEqual(['Jira mirror', 'Projects']);
    expect(ext[0].external).toMatchObject({ database: expect.any(String), collection: expect.any(String), recordId: expect.any(String) });
    // Organisation isolation: Globex's record never reaches Acme's question.
    expect(JSON.stringify(r.body)).not.toContain('Globex');
    expect(prompts.join('\n')).not.toContain('Globex');
    // Disagreement between Projects (May 2) and Jira (April 30) about "Checkout" is marked for the answer.
    expect(prompts.at(-1)).toMatch(/DIFFERS from D\d/);
    // No connection string anywhere.
    expect(JSON.stringify(r.body) + prompts.join('')).not.toMatch(/mongodb:\/\//);

    const list = await request(app).get('/api/data-sources').set(u.auth);
    expect(JSON.stringify(list.body)).not.toMatch(/mongodb:\/\/|secret/);
    expect(list.body.sources[0]).toMatchObject({ owner: true, status: 'healthy', clusterHost: '127.0.0.1' });
  });

  it('folds the same record held in two databases into one, noting the other source', () => {
    const base = { sourceId: 'a', sourceName: 'A', provider: 'other', database: 'x', collection: 'c', recordId: '1', title: 'Search', org: '', timestamp: '2026-04-01T00:00:00.000Z' };
    const out = consolidate([{ ...base, text: 'status: Search on Elasticsearch' }, { ...base, sourceId: 'b', sourceName: 'B', text: 'body: Search on Elasticsearch' }]);
    expect(out).toHaveLength(1);
    expect(out[0]!.alsoIn).toEqual(['B/c']);
  });

  it('only the owner and the people they share with can use a source', async () => {
    const owner = await user('acme.dev');
    const colleague = await user('acme.dev');
    const outsider = await user('other.dev');
    const s = await addSource(owner.auth, { name: 'Shared', uri: withDb(tickets.getUri(), 'jira'), access: { domains: ['acme.dev'] } }, [{ name: 'tickets', textFields: ['body'] }]);
    expect((await sourcesFor([colleague.id])).map((x) => x.name)).toContain('Shared');
    expect((await sourcesFor([outsider.id])).map((x) => x.name)).not.toContain('Shared');
    // In a room, everyone present must be allowed.
    expect((await sourcesFor([colleague.id, outsider.id])).map((x) => x.name)).not.toContain('Shared');
    const seen = await request(app).get('/api/data-sources').set(colleague.auth);
    const shared = seen.body.sources.find((x: { name: string }) => x.name === 'Shared');
    expect(shared).toMatchObject({ owner: false });
    expect(shared.access).toBeUndefined();
    expect((await request(app).patch(`/api/data-sources/${s.id}`).set(colleague.auth).send({ name: 'Mine now' })).status).toBe(403);
    expect((await request(app).delete(`/api/data-sources/${s.id}`).set(outsider.auth)).status).toBe(403);
  });

  it('reports failed authentication without leaking the password, and detects read-only credentials', async () => {
    const u = await user();
    const bad = await request(app).post('/api/data-sources').set(u.auth).send({ name: 'CRM', uri: securedUri('reader', 'WRONG-pw', 'crm') });
    expect(bad.body.test).toMatchObject({ ok: false, status: 'auth_failed' });
    expect(JSON.stringify(bad.body)).not.toContain('WRONG-pw');
    const good = await request(app).post('/api/data-sources').set(u.auth).send({ name: 'CRM ok', uri: securedUri('reader', 'readpw', 'crm') });
    expect(good.body.test).toMatchObject({ ok: true, readOnly: true });
    const admin = await request(app).post('/api/data-sources').set(u.auth).send({ name: 'CRM admin', uri: securedUri('root', 'rootpw', 'crm') });
    expect(admin.body.test.readOnly).toBe(false);
  });

  it('keeps answering when a cluster is down, then rests it after repeated failures', async () => {
    const u = await user();
    await addSource(u.auth, { name: 'Live', uri: withDb(tickets.getUri(), 'jira') }, [{ name: 'tickets', textFields: ['body'], titleField: 'summary' }]);
    const r = await request(app).post('/api/data-sources').set(u.auth).send({ name: 'Down', uri: withDb(gone, 'x') });
    expect(r.body.test).toMatchObject({ ok: false, status: 'unavailable' });
    await request(app).patch(`/api/data-sources/${r.body.source.id}`).set(u.auth).send({ collections: [{ name: 'tickets', textFields: ['body'] }] });
    const sources = await sourcesFor([u.id]);
    const res = await federatedSearch(fakeAi, sources, 'checkout');
    expect(res.records.some((x) => x.sourceName === 'Live')).toBe(true);
    expect(res.unavailable.map((x) => x.source)).toContain('Down');
    const down = await DataSourceModel.findById(r.body.source.id).lean();
    expect(down!.status).toBe('unavailable');
    expect(down!.health.coolUntil).not.toBeNull();
    // While resting it is not queried at all.
    const again = await federatedSearch(fakeAi, await sourcesFor([u.id]), 'checkout');
    expect(again.unavailable).toContainEqual({ source: 'Down', reason: 'temporarily unavailable' });
  }, 60_000);

  it('syncs selected collections incrementally into the memory store, scoped to the organisation', async () => {
    const u = await user();
    const s = await addSource(u.auth, { name: 'PM sync', uri: withDb(projects.getUri(), 'pm'), orgField: 'tenant', orgValue: 'acme' },
      [{ name: 'projects', textFields: ['status'], titleField: 'name', timeField: 'updatedAt', sync: true }]);
    expect((await syncSource(fakeAi, s.id)).synced).toBe(2);
    expect((await syncSource(fakeAi, s.id)).synced).toBe(0); // nothing new
    const c = await MongoClient.connect(projects.getUri());
    await c.db('pm').collection('projects').insertOne({ name: 'Payments', status: 'Payments API ready', tenant: 'acme', updatedAt: new Date('2026-05-01') });
    await c.close();
    expect((await syncSource(fakeAi, s.id)).synced).toBe(1);
    expect(await ExternalRecordModel.countDocuments({ sourceId: s.id })).toBe(3);
    expect(await ExternalRecordModel.countDocuments({ sourceId: s.id, org: 'globex' })).toBe(0);
    const found = await federatedSearch(fakeAi, (await sourcesFor([u.id])).filter((x) => x.name === 'PM sync'), 'checkout launch');
    expect(found.records[0]).toMatchObject({ sourceName: 'PM sync', title: 'Checkout' });
    // Turning sync off removes the copies.
    await request(app).patch(`/api/data-sources/${s.id}`).set(u.auth).send({ collections: [{ name: 'projects', textFields: ['status'], sync: false }] });
    expect(await ExternalRecordModel.countDocuments({ sourceId: s.id })).toBe(0);
  });

  it('refuses private network targets, AuMeet\'s own clusters and malformed strings', async () => {
    delete process.env.ALLOW_PRIVATE_DATA_SOURCES;
    try {
      expect(await checkTarget('mongodb://127.0.0.1:27017/x')).toMatch(/Private/);
      expect(await checkTarget('mongodb://localhost/x')).toMatch(/Private/);
      expect(await checkTarget('mongodb://169.254.169.254/x')).toMatch(/Private/);
      expect(await checkTarget('http://example.com')).toMatch(/mongodb/);
      expect(await checkTarget(process.env.MONGODB_URI!.replace('placeholder', 'placeholder.example.com'))).toBeNull();
    } finally {
      process.env.ALLOW_PRIVATE_DATA_SOURCES = 'true';
    }
    expect(redact('failed mongodb+srv://bob:hunter2@c.mongodb.net/db')).not.toContain('hunter2');
  });
});
