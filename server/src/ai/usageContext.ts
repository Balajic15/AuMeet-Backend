import { AsyncLocalStorage } from 'node:async_hooks';

/*
 * Whose AI budget the current work counts against. Requests start with an empty context (app.ts); requireAuth
 * fills in the signed-in user; worker jobs run inside withUsageHost(<meeting host>). recordUsage() reads it.
 */
const store = new AsyncLocalStorage<{ hostId: string | null }>();

export const startUsageContext = (fn: () => void) => store.run({ hostId: null }, fn);

/** Set the host for the rest of this request / job (only when not set by an outer scope). */
export function setUsageHost(hostId: string | null): void {
  const s = store.getStore();
  if (s && !s.hostId) s.hostId = hostId;
}

export const withUsageHost = <T>(hostId: string | null, fn: () => Promise<T>): Promise<T> => store.run({ hostId }, fn);

export const currentUsageHost = (): string | null => store.getStore()?.hostId ?? null;
