import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { appRoot } from '../src/appRoot.js';

describe('appRoot (models/ and spool/ next to package.json)', () => {
  const tree = () => {
    const root = mkdtempSync(join(tmpdir(), 'approot-'));
    writeFileSync(join(root, 'package.json'), '{}');
    return root;
  };

  it('finds the package from the sources (tsx)', () => {
    const root = tree();
    mkdirSync(join(root, 'src'));
    expect(appRoot(pathToFileURL(join(root, 'src', 'meeting.js')).href)).toBe(root);
  });

  it('finds the package from a local build (dist/agent/src)', () => {
    const root = tree();
    mkdirSync(join(root, 'dist', 'agent', 'src'), { recursive: true });
    expect(appRoot(pathToFileURL(join(root, 'dist', 'agent', 'src', 'meeting.js')).href)).toBe(root);
  });

  it('finds the package from the Docker layout (/app/dist)', () => {
    const root = tree();
    mkdirSync(join(root, 'dist'));
    expect(appRoot(pathToFileURL(join(root, 'dist', 'meeting.js')).href)).toBe(root);
  });

  it('is the agent folder for this file', () => {
    expect(appRoot()).toBe(join(__dirname, '..'));
  });
});
