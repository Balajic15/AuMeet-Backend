/*
 * Writes the web app's AI settings types from the shared schema (shared/behaviour/schema.ts), so the web app never keeps
 * its own copy:  npm run gen:web-types   (in server/; runs from the sources with tsx)
 * tests/web-types.test.ts fails when web/src/app/core/behaviour.generated.ts is not what this would write.
 */
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { Behaviour, BEHAVIOUR_SCHEMA_VERSION, BehaviourOverride, OVERRIDE_KEYS } from '../../../shared/behaviour/schema.js';

export const WEB_TYPES_PATH = fileURLToPath(new URL('../../../web/src/app/core/behaviour.generated.ts', import.meta.url));

type Json = {
  type?: string;
  enum?: unknown[];
  properties?: Record<string, Json>;
  required?: string[];
  items?: Json;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  maxItems?: number;
  pattern?: string;
};

/** A bound or pattern worth knowing in the editor, as a doc comment (the server still validates every value). */
function note(s: Json): string | null {
  const parts: string[] = [];
  if (s.minimum !== undefined || s.maximum !== undefined) parts.push(`${s.type === 'integer' ? 'whole number ' : ''}${s.minimum ?? '…'}–${s.maximum ?? '…'}`);
  if (s.minLength !== undefined || s.maxLength !== undefined) parts.push(`${s.minLength ?? 0}–${s.maxLength ?? '…'} characters`);
  if (s.maxItems !== undefined) parts.push(`at most ${s.maxItems}`);
  if (s.pattern) parts.push(`matches ${s.pattern}`);
  return parts.length ? parts.join('; ') : null;
}

function typeOf(s: Json, indent: string): string {
  if (s.enum) return s.enum.map((v) => JSON.stringify(v).replace(/"/g, "'")).join(' | ');
  switch (s.type) {
    case 'string':
      return 'string';
    case 'number':
    case 'integer':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'array':
      return `${typeOf(s.items ?? {}, indent)}[]`;
    case 'object':
      return objectBody(s, indent);
    default:
      throw new Error(`web-types: no TypeScript for JSON schema ${JSON.stringify(s)}`);
  }
}

function objectBody(s: Json, indent: string): string {
  const inner = `${indent}  `;
  const lines = Object.entries(s.properties ?? {}).map(([key, prop]) => {
    const n = note(prop);
    const optional = s.required?.includes(key) ? '' : '?';
    return `${n ? `${inner}/** ${n} */\n` : ''}${inner}${key}${optional}: ${typeOf(prop, inner)};`;
  });
  return `{\n${lines.join('\n')}\n${indent}}`;
}

const schemaOf = (t: z.ZodType) => z.toJSONSchema(t, { target: 'draft-7' }) as Json;

/** The generated file's text. */
export function webBehaviourTypes(): string {
  return [
    '// Generated from shared/behaviour/schema.ts by `npm run gen:web-types` (in server/). Do not edit by hand: the server',
    '// test tests/web-types.test.ts fails when this file is not what the generator writes.',
    '',
    '/** The shape of the AI settings this build understands (stored on the system default as schemaVersion). */',
    `export const BEHAVIOUR_SCHEMA_VERSION = ${BEHAVIOUR_SCHEMA_VERSION};`,
    '',
    '/** How Maaya behaves: the settings in effect (system default ← account ← meeting), as the server resolves them. */',
    `export interface Behaviour ${objectBody(schemaOf(Behaviour), '')}`,
    '',
    '/** An account or meeting layer: any subset of the settings (engine tuning stays system-wide). */',
    `export interface BehaviourOverride ${objectBody(schemaOf(BehaviourOverride), '')}`,
    '',
    '/** The top-level settings an override may hold. */',
    `export const OVERRIDE_KEYS = [${OVERRIDE_KEYS.map((k) => `'${k}'`).join(', ')}] as const;`,
    '',
  ].join('\n');
}

if (process.argv[1]?.endsWith('web-types.ts') || process.argv[1]?.endsWith('web-types.js')) {
  writeFileSync(WEB_TYPES_PATH, webBehaviourTypes());
  console.log(`written: ${WEB_TYPES_PATH}`);
}
