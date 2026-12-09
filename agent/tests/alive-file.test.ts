import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startAliveFile } from '../src/heartbeat.js';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('alive file (Docker health check of the Zoom bot)', () => {
  it('is written at once and rewritten while the process runs; stops when asked', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'alive-')), 'aumeet-alive');
    const stop = startAliveFile(path, 20);
    await wait(10);
    expect(existsSync(path)).toBe(true);
    const first = readFileSync(path, 'utf8');
    await wait(60);
    const second = readFileSync(path, 'utf8');
    expect(Number(second)).toBeGreaterThan(Number(first));
    stop();
    await wait(10);
    const last = readFileSync(path, 'utf8');
    await wait(60);
    expect(readFileSync(path, 'utf8')).toBe(last);
  });

  it('a path that cannot be written is not an error (the health check then reports it)', async () => {
    const stop = startAliveFile(join(tmpdir(), 'no-such-dir-aumeet', 'x', 'alive'), 20);
    await wait(40);
    stop();
  });
});
