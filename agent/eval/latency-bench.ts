/**
 * How fast can a spoken reply start? Two measurements with the SAME meeting instructions:
 *  1. text models (today's pipeline: speech-to-text → model → voice): time to the reply's first words, streaming,
 *     with thinking minimal vs off;
 *  2. Live speech-to-speech models: the spoken question is streamed in real time (then silence), and we time from
 *     the end of the speech to the first audio coming back – comparable to what a listener hears.
 *   npx tsx eval/latency-bench.ts
 */
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { EndSensitivity, GoogleGenAI, Modality, StartSensitivity, ThinkingLevel } from '@google/genai';
import { resolveBehaviour } from '../src/behaviour.js';
import { config } from '../src/config.js';
import { geminiKeysFromEnv } from '../src/ai/pool.js';
import { meetingInstructions, notesSection, replyInstruction } from '../src/prompts.js';

const cfg = config();
const keys = geminiKeysFromEnv(process.env);
let k = 0;
const ai = () => new GoogleGenAI({ apiKey: keys[k++ % keys.length]! });
const SEED = JSON.parse(readFileSync(new URL('../../server/src/config/ai-behaviour.seed.json', import.meta.url), 'utf8'));
const behaviour = resolveBehaviour(SEED)!;
const SYSTEM = `${meetingInstructions({ meetingCode: 'x', title: 'Weekly sync' }, behaviour)}\n\n${notesSection('')}`;
const QUESTIONS = ['Maaya, can you hear me?', 'Maaya, what is two plus two?', 'Maaya, what should we discuss first today?', 'Maaya, say goodbye in one short sentence.'];
const RUNS = Number(process.env['RUNS'] ?? 2);

const stats = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? { median: s[Math.floor(s.length / 2)]!, p90: s[Math.min(s.length - 1, Math.floor(s.length * 0.9))]!, n: s.length } : null;
};
const fmt = (x: ReturnType<typeof stats>) => (x ? `median ${(x.median / 1000).toFixed(2)} s, p90 ${(x.p90 / 1000).toFixed(2)} s (n=${x.n})` : 'no result');

// ---------- 1. text models ----------
async function textTtft(model: string, thinking: 'minimal' | 'off'): Promise<number[]> {
  const out: number[] = [];
  for (let r = 0; r < RUNS; r++) {
    for (const q of QUESTIONS) {
      const t = Date.now();
      try {
        const stream = await ai().models.generateContentStream({
          model,
          contents: [{ role: 'user', parts: [{ text: `Ravi: ${q}` }] }],
          config: {
            systemInstruction: `${SYSTEM}\n\n${replyInstruction('Ravi', 'English', 'they addressed you by name')}`,
            temperature: 0.4,
            abortSignal: AbortSignal.timeout(15_000),
            ...(thinking === 'minimal' ? { thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL } } : { thinkingConfig: { thinkingBudget: 0 } }),
          },
        });
        for await (const c of stream) {
          if (c.text) {
            out.push(Date.now() - t);
            break;
          }
        }
      } catch (err) {
        console.log(`    ${model}/${thinking}: ${String((err as Error).message).slice(0, 100)}`);
        break;
      }
    }
  }
  return out;
}

// ---------- 2. Live speech-to-speech ----------
async function speech16k(text: string): Promise<Buffer> {
  const res = await fetch('https://api.deepgram.com/v1/speak?model=aura-2-thalia-en&encoding=linear16&sample_rate=16000&container=none', {
    method: 'POST', headers: { Authorization: `Token ${cfg.DEEPGRAM_API_KEY}`, 'content-type': 'application/json' }, body: JSON.stringify({ text }),
  });
  if (!res.ok) throw new Error(`TTS ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

async function liveFirstAudio(model: string, audio: Buffer): Promise<number | null> {
  let endAt = 0;
  let firstAudio: number | null = null;
  let resolveDone: () => void = () => {};
  const done = new Promise<void>((r) => (resolveDone = r));
  const session = await ai().live.connect({
    model,
    config: {
      responseModalities: [Modality.AUDIO],
      systemInstruction: SYSTEM,
      // LIVE_SILENCE_MS: how much silence ends a turn (faster turn detection); unset = the model's default.
      ...(process.env['LIVE_SILENCE_MS']
        ? { realtimeInputConfig: { automaticActivityDetection: { silenceDurationMs: Number(process.env['LIVE_SILENCE_MS']), endOfSpeechSensitivity: EndSensitivity.END_SENSITIVITY_HIGH, startOfSpeechSensitivity: StartSensitivity.START_SENSITIVITY_HIGH } } }
        : {}),
    },
    callbacks: {
      onmessage: (m) => {
        const parts = m.serverContent?.modelTurn?.parts ?? [];
        if (firstAudio === null && endAt && parts.some((p) => p.inlineData?.data)) {
          firstAudio = Date.now();
          resolveDone();
        }
        if (m.serverContent?.turnComplete) resolveDone();
      },
      onerror: (e) => {
        console.log(`    ${model}: ${String((e as { message?: string }).message ?? e).slice(0, 100)}`);
        resolveDone();
      },
      onclose: () => resolveDone(),
    },
  });
  // Real-time: 20 ms chunks, then silence so the model's turn detection sees the end.
  const CHUNK = 640; // 20 ms of 16 kHz 16-bit mono
  const send = (b: Buffer) => session.sendRealtimeInput({ audio: { data: b.toString('base64'), mimeType: 'audio/pcm;rate=16000' } });
  const t0 = Date.now();
  for (let i = 0; i < audio.length; i += CHUNK) {
    send(audio.subarray(i, i + CHUNK));
    const due = t0 + ((i + CHUNK) / CHUNK) * 20;
    const wait = due - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  }
  endAt = Date.now();
  const silence = Buffer.alloc(CHUNK);
  const pump = setInterval(() => send(silence), 20);
  await Promise.race([done, new Promise((r) => setTimeout(r, 15_000))]);
  clearInterval(pump);
  session.close();
  return firstAudio !== null ? (firstAudio as number) - endAt : null;
}

console.log('1) Text models: time to the reply\'s first words (today: + speech-to-text before, + voice after)');
const textModels = process.env['TEXT_MODELS'] === '' ? [] : (process.env['TEXT_MODELS'] ?? 'gemini-3.5-flash-lite,gemini-3.1-flash-lite,gemini-2.5-flash-lite,gemini-flash-lite-latest,gemini-3.5-flash').split(',');
for (const m of textModels) {
  for (const th of ['minimal', 'off'] as const) {
    const r = await textTtft(m, th);
    console.log(`  ${m.padEnd(28)} thinking ${th.padEnd(7)} ${fmt(stats(r))}`);
  }
}

console.log('\n2) Live speech-to-speech: end of speech → first audio back');
const audio = await Promise.all(QUESTIONS.map(speech16k));
const liveModels = (process.env['LIVE_MODELS'] ?? 'gemini-3.8-live,gemini-3.1-flash-live-preview,gemini-2.5-flash-native-audio-latest').split(',');
for (const m of liveModels) {
  const r: number[] = [];
  for (let run = 0; run < RUNS; run++) {
    for (const a of audio) {
      const ms = await liveFirstAudio(m, a).catch((err) => {
        console.log(`    ${m}: ${String((err as Error).message).slice(0, 120)}`);
        return null;
      });
      if (ms !== null) r.push(ms);
    }
  }
  console.log(`  ${m.padEnd(40)} ${fmt(stats(r))}`);
}
process.exit(0);
