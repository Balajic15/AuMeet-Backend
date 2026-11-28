import mongoose from 'mongoose';
import { logger } from './logger.js';
import { closeStores, connectStores } from './db/stores.js';

export async function connectDb(uri: string): Promise<void> {
  mongoose.set('strictQuery', true);
  await mongoose.connect(uri);
  // The other stores (conversation, memory, files) on their own clusters, when configured.
  const stores = await connectStores();
  logger.info({ stores: stores.map((s) => `${s.store}=${s.database}@${s.host.split('.').slice(-3).join('.')}`) }, `MongoDB connected (${mongoose.connection.name})`);
}

export async function disconnectDb(): Promise<void> {
  await closeStores();
  await mongoose.disconnect();
}
