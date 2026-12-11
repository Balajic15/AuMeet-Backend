import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The agent's own folder (where its package.json, models/ and spool/ are), wherever this file runs from: src/ (tsx),
 * dist/agent/src/ (a local build, which also compiles ../shared) or /app/dist (the Docker images).
 */
export function appRoot(from = import.meta.url): string {
  let dir = dirname(fileURLToPath(from));
  for (;;) {
    if (existsSync(join(dir, 'package.json'))) return dir;
    const up = dirname(dir);
    if (up === dir) return dirname(fileURLToPath(from));
    dir = up;
  }
}
