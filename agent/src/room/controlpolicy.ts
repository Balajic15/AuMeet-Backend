/*
 * Who may direct the AI to use the call's host controls, and on whom.
 *
 *  - Only the call's host or a co-host may direct it. Anyone else is told to ask the host; the host's own "yes"
 *    (they are then the one asking) is what lets it happen.
 *  - Controls that cannot easily be taken back (removing someone, ending the meeting, giving away the host role …)
 *    need the asker's confirmation first.
 *  - People are found by name: exact, then first name, then part of the name; "me" is the asker. Several matches
 *    are never guessed between.
 */
import { CONTROL_ACTIONS, type ControlAction, type ControlState } from './types.js';

/** Controls that need the asker's "yes, I'm sure" first. */
export const CONFIRM_FIRST: ReadonlySet<ControlAction> = new Set<ControlAction>(['remove', 'remove_from_waiting_room', 'put_in_waiting_room', 'end_meeting', 'make_host', 'revoke_cohost']);

export type ControlDecision =
  | { go: true; target: { identity?: string; waitingId?: number }; who: string; asker: string }
  | { go: false; say: string };

/** Names → people: exact, then first name, then part of the name. */
export function matchName<T extends { name: string }>(list: T[], wanted: string): T[] {
  const w = wanted.trim().toLowerCase();
  if (!w) return [];
  const exact = list.filter((x) => x.name.toLowerCase() === w);
  if (exact.length) return exact;
  const first = list.filter((x) => x.name.toLowerCase().split(/\s+/)[0] === w.split(/\s+/)[0]);
  if (first.length) return first;
  return list.filter((x) => x.name.toLowerCase().includes(w));
}

export function decideControl(st: ControlState, askerIdentity: string | null, action: ControlAction, person: string, confirmed: boolean): ControlDecision {
  const asker = askerIdentity ? st.people.find((p) => p.identity === askerIdentity) : undefined;
  if (!asker || asker.role === 'none') {
    const hosts = st.people.filter((p) => p.role === 'host').map((p) => p.name);
    return { go: false, say: `Not done: ${asker?.name ?? 'the person asking'} is not the host or a co-host. Ask ${hosts.join(' or ') || 'the host'} whether to do it; do it once they agree.` };
  }
  if (CONFIRM_FIRST.has(action) && !confirmed) return { go: false, say: 'Not done yet: ask them to confirm ("are you sure?"), then call again with confirmed=true once they say yes.' };
  const needs = CONTROL_ACTIONS[action];
  if (needs === 'person') {
    const me = /^(me|myself)$/i.test(person.trim());
    const found = me ? [asker] : matchName(st.people, person);
    if (!found.length) return { go: false, say: person.trim() ? `Nobody called "${person}" is in the meeting. People here: ${st.people.map((p) => p.name).join(', ')}. Ask whom they mean.` : 'Ask whom they mean.' };
    if (found.length > 1) return { go: false, say: `Several people match "${person}": ${found.map((p) => p.name).join(', ')}. Ask which one.` };
    return { go: true, target: { identity: found[0]!.identity }, who: found[0]!.name, asker: asker.identity };
  }
  if (needs === 'waiting') {
    const found = matchName(st.waiting, person);
    if (!found.length) return { go: false, say: st.waiting.length ? `Waiting room: ${st.waiting.map((w) => w.name).join(', ')}. Ask whom they mean.` : 'Nobody is in the waiting room.' };
    if (found.length > 1) return { go: false, say: `Several people in the waiting room match "${person}": ${found.map((w) => w.name).join(', ')}. Ask which one.` };
    return { go: true, target: { waitingId: found[0]!.id }, who: found[0]!.name, asker: asker.identity };
  }
  return { go: true, target: {}, who: '', asker: asker.identity };
}
