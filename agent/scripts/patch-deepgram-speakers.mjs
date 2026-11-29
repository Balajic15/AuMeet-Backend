// @livekit/agents-plugin-deepgram 1.10.1 asks Deepgram for speaker diarization (diarize: true) but drops the
// per-word `speaker` from the result, so `speakerId` is always undefined and shared devices could never tell
// voices apart. This adds `speakerId` (the speaker of most of the words) to the live transcription data.
// Idempotent; fails loudly if the plugin's code is not what it expects (e.g. after an upgrade).
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const MARK = '/* aumeet: speakerId */';
import { fileURLToPath } from 'node:url';
const candidate = fileURLToPath(new URL('../node_modules/@livekit/agents-plugin-deepgram/', import.meta.url));
const pkgDir = existsSync(`${candidate}package.json`) ? candidate : null;
if (!pkgDir) {
  console.log('deepgram plugin not installed – nothing to patch');
  process.exit(0);
}
const version = JSON.parse(readFileSync(`${pkgDir}package.json`, 'utf8')).version;
const anchor = 'startTime: wordsData.length ? wordsData[0]["start"] + startTimeOffset : startTimeOffset,';
const insert = `${anchor}\n      ${MARK} speakerId: (() => { const c = {}; for (const w of wordsData) if (w["speaker"] !== undefined && w["speaker"] !== null) c[w["speaker"]] = (c[w["speaker"]] ?? 0) + 1; const top = Object.entries(c).sort((a, b) => b[1] - a[1])[0]; return top ? String(top[0]) : null; })(),`;
let patched = 0;
for (const f of ['dist/stt.js', 'dist/stt.cjs']) {
  const file = `${pkgDir}${f}`;
  if (!existsSync(file)) continue;
  const src = readFileSync(file, 'utf8');
  if (src.includes(MARK)) { patched++; continue; }
  if (!src.includes(anchor)) {
    console.error(`patch-deepgram-speakers: unexpected code in ${f} (plugin ${version}) – update the patch`);
    process.exit(1);
  }
  writeFileSync(file, src.replace(anchor, insert));
  patched++;
}
console.log(`deepgram speaker ids: ${patched} file(s) patched (plugin ${version})`);
