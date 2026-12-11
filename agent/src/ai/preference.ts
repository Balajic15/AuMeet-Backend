import type { StructuredFn } from '../../../shared/ai/providers.js';

/**
 * Structured calls that try the meeting's chosen AI provider first (its AI settings, read at call time so a change
 * made during the meeting applies to the next call). "auto" or no choice keeps the usual order; a provider this
 * agent has no key for is reported through `missing` and the usual order is used.
 */
export function preferring(
  structured: StructuredFn,
  current: () => string | null | undefined,
  has: (id: string) => boolean,
  missing: (id: string) => void,
): StructuredFn {
  return ((schema, opts) => {
    const id = current();
    if (!id || id === 'auto') return structured(schema, opts);
    if (!has(id)) {
      missing(id);
      return structured(schema, opts);
    }
    return structured(schema, { ...opts, provider: id });
  }) as StructuredFn;
}

/**
 * Order of the spoken-reply fallback models, grouped by provider: the meeting's chosen provider first, then the
 * providers named in AI_ROUTE_VOICE, then Gemini, then the rest in the order they were configured. Names that are not
 * configured are ignored.
 */
export function orderVoice<T>(groups: Map<string, T[]>, chosen: string | null | undefined, route: string | undefined): T[] {
  const named = (route ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const first = chosen && chosen !== 'auto' ? [chosen] : [];
  const order = [...new Set([...first, ...named, 'gemini', ...groups.keys()])].filter((id) => groups.has(id));
  return order.flatMap((id) => groups.get(id) ?? []);
}
