import { createHash } from 'node:crypto';

/*
 * The fingerprint of what an issue draft would do in Jira – the exact thing a person approves.
 * The agent stores it when it reads the preview aloud, the meeting panel receives it with the draft it shows, and the
 * server only creates / applies when the approval carries the fingerprint of the draft as it is NOW. Any change after
 * the preview (a field, a link, an attachment, a different target issue) means a new preview and a new approval.
 *
 * Kept identical in server/src/services/draftHash.ts (both sides must compute the same value).
 */

type Doc = Record<string, unknown>;

function canon(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'object' && typeof (v as { toHexString?: unknown }).toHexString === 'function') return (v as { toHexString(): string }).toHexString();
  if (Array.isArray(v)) return v.map(canon);
  if (typeof v === 'object') {
    const out: Doc = {};
    for (const k of Object.keys(v as Doc).sort()) {
      const x = (v as Doc)[k];
      if (x !== undefined) out[k] = canon(x);
    }
    return out;
  }
  return v;
}

/** What the approval covers. Status, progress, timestamps and server-derived matches are not part of it. */
export function draftContent(d: Doc): unknown {
  const evidence = (d['evidence'] ?? {}) as Doc;
  const attachments = ((evidence['attachments'] ?? []) as Doc[]).map((a) => ({ id: a['id'], kind: a['kind'], name: a['name'] })).sort((a, b) => String(a.id).localeCompare(String(b.id)));
  if (d['mode'] === 'edit') {
    const { resolved: _r, ...changes } = ((d['changes'] ?? {}) as Doc);
    // "done" marks progress of an approved apply, not what was approved.
    const ops = (x: unknown) => ((x ?? []) as Doc[]).map(({ done: _d, ...op }) => op);
    return { mode: 'edit', target: ((d['target'] ?? {}) as Doc)['key'] ?? null, changes, linkOps: ops(d['linkOps']), attachmentOps: ops(d['attachmentOps']), attachments };
  }
  return { mode: 'create', type: d['type'] ?? null, fields: d['fields'] ?? {}, decision: evidence['decision'] ?? 'undecided', attachments };
}

export function draftHash(d: Doc): string {
  return createHash('sha256').update(JSON.stringify(canon(draftContent(d)))).digest('hex').slice(0, 32);
}
