// Downloads the speaker-embedding model used to tell voices apart on shared devices (src/speakerembed.ts):
// WeSpeaker ResNet34 trained on VoxCeleb (ONNX, ~26 MB, licence CC-BY-4.0, https://github.com/wenet-e2e/wespeaker).
// Verified by SHA-256. Idempotent.  node scripts/download-speaker-model.mjs [target]
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const URL_ = 'https://huggingface.co/Wespeaker/wespeaker-voxceleb-resnet34-LM/resolve/main/voxceleb_resnet34_LM.onnx';
const SHA256 = '7bb2f06e9df17cdf1ef14ee8a15ab08ed28e8d0ef5054ee135741560df2ec068';
const target = process.argv[2] ?? fileURLToPath(new URL('../models/wespeaker-resnet34.onnx', import.meta.url));
const sha = (b) => createHash('sha256').update(b).digest('hex');

if (existsSync(target) && sha(readFileSync(target)) === SHA256) {
  console.log(`speaker model present: ${target}`);
  process.exit(0);
}
const res = await fetch(URL_);
if (!res.ok) {
  console.error(`speaker model download failed: HTTP ${res.status}`);
  process.exit(1);
}
const buf = Buffer.from(await res.arrayBuffer());
if (sha(buf) !== SHA256) {
  console.error('speaker model checksum mismatch – not saved');
  process.exit(1);
}
mkdirSync(dirname(target), { recursive: true });
writeFileSync(target, buf);
console.log(`speaker model saved: ${target} (${buf.length} bytes)`);
