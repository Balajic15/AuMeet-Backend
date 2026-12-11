/**
 * LIVE provider checks (real API calls; costs a few cents at most). Results → eval-results/providers-live.json.
 *   npx tsx eval/providers-live.ts
 *
 *  1. Gemini (native SDK) – structured call, latency, tokens.
 *  2. The OpenAI-compatible client against a real OpenAI-compatible API:
 *     - OpenAI itself when OPENAI_API_KEY + OPENAI_MODELS are set, else BLOCKED;
 *     - Google's OpenAI-compatible endpoint with the Gemini key (always available here), which exercises the same
 *       client code, request format and parsing against a real server.
 *  3. Fallback with real calls: a provider with an invalid key first → the router hands over to a working one.
 *  4. Vision through each provider (a small real PNG).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import zlib from 'node:zlib';
import { z } from 'zod';
import { geminiClient } from '../src/ai/gemini.js';
import { geminiKeysFromEnv } from '../../shared/ai/pool.js';
import { openAiCompatStructured, openAiFromEnv, ProviderRouter, type ProviderUsage, type StructuredFn } from '../../shared/ai/providers.js';
import { env } from '../src/config/env.js';
import pricing from '../src/config/ai-pricing.seed.json' with { type: 'json' };

const keys = geminiKeysFromEnv(process.env);
const model = env.GEMINI_MODEL;
const usage: ProviderUsage[] = [];
const price = (m: string) => (pricing.models as Record<string, { input: number; output: number }>)[m] ?? pricing.fallback;
const cost = (u: ProviderUsage) => (u.inputTokens * price(u.model).input + u.outputTokens * price(u.model).output) / 1e6;

const Q = z.object({ capital: z.string(), confidence: z.number() });
const ask = { system: 'Answer briefly.', prompt: 'What is the capital of Australia? confidence 0-1.', task: 'default' };
// 32×32 PNG: left half red, right half blue.
function png(): string {
  const w = 32, h = 32;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o = y * (w * 3 + 1) + 1 + x * 3; raw[o] = x < 16 ? 220 : 20; raw[o + 1] = 20; raw[o + 2] = x < 16 ? 20 : 220; }
  const crcT = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b: Buffer) => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (t: string, d: Buffer) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]).toString('base64');
}
const V = z.object({ leftColor: z.string(), rightColor: z.string() });
const look = { system: 'Describe the image colours.', prompt: 'Which colour is the left half and which the right half?', task: 'vision', images: [{ mimeType: 'image/png', data: '' }] };

type Row = { name: string; status: 'PASS' | 'FAIL' | 'BLOCKED'; ms?: number; detail: unknown };
const rows: Row[] = [];
async function run(name: string, fn: () => Promise<unknown>, check: (r: unknown) => boolean) {
  const t = Date.now();
  try {
    const r = await fn();
    rows.push({ name, status: check(r) ? 'PASS' : 'FAIL', ms: Date.now() - t, detail: r });
  } catch (err) {
    rows.push({ name, status: 'FAIL', ms: Date.now() - t, detail: String((err as Error).message).slice(0, 300) });
  }
}

look.images[0]!.data = png();
const gemini = geminiClient({ apiKeys: keys, models: [model], thinking: env.GEMINI_THINKING, embeddingModel: env.EMBEDDING_MODEL, dims: env.EMBEDDING_DIMS, env: {}, onUsage: (u) => usage.push({ ...u, provider: 'gemini' }) });
const viaGoogleCompat = openAiCompatStructured({ name: 'google-openai-compat', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', apiKeys: keys, models: [model], onUsage: (u) => usage.push(u) });
const realOpenai = openAiFromEnv(process.env, (u) => usage.push(u));

await run('gemini native: structured', () => gemini.structured(Q, ask), (r) => /canberra/i.test((r as { capital: string }).capital));
await run('gemini native: vision', () => gemini.structured(V, look), (r) => /red/i.test((r as { leftColor: string }).leftColor) && /blue/i.test((r as { rightColor: string }).rightColor));
await run('openai-compatible client → Google endpoint: structured', () => viaGoogleCompat(Q, ask), (r) => /canberra/i.test((r as { capital: string }).capital));
await run('openai-compatible client → Google endpoint: vision', () => viaGoogleCompat(V, look), (r) => /red/i.test((r as { leftColor: string }).leftColor) && /blue/i.test((r as { rightColor: string }).rightColor));
if (realOpenai) {
  await run('OpenAI (OPENAI_BASE_URL) : structured', () => realOpenai(Q, ask), (r) => /canberra/i.test((r as { capital: string }).capital));
  await run('OpenAI (OPENAI_BASE_URL) : vision', () => realOpenai(V, look), (r) => /red/i.test((r as { leftColor: string }).leftColor));
} else {
  rows.push({ name: 'OpenAI (api.openai.com or other OPENAI_BASE_URL)', status: 'BLOCKED', detail: 'Set OPENAI_API_KEY and OPENAI_MODELS (e.g. gpt-4o-mini) in server/.env to run' });
}

// Real fallback: a provider whose key is invalid (real 400/401 from the API) first, then a working one.
const broken = openAiCompatStructured({ name: 'broken-key', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', apiKeys: ['invalid-key-for-fallback-test'], models: [model] });
const router = new ProviderRouter(new Map<string, StructuredFn>([['broken', broken], ['gemini', gemini.structured.bind(gemini) as StructuredFn]]), { AI_PROVIDERS: 'broken,gemini' });
await run('fallback: invalid-key provider → gemini (real calls)', () => router.structured(Q, ask), (r) => /canberra/i.test((r as { capital: string }).capital));
const health = router.status();

const byProvider = Object.values(
  usage.reduce<Record<string, { provider: string; model: string; calls: number; failures: number; inputTokens: number; outputTokens: number; avgMs: number; usd: number }>>((acc, u) => {
    const k = `${u.provider}|${u.model}`;
    const a = (acc[k] ??= { provider: u.provider, model: u.model, calls: 0, failures: 0, inputTokens: 0, outputTokens: 0, avgMs: 0, usd: 0 });
    a.calls++;
    if (!u.ok) a.failures++;
    a.inputTokens += u.inputTokens;
    a.outputTokens += u.outputTokens;
    a.avgMs += (u.ms - a.avgMs) / a.calls;
    a.usd += cost(u);
    return acc;
  }, {}),
).map((a) => ({ ...a, avgMs: Math.round(a.avgMs), usd: Number(a.usd.toFixed(6)) }));

for (const r of rows) console.log(`${r.status.padEnd(7)} ${r.name}${r.ms !== undefined ? ` (${r.ms} ms)` : ''}${r.status !== 'PASS' ? ` – ${JSON.stringify(r.detail).slice(0, 200)}` : ''}`);
console.log('\nUsage:', byProvider);
console.log('Router health after the fallback test:', health.map((h) => ({ provider: h.provider, calls: h.calls, failures: h.failures, fallbacksServed: h.fallbacksServed, lastError: h.lastError?.kind })));
mkdirSync('../eval-results', { recursive: true });
writeFileSync('../eval-results/providers-live.json', JSON.stringify({ at: new Date().toISOString(), kind: 'LIVE', model, rows, usage: byProvider, health }, null, 2));
process.exit(rows.some((r) => r.status === 'FAIL') ? 1 : 0);
