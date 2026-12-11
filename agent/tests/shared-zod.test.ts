import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Behaviour } from '../src/behaviour.js';

describe('shared code in the agent', () => {
  it("the shared schema throws the agent's ZodError (the shared code uses the agent's own zod)", () => {
    expect(() => Behaviour.parse({})).toThrow(z.ZodError);
  });
});
