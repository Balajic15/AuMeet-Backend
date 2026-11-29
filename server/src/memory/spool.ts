import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

/*
 * The transcript spool: lines the database did not take, on disk, so they survive the agent process dying.
 * Kept identical in agent/src/spool.ts (writes, recovers at meeting start) and server/src/memory/spool.ts (the worker
 * recovers every sweep, account deletion purges) – both mount the same volume (docker-compose.yml `agent-spool`).
 *
 *   <root>/<process>/alive                          heartbeat, touched while the process may still flush its lines
 *   <root>/<process>/<meetingCode>__<session>.jsonl  one JSON line per transcript line (owner-only permissions)
 *
 * A process only ever writes its own folder, so old and new agents during a deploy never share a file. Recovery takes
 * a folder only when its heartbeat is stale (the process is gone) and claims it first with an atomic rename, so two
 * recoverers (another agent, the worker) never process the same files. A line cut off by the crash is skipped and
 * counted. Uploads are idempotent (session + line number), so a recovery interrupted half-way is simply repeated.
 */

export const SPOOL_STALE_MS = 2 * 60_000;
/** A claim whose recoverer died (it never finished) is taken over after this long. */
export const CLAIM_STALE_MS = 10 * 60_000;
const HEARTBEAT_MS = 20_000;
const CLAIMED = '.claimed-';

const safe = (s: unknown) => String(s).replace(/[^\w.-]/g, '_');
export const spoolName = (meetingCode: unknown, sessionId: unknown) => `${safe(meetingCode)}__${safe(sessionId)}.jsonl`;

export class SpoolWriter {
  readonly dir: string;
  private beat: NodeJS.Timeout | null = null;

  constructor(readonly root: string, id = `${safe(hostname())}-${process.pid}-${randomBytes(3).toString('hex')}`) {
    this.dir = join(root, id);
  }

  /** Appends one line (throws when the disk cannot take it). */
  append(doc: Record<string, unknown>): void {
    if (!existsSync(this.dir)) {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      try {
        chmodSync(this.root, 0o700);
      } catch {
        /* root owned by someone else: the folder's own mode still applies */
      }
    }
    this.touch();
    appendFileSync(join(this.dir, spoolName(doc['meetingCode'], doc['sessionId'])), JSON.stringify(doc) + '\n', { mode: 0o600 });
    this.beat ??= setInterval(() => this.touch(), HEARTBEAT_MS);
    this.beat.unref?.();
  }

  private touch(): void {
    try {
      const f = join(this.dir, 'alive');
      if (existsSync(f)) utimesSync(f, new Date(), new Date());
      else writeFileSync(f, '', { mode: 0o600 });
    } catch {
      /* the next append retries */
    }
  }

  /** Everything of this session is in the database: its file goes. */
  done(meetingCode: unknown, sessionId: unknown): void {
    const f = join(this.dir, spoolName(meetingCode, sessionId));
    if (existsSync(f)) {
      try {
        unlinkSync(f);
      } catch {
        /* recovered elsewhere meanwhile */
      }
    }
    if (existsSync(this.dir) && readdirSync(this.dir).every((n) => n === 'alive')) this.close();
  }

  /** Nothing left to flush: stop the heartbeat and remove the folder. */
  close(): void {
    if (this.beat) clearInterval(this.beat);
    this.beat = null;
    if (existsSync(this.dir) && readdirSync(this.dir).every((n) => n === 'alive')) rmSync(this.dir, { recursive: true, force: true });
  }
}

export interface SpoolTarget {
  /** Stores one line (idempotently, keyed by session + line number). */
  upsertLine(doc: Record<string, unknown>): Promise<void>;
  /** The session's lines changed after it may have been processed: process it again. */
  requeue(sessionId: string): Promise<void>;
}

/** Uploads the spool of processes that are gone. */
export async function recoverSpool(target: SpoolTarget, root: string, opts: { staleMs?: number; now?: number; me?: string } = {}): Promise<{ files: number; lines: number; skipped: number }> {
  const out = { files: 0, lines: 0, skipped: 0 };
  if (!existsSync(root)) return out;
  const now = opts.now ?? Date.now();
  const stale = opts.staleMs ?? SPOOL_STALE_MS;
  const me = opts.me ?? `${safe(hostname())}-${process.pid}-${randomBytes(3).toString('hex')}`;
  for (const name of readdirSync(root)) {
    const dir = join(root, name);
    try {
      if (!statSync(dir).isDirectory()) continue;
      // A claim is another recoverer at work: taken over only when it has been stuck for CLAIM_STALE_MS.
      const claim = name.includes(CLAIMED);
      const beat = claim ? statSync(dir).mtimeMs : existsSync(join(dir, 'alive')) ? statSync(join(dir, 'alive')).mtimeMs : statSync(dir).mtimeMs;
      const wait = claim ? Math.max(stale, CLAIM_STALE_MS) : stale;
      if (wait > 0 && now - beat < wait) continue;
      const claimed = join(root, `${name.split(CLAIMED)[0]}${CLAIMED}${me}`);
      try {
        renameSync(dir, claimed);
      } catch {
        continue; // someone else claimed it first
      }
      utimesSync(claimed, new Date(now), new Date(now));
      for (const f of readdirSync(claimed).filter((n) => n.endsWith('.jsonl'))) {
        const sessions = new Set<string>();
        for (const l of readFileSync(join(claimed, f), 'utf8').split('\n')) {
          if (!l.trim()) continue;
          let doc: Record<string, unknown>;
          try {
            doc = JSON.parse(l) as Record<string, unknown>;
          } catch {
            out.skipped++; // cut off by the crash
            continue;
          }
          await target.upsertLine({ ...doc, at: new Date(String(doc['at'])) });
          sessions.add(String(doc['sessionId']));
          out.lines++;
        }
        for (const s of sessions) await target.requeue(s);
        unlinkSync(join(claimed, f));
        out.files++;
      }
      rmSync(claimed, { recursive: true, force: true });
    } catch {
      /* left for the next recovery (uploads are idempotent) */
    }
  }
  return out;
}

/** Account deletion / retention: spooled lines of these meetings are deleted too (of every process). */
export function purgeSpool(root: string, meetingCodes: readonly string[]): number {
  if (!root || !existsSync(root) || !meetingCodes.length) return 0;
  const prefixes = meetingCodes.map((c) => `${safe(c)}__`);
  let n = 0;
  for (const name of readdirSync(root)) {
    const dir = join(root, name);
    try {
      if (!statSync(dir).isDirectory()) continue;
      for (const f of readdirSync(dir)) {
        if (prefixes.some((p) => f.startsWith(p))) {
          unlinkSync(join(dir, f));
          n++;
        }
      }
    } catch {
      /* gone meanwhile */
    }
  }
  return n;
}
