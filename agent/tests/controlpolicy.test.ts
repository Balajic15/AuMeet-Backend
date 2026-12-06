import { describe, expect, it } from 'vitest';
import { decideControl, matchName } from '../src/room/controlpolicy.js';
import type { ControlState } from '../src/room/types.js';

const st: ControlState = {
  selfRole: 'cohost',
  people: [
    { identity: 'zoom:1', name: 'Ravi Kumar', role: 'host', handRaised: false },
    { identity: 'zoom:2', name: 'Asha Rao', role: 'cohost', handRaised: false },
    { identity: 'zoom:3', name: 'Ravi Shankar', role: 'none', handRaised: true },
    { identity: 'zoom:4', name: 'Priya', role: 'none', handRaised: false },
  ],
  waiting: [{ id: 77, name: 'Meera' }],
};

describe('who may direct the AI to run the call', () => {
  it('only the host or a co-host; anyone else is told to ask the host', () => {
    const d = decideControl(st, 'zoom:4', 'mute_all', '', false);
    expect(d).toMatchObject({ go: false });
    expect(!d.go && d.say).toMatch(/Priya is not the host.*Ask Ravi Kumar/);
    expect(decideControl(st, null, 'mute_all', '', false).go).toBe(false);
    expect(decideControl(st, 'zoom:9', 'mute_all', '', false).go).toBe(false); // somebody not in the call
    expect(decideControl(st, 'zoom:1', 'mute_all', '', false)).toEqual({ go: true, target: {}, who: '', asker: 'zoom:1' });
    expect(decideControl(st, 'zoom:2', 'lock', '', false).go).toBe(true);
  });

  it('asks for confirmation before what cannot be taken back', () => {
    for (const a of ['remove', 'end_meeting', 'make_host', 'put_in_waiting_room', 'remove_from_waiting_room', 'revoke_cohost'] as const) {
      expect(decideControl(st, 'zoom:1', a, 'Priya', false)).toMatchObject({ go: false, say: expect.stringMatching(/confirm/) });
    }
    expect(decideControl(st, 'zoom:1', 'remove', 'Priya', true)).toEqual({ go: true, target: { identity: 'zoom:4' }, who: 'Priya', asker: 'zoom:1' });
  });

  it('finds people by name, never guesses between two, and knows "me"', () => {
    expect(decideControl(st, 'zoom:1', 'mute', 'priya', false)).toMatchObject({ go: true, target: { identity: 'zoom:4' } });
    expect(decideControl(st, 'zoom:1', 'mute', 'Ravi Shankar', false)).toMatchObject({ go: true, target: { identity: 'zoom:3' } });
    const two = decideControl(st, 'zoom:1', 'mute', 'Ravi', false);
    expect(!two.go && two.say).toMatch(/Several people match "Ravi": Ravi Kumar, Ravi Shankar/);
    expect(decideControl(st, 'zoom:2', 'spotlight', 'me', false)).toMatchObject({ go: true, target: { identity: 'zoom:2' }, who: 'Asha Rao' });
    expect(decideControl(st, 'zoom:1', 'mute', 'Zed', false)).toMatchObject({ go: false, say: expect.stringMatching(/Nobody called "Zed"/) });
    expect(decideControl(st, 'zoom:1', 'mute', '', false)).toMatchObject({ go: false });
  });

  it('admits from the waiting room by name', () => {
    expect(decideControl(st, 'zoom:1', 'admit', 'meera', false)).toMatchObject({ go: true, target: { waitingId: 77 }, who: 'Meera' });
    expect(decideControl({ ...st, waiting: [] }, 'zoom:1', 'admit', 'Meera', false)).toMatchObject({ go: false, say: 'Nobody is in the waiting room.' });
  });

  it('matches names exactly first, then by first name, then by part', () => {
    const list = [{ name: 'Ann' }, { name: 'Anna Lee' }, { name: 'Joanna' }];
    expect(matchName(list, 'ann')).toEqual([{ name: 'Ann' }]);
    expect(matchName(list, 'anna')).toEqual([{ name: 'Anna Lee' }]);
    expect(matchName(list, 'oan')).toEqual([{ name: 'Joanna' }]);
  });
});
