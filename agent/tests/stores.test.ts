import { afterAll, describe, expect, it } from 'vitest';
import { MongoClient } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { connectStores, storeUrls } from '../src/stores.js';

describe('agent database routing', () => {
  const servers: MongoMemoryServer[] = [];
  afterAll(async () => void (await Promise.all(servers.map((s) => s.stop()))));

  it('sends each collection to the cluster that holds it, through one Db', async () => {
    const [core, conv] = await Promise.all([MongoMemoryServer.create(), MongoMemoryServer.create()]);
    servers.push(core, conv);
    const env = { MONGODB_URI: `${core.getUri()}aumeet`, MONGODB_URL_2: `${conv.getUri()}aumeet_conv` };
    const { db, close } = await connectStores(env.MONGODB_URI, env);
    await db.collection('transcripts').insertOne({ text: 'hi' });
    await db.collection('meetings').insertOne({ code: 'abc' });
    await db.collection('knowledge').insertOne({ t: 1 }); // memory store not configured → core
    const c = await MongoClient.connect(core.getUri());
    const v = await MongoClient.connect(conv.getUri());
    expect(await v.db('aumeet_conv').collection('transcripts').countDocuments()).toBe(1);
    expect(await c.db('aumeet').collection('transcripts').countDocuments()).toBe(0);
    expect(await c.db('aumeet').collection('meetings').countDocuments()).toBe(1);
    expect(await c.db('aumeet').collection('knowledge').countDocuments()).toBe(1);
    expect(db.databaseName).toBe('aumeet');
    await Promise.all([close(), c.close(), v.close()]);
  }, 30_000); // starts two MongoDB servers: slow when the whole suite runs in parallel

  it('keeps everything in the main database without extra URLs', () => {
    expect(storeUrls({ MONGODB_URI: 'mongodb://x/a' })).toEqual({ core: null, conversation: null, memory: null, files: null });
  });
});
