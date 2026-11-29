/**
 * How many meetings have people in them right now (asks LiveKit):  node dist/scripts/live-rooms.js
 * Exit code 0 = none, 10 = some (listed), 2 = LiveKit could not be asked. deploy/deploy.sh uses it to make sure a
 * deploy that changes the agent ↔ server protocol happens with no live meetings.
 */
import { RoomServiceClient } from 'livekit-server-sdk';
import { env } from '../config/env.js';

const url = env.LIVEKIT_URL.replace(/^ws/, 'http');
try {
  const svc = new RoomServiceClient(url, env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET);
  const live: string[] = [];
  for (const r of await svc.listRooms()) {
    // People only: the AI (kind 4) and recorders (kind 2) alone are not a meeting.
    const people = (await svc.listParticipants(r.name)).filter((p) => Number(p.kind) !== 4 && Number(p.kind) !== 2);
    if (people.length) {
      live.push(r.name);
      console.log(`${r.name}: ${people.length} participant(s)`);
    }
  }
  console.log(`${live.length} live meeting(s)`);
  process.exit(live.length ? 10 : 0);
} catch (err) {
  console.error(`LiveKit could not be asked: ${(err as Error).message}`);
  process.exit(2);
}
