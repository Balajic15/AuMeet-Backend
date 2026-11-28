import type { Db } from 'mongodb';
import { connectStores } from './stores.js';

/**
 * One connection set per meeting job, shared by the transcript and insights stores. Collections are routed to
 * the cluster that holds them (stores.ts); without extra cluster URLs everything is in MONGODB_URI.
 */
export async function connectMongo(uri: string): Promise<{ db: Db; close: () => Promise<void> }> {
  return connectStores(uri);
}
