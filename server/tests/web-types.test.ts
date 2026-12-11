import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { WEB_TYPES_PATH, webBehaviourTypes } from '../src/scripts/web-types.js';
import { BehaviourOverride, OVERRIDE_KEYS } from '../../shared/behaviour/schema.js';

describe("the web app's AI settings types", () => {
  it('are current: generated from the shared schema (run `npm run gen:web-types` in server/ when this fails)', () => {
    const committed = readFileSync(WEB_TYPES_PATH, 'utf8').replace(/\r\n/g, '\n');
    expect(committed).toBe(webBehaviourTypes());
  });

  it('name every setting an override may hold, and nothing else', () => {
    expect([...OVERRIDE_KEYS].sort()).toEqual(Object.keys(BehaviourOverride.shape).sort());
    expect(OVERRIDE_KEYS).not.toContain('engine');
  });
});
