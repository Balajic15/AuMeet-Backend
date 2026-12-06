/**
 * Security administration from the server's shell – for the first administrator and the first invitation key
 * (before anyone can reach the sign-in pages), and for emergencies:
 *
 *   node dist/scripts/security-admin.js migrate                        indexes for invitation keys; emails in old failed
 *                                                                      sign-in events → pseudonyms (idempotent)
 *   node dist/scripts/security-admin.js grant-admin <email>            make an existing account an administrator
 *   node dist/scripts/security-admin.js revoke-admin <email>
 *   node dist/scripts/security-admin.js create-invite <label> [--days 30] [--uses 1|unlimited]
 *   node dist/scripts/security-admin.js list-invites
 *   node dist/scripts/security-admin.js revoke-invite <id>
 *   node dist/scripts/security-admin.js restrictions
 *   node dist/scripts/security-admin.js lift <ip_ban|gate_cooling|account_cooling> <subject>
 *
 * In Docker: docker exec aumeet-server-1 node dist/scripts/security-admin.js <command>. A created key is printed once,
 * to this terminal only (never to the logs).
 */
import { env } from '../config/env.js';
import { connectDb, disconnectDb } from '../db.js';
import { UserModel } from '../models/User.js';
import { InvitationKeyModel, createInvitationKey, publicKey, type InvitationKey } from '../security/invites.js';
import { accountRef, liftRestriction, listRestrictions, type Restriction } from '../security/defense.js';
import { col } from '../db/stores.js';
import { audit } from '../services/audit.js';
import { RedisSecurityStore, securityStore } from '../security/store.js';

const [cmd, ...args] = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const fail = (msg: string): never => {
  console.error(msg);
  process.exit(2);
};
const record = (action: string, meta: Record<string, unknown>) => audit(null, `security.${action}`, { actorId: null, meta: { ...meta, via: 'server script' } });

await connectDb(env.MONGODB_URI);
try {
  switch (cmd) {
    case 'migrate': {
      await InvitationKeyModel.syncIndexes();
      console.log('invitation_keys indexes are in place');
      // Failed sign-ins used to keep the typed email address: replace it with the pseudonym new events use.
      const events = col<{ meta?: { email?: string } }>('audit_events');
      let scrubbed = 0;
      for await (const e of events.find({ 'meta.email': { $type: 'string' } }, { projection: { 'meta.email': 1 } })) {
        await events.updateOne({ _id: e._id }, { $set: { 'meta.account': accountRef(e.meta!.email!) }, $unset: { 'meta.email': '' } });
        scrubbed++;
      }
      console.log(`audit events: ${scrubbed} email address${scrubbed === 1 ? '' : 'es'} replaced by a pseudonym`);
      break;
    }
    case 'grant-admin':
    case 'revoke-admin': {
      const email = (args[0] ?? fail('Which account? security-admin grant-admin <email>')).toLowerCase();
      const u = await UserModel.findOneAndUpdate({ email }, cmd === 'grant-admin' ? { $set: { role: 'admin' } } : { $unset: { role: 1 } }, { returnDocument: 'after' });
      if (!u) fail('No account with that email');
      await record(cmd === 'grant-admin' ? 'admin_granted' : 'admin_revoked', { userId: u!.id });
      console.log(`${email} is ${cmd === 'grant-admin' ? 'now an administrator' : 'no longer an administrator'}`);
      break;
    }
    case 'create-invite': {
      const label = args[0] && !args[0].startsWith('--') ? args[0] : fail('Give it a label: security-admin create-invite "Design team" --days 30 --uses 10');
      const days = Number(flag('days') ?? 30);
      const usesRaw = flag('uses') ?? '1';
      const maxUses = usesRaw === 'unlimited' ? null : Number(usesRaw);
      if (!Number.isInteger(days) || days < 1 || days > 365) fail('--days must be 1–365');
      if (maxUses !== null && (!Number.isInteger(maxUses) || maxUses < 1)) fail('--uses must be a whole number or "unlimited"');
      const { key, record: k } = await createInvitationKey({ label, createdBy: null, expiresAt: new Date(Date.now() + days * 86_400_000), maxUses });
      await record('invitation_created', { invitation: String(k._id), maxUses, days });
      console.log(`Invitation "${label}" (${maxUses === null ? 'unlimited uses' : `${maxUses} use${maxUses === 1 ? '' : 's'}`}, ${days} days):`);
      console.log(`\n    ${key}\n`);
      console.log('It is shown only now. Send it to the person privately.');
      break;
    }
    case 'list-invites': {
      const keys = await InvitationKeyModel.find().sort({ createdAt: -1 }).limit(200).lean();
      for (const k of keys.map((x) => publicKey(x as InvitationKey))) {
        console.log(`${k.id}  ${k.status.padEnd(8)} ${String(k.uses).padStart(4)}/${k.maxUses ?? '∞'}  until ${k.expiresAt ? new Date(k.expiresAt).toISOString().slice(0, 10) : '—'}  ${k.label}`);
      }
      if (!keys.length) console.log('No invitation keys yet.');
      break;
    }
    case 'revoke-invite': {
      const id = args[0] ?? fail('Which invitation? security-admin revoke-invite <id>');
      const k = await InvitationKeyModel.findOneAndUpdate({ _id: id, revokedAt: null }, { $set: { revokedAt: new Date(), revokedBy: 'server script' } });
      if (!k) fail('No such active invitation');
      await record('invitation_revoked', { invitation: id });
      console.log('Revoked.');
      break;
    }
    case 'restrictions': {
      const all = await listRestrictions();
      for (const r of all) console.log(`${r.kind.padEnd(16)} ${r.subject.padEnd(28)} until ${new Date(r.untilMs).toISOString()}${r.reason ? `  (${r.reason})` : ''}`);
      if (!all.length) console.log('No active restrictions.');
      break;
    }
    case 'lift': {
      const kind = args[0] as Restriction['kind'];
      if (!['ip_ban', 'gate_cooling', 'account_cooling'].includes(kind) || !args[1]) fail('security-admin lift <ip_ban|gate_cooling|account_cooling> <subject>');
      const lifted = await liftRestriction(kind, args[1]!);
      await record('restriction_lifted', { kind, subject: args[1], wasActive: lifted });
      console.log(lifted ? 'Lifted.' : 'It was not active (nothing to lift).');
      break;
    }
    default:
      fail('Commands: migrate, grant-admin, revoke-admin, create-invite, list-invites, revoke-invite, restrictions, lift');
  }
} finally {
  await disconnectDb();
  const s = securityStore();
  if (s instanceof RedisSecurityStore) await s.close();
}
// Other connections opened on import (queues, caches) would keep a one-shot command running.
process.exit(0);
