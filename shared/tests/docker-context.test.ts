import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// The images build from the repository root with an allowlist (.dockerignore): a shared/ folder left out of it compiles
// locally and fails only in the production build.
const root = join(dirname(fileURLToPath(import.meta.url)), '../..');

describe('Docker build context', () => {
  it('lets in every folder of shared/ (except its tests)', () => {
    const allow = readFileSync(join(root, '.dockerignore'), 'utf8').split(/\r?\n/);
    const folders = readdirSync(join(root, 'shared'), { withFileTypes: true }).filter((d) => d.isDirectory() && d.name !== 'tests').map((d) => d.name);
    expect(folders).toContain('telemetry');
    expect(folders.filter((d) => !allow.includes(`!shared/${d}`))).toEqual([]);
  });
});
