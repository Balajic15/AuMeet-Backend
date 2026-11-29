/*
 * Evidence files for Jira issues: identified by their content (magic bytes), not by the name or the type the
 * browser claims. Images, videos, PDFs, plain text / logs and zip archives are accepted; anything else (executables,
 * scripts, office macros …) is refused. Size limits are enforced by the upload itself.
 */

export type EvidenceKind = 'image' | 'video' | 'document' | 'text' | 'archive';

export interface CheckedFile {
  mime: string;
  kind: EvidenceKind;
}

const starts = (b: Buffer, bytes: number[], at = 0) => bytes.every((x, i) => b[at + i] === x);

export function checkEvidenceFile(name: string, data: Buffer): CheckedFile | { error: string } {
  if (!data.length) return { error: 'The file is empty.' };
  if (starts(data, [0x89, 0x50, 0x4e, 0x47])) return { mime: 'image/png', kind: 'image' };
  if (starts(data, [0xff, 0xd8, 0xff])) return { mime: 'image/jpeg', kind: 'image' };
  if (starts(data, [0x47, 0x49, 0x46, 0x38])) return { mime: 'image/gif', kind: 'image' };
  if (starts(data, [0x52, 0x49, 0x46, 0x46]) && starts(data, [0x57, 0x45, 0x42, 0x50], 8)) return { mime: 'image/webp', kind: 'image' };
  if (starts(data, [0x25, 0x50, 0x44, 0x46])) return { mime: 'application/pdf', kind: 'document' };
  if (starts(data, [0x1a, 0x45, 0xdf, 0xa3])) return { mime: 'video/webm', kind: 'video' };
  if (starts(data, [0x66, 0x74, 0x79, 0x70], 4)) {
    const brand = data.subarray(8, 12).toString('latin1');
    return { mime: brand.startsWith('qt') ? 'video/quicktime' : 'video/mp4', kind: 'video' };
  }
  if (starts(data, [0x50, 0x4b, 0x03, 0x04])) {
    // Office documents are zips too; only plain .zip archives are accepted as such.
    return /\.zip$/i.test(name) ? { mime: 'application/zip', kind: 'archive' } : { error: 'Only .zip archives are accepted (no office documents with macros).' };
  }
  // Plain text: valid UTF-8 without NUL bytes in the first 64 KB.
  const head = data.subarray(0, 65536);
  if (!head.includes(0) && Buffer.from(head.toString('utf8'), 'utf8').equals(head) === true) {
    const ext = /\.(json|csv|log|txt|md|har|xml|yaml|yml)$/i.exec(name)?.[1]?.toLowerCase();
    const mime = ext === 'json' || ext === 'har' ? 'application/json' : ext === 'csv' ? 'text/csv' : ext === 'xml' ? 'application/xml' : 'text/plain';
    return { mime, kind: 'text' };
  }
  return { error: 'This file type cannot be attached. Use an image, video, PDF, text/log file or .zip.' };
}
