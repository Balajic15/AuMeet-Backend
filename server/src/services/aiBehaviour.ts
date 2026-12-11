import { col } from '../db/stores.js';
import { logger } from '../logger.js';
import { availableProviders } from '../ai/gemini.js';
import { badRequest } from '../utils/httpError.js';
import { MeetingModel } from '../models/Meeting.js';
import { UserModel } from '../models/User.js';
import {
  applyOverrides,
  Behaviour,
  BEHAVIOUR_SCHEMA_VERSION,
  BehaviourOverride,
  mergeLayers,
  SEED,
  storedSettings,
  systemDefault,
} from '../../../shared/behaviour/schema.js';

/*
 * The AI's behaviour is data: a system default in MongoDB (`ai_profiles`, _id "default"), the host's account default
 * (users.aiBehaviour) and a per-meeting override (meetings.aiBehaviour). The schema, the seed and how the layers
 * combine are in shared/behaviour/schema.ts – the agent resolves a meeting's settings with the same code.
 */

export { Behaviour, BehaviourOverride, mergeLayers };

type Plain = Record<string, unknown>;

const profiles = () => col<{ _id: string } & Plain>('ai_profiles');

let warnedNewer = false;
let warnedDamaged = false;
/** A default profile written by a newer AuMeet (after a rollback): said once, with what to do. */
function warnNewer(version: number | null): void {
  if (warnedNewer) return;
  warnedNewer = true;
  logger.error(
    { storedVersion: version, understood: BEHAVIOUR_SCHEMA_VERSION },
    'AI settings: the stored default profile was written by a newer AuMeet. Settings this version does not know are ignored and the profile is left as it is; deploy the newer version again to use them.',
  );
}

/**
 * Fill an empty database with the seed profile. An existing profile is never overwritten; settings added in a newer
 * version (missing from the stored profile) are filled in from the seed, and the profile is marked with the schema
 * version it now fits. A profile written by a newer version is left alone.
 */
export async function ensureDefaultProfile(): Promise<void> {
  const res = await profiles().updateOne({ _id: 'default' }, { $setOnInsert: { ...SEED, schemaVersion: BEHAVIOUR_SCHEMA_VERSION } }, { upsert: true });
  if (res.upsertedCount) {
    logger.info('AI behaviour: default profile created from the seed');
    return;
  }
  const doc = await profiles().findOne({ _id: 'default' });
  const system = systemDefault(doc);
  if (system.newerSchema) return warnNewer(system.storedVersion);
  const { settings: stored } = storedSettings(doc);
  // Stored values win; only settings the stored profile does not have yet are taken from the seed (also optional
  // ones, so they show up in the settings and can be changed).
  const filled = Behaviour.safeParse(mergeLayers(SEED, stored));
  if (!filled.success) {
    // Once per process: defaultBehaviour() comes back here on every read while the profile stays damaged.
    if (!warnedDamaged) logger.error({ issues: system.issues }, 'AI behaviour: the stored default profile is not valid – meetings use the seed until it is fixed');
    warnedDamaged = true;
    return;
  }
  const missing = JSON.stringify(filled.data) !== JSON.stringify(stored);
  if (!missing && system.storedVersion === BEHAVIOUR_SCHEMA_VERSION) return;
  await profiles().replaceOne({ _id: 'default' }, { ...filled.data, schemaVersion: BEHAVIOUR_SCHEMA_VERSION });
  logger.info(missing ? 'AI behaviour: new settings added to the stored default profile' : `AI behaviour: default profile marked as schema version ${BEHAVIOUR_SCHEMA_VERSION}`);
}

/** The system default (the stored profile over the seed); a missing or damaged profile is restored from the seed. */
export async function defaultBehaviour(): Promise<Behaviour> {
  const doc = await profiles().findOne({ _id: 'default' });
  const system = systemDefault(doc);
  if (system.newerSchema) warnNewer(system.storedVersion);
  // Missing or damaged in the database: restore from the seed rather than run without a profile.
  if (system.fromSeed) await ensureDefaultProfile();
  return system.behaviour;
}

/** The settings in effect: base ← each override in turn; a layer that would make them invalid is left out (logged). */
export function resolve(base: Behaviour, ...overrides: unknown[]): Behaviour {
  const { behaviour, skipped } = applyOverrides(base, ...overrides);
  if (skipped.length) logger.warn({ skipped }, 'AI behaviour: a stored settings layer is not valid and was left out');
  return behaviour;
}

/**
 * A new or changed layer fits when it applies over the layers below it as they resolve (a stale layer below, which
 * is left out when the meeting runs, does not block the edit).
 */
export function layerFits(base: Behaviour, below: unknown[], layer: unknown): boolean {
  const { skipped } = applyOverrides(base, ...below, layer);
  return !skipped.some((s) => s.layer === below.length);
}

/**
 * A newly chosen AI provider must be "auto" or one this server has a key for. Called only when the choice changes, so a
 * stored choice whose key was later removed (meetings then run on Automatic) never blocks other edits.
 */
export function assertProviderChoice(b: { provider?: string } | null | undefined): void {
  const id = b?.provider;
  if (!id || id === 'auto') return;
  if (!availableProviders().some((p) => p.id === id)) throw badRequest('That AI provider is not available on this server');
}

/** The AI provider a meeting runs on (system default ← host ← meeting); null for Automatic or an unknown meeting. */
export async function meetingProvider(code: string): Promise<string | null> {
  const meeting = await MeetingModel.findOne({ code }).select({ host: 1, aiBehaviour: 1 }).lean();
  if (!meeting) return null;
  const host = await UserModel.findById(meeting.host).select({ aiBehaviour: 1 }).lean();
  // Resolved exactly as the agent resolves the meeting's settings (shared/behaviour/schema.ts).
  const provider = resolve(await defaultBehaviour(), (host as { aiBehaviour?: unknown } | null)?.aiBehaviour, (meeting as { aiBehaviour?: unknown }).aiBehaviour).provider;
  return provider && provider !== 'auto' ? provider : null;
}
