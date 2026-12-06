/*
 * Invitation keys.
 *
 *  - Made from 160 random bits (the operating system's CSPRNG), written as AUM- plus 32 Crockford base-32 characters
 *    in groups: no sequence, timestamp or pattern to guess from.
 *  - Shown exactly once, when created. Only an HMAC-SHA-256 of the key (keyed with INVITE_KEY_PEPPER, so a copy of
 *    the database alone cannot test guesses) is stored; a key is found by that digest.
 *  - Expiry, revocation, a use limit and single use are checked and the use counted in ONE database update, so two
 *    simultaneous uses of a single-use key cannot both succeed.
 */
import { createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { Schema, Types, type InferSchemaType } from 'mongoose';
import { connectionFor } from '../db/stores.js';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // Crockford: no I, L, O, U
const KEY_BYTES = 20;
const KEY_CHARS = 32; // 160 bits / 5

const InvitationKeySchema = new Schema(
  {
    /** HMAC-SHA-256 (hex) of the normalised key. Never returned by the API. */
    keyHash: { type: String, required: true, unique: true, select: false },
    label: { type: String, required: true, trim: true, maxlength: 120 },
    createdBy: { type: String, default: null },
    expiresAt: { type: Date, default: null },
    /** null = unlimited (until expiry or revocation). */
    maxUses: { type: Number, default: null, min: 1 },
    uses: { type: Number, default: 0 },
    lastUsedAt: { type: Date, default: null },
    revokedAt: { type: Date, default: null },
    revokedBy: { type: String, default: null },
  },
  { timestamps: true, collection: 'invitation_keys' },
);
InvitationKeySchema.index({ createdAt: -1 });

export type InvitationKey = InferSchemaType<typeof InvitationKeySchema> & { _id: Types.ObjectId };
export const InvitationKeyModel = connectionFor('invitation_keys').model('InvitationKey', InvitationKeySchema);

/** The secret the key digests are keyed with: INVITE_KEY_PEPPER, else derived from JWT_SECRET. */
function pepper(): Buffer {
  const own = process.env['INVITE_KEY_PEPPER'];
  if (own && own.length >= 32) return Buffer.from(own);
  return Buffer.from(hkdfSync('sha256', process.env['JWT_SECRET'] ?? '', 'aumeet', 'invitation-key-pepper', 32));
}

/** Crockford base-32 of random bytes. */
function base32(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/** A new key, as the person receiving it will type it. */
export function generateKey(): string {
  const body = base32(randomBytes(KEY_BYTES));
  return `AUM-${body.match(/.{4}/g)!.join('-')}`;
}

/**
 * What a typed key really is: upper case, without the prefix, spaces or dashes, with the letters people confuse
 * read as the digits they look like. null when it cannot be a key (wrong length or characters).
 */
export function normalizeKey(input: string): string | null {
  const s = input
    .toUpperCase()
    .replace(/[\s-]/g, '')
    .replace(/^AUM/, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');
  if (s.length !== KEY_CHARS) return null;
  for (const c of s) if (!ALPHABET.includes(c)) return null;
  return s;
}

const digest = (label: string, normalized: string) => createHmac('sha256', pepper()).update(`${label}\0${normalized}`).digest('hex');

/** The stored form of a key. */
export const hashKey = (normalized: string) => digest('invitation-key', normalized);

/**
 * A short identifier of a typed key for counting repeated attempts with the same key across addresses. A different
 * derivation from the stored digest, truncated: never usable to find or test the key.
 */
export const keyFingerprint = (input: string) => digest('invitation-key-attempt', normalizeKey(input) ?? input.slice(0, 200)).slice(0, 20);

export interface NewKey {
  label: string;
  createdBy: string | null;
  expiresAt: Date | null;
  maxUses: number | null;
}

/** Create a key: returns the key itself (show it once) and the stored record (without the digest). */
export async function createInvitationKey(input: NewKey): Promise<{ key: string; record: InvitationKey }> {
  const key = generateKey();
  const doc = await InvitationKeyModel.create({ ...input, keyHash: hashKey(normalizeKey(key)!) });
  const { keyHash: _omit, ...record } = doc.toObject() as InvitationKey & { keyHash?: string };
  return { key, record: record as InvitationKey };
}

export type KeyCheck = { ok: true; id: string; label: string } | { ok: false };

/**
 * Use a key: valid only when it exists, is not revoked or expired and has uses left – checked and counted in one
 * atomic update. The same answer for every kind of invalid key (nothing to learn from it).
 */
export async function useInvitationKey(input: string): Promise<KeyCheck> {
  const normalized = normalizeKey(input);
  // Same work whether or not the input could be a key.
  const wanted = hashKey(normalized ?? `invalid:${input.slice(0, 200)}`);
  if (!normalized) return { ok: false };
  const now = new Date();
  const doc = await InvitationKeyModel.findOneAndUpdate(
    {
      keyHash: wanted,
      revokedAt: null,
      $and: [
        { $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }] },
        { $or: [{ maxUses: null }, { $expr: { $lt: ['$uses', '$maxUses'] } }] },
      ],
    },
    { $inc: { uses: 1 }, $set: { lastUsedAt: now } },
    { returnDocument: 'after', projection: { keyHash: 1, label: 1 } },
  ).lean();
  if (!doc) return { ok: false };
  // The lookup was by digest; compare once more in constant time (defence in depth).
  const a = Buffer.from(String(doc.keyHash), 'hex');
  const b = Buffer.from(wanted, 'hex');
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false };
  return { ok: true, id: String(doc._id), label: doc.label };
}

/** For the admin page: never the digest. */
export function publicKey(k: InvitationKey, now = Date.now()) {
  const status = k.revokedAt
    ? 'revoked'
    : k.expiresAt && new Date(k.expiresAt).getTime() <= now
      ? 'expired'
      : k.maxUses !== null && k.maxUses !== undefined && k.uses >= k.maxUses
        ? 'used_up'
        : 'active';
  return {
    id: String(k._id),
    label: k.label,
    status,
    uses: k.uses,
    maxUses: k.maxUses ?? null,
    expiresAt: k.expiresAt ?? null,
    lastUsedAt: k.lastUsedAt ?? null,
    createdAt: (k as { createdAt?: Date }).createdAt ?? null,
    createdBy: k.createdBy ?? null,
    revokedAt: k.revokedAt ?? null,
  };
}
