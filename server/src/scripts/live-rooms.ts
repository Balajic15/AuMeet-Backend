/**
 * How many meetings are running right now:  node dist/scripts/live-rooms.js
 *   - Zoom meetings Maaya is in (her bot reported in the last two minutes; asks MongoDB), and
 *   - AuMeet rooms with people in them (asks LiveKit; skipped when LiveKit is not configured).
 * Exit code 0 = none, 10 = some (listed), 2 = could not be asked. deploy/deploy.sh --idle-only uses it to make sure a
 * deploy that changes the agent ↔ server protocol happens with no live meetings.
 */
import { RoomServiceClient } from 'livekit-server-sdk';
import { env } from '../config/env.js';
import { connectDb, disconnectDb } from '../db.js';
import { MeetingModel } from '../models/Meeting.js';

const live: string[] = [];
try {
  await connectDb(env.MONGODB_URI);
  const recent = new Date(Date.now() - 2 * 60_000);
  const zoom = await MeetingModel.find({
    platform: 'zoom',
    'zoom.bot.status': { $in: ['joining', 'waiting_host', 'waiting_room', 'waiting_permission', 'in_meeting', 'leaving'] },
    'zoom.bot.updatedAt': { $gt: recent },
  })
    .select({ code: 1, title: 1 })
    .lean();
  for (const m of zoom) {
    live.push(m.code);
    console.log(`${m.code}: Maaya is in the Zoom meeting "${m.title}"`);
  }
  await disconnectDb();
} catch (err) {
  console.error(`MongoDB could not be asked: ${(err as Error).message}`);
  process.exit(2);
}

if (env.LIVEKIT_URL && env.LIVEKIT_API_KEY && env.LIVEKIT_API_SECRET) {
  try {
    const svc = new RoomServiceClient(env.LIVEKIT_URL.replace(/^ws/, 'http'), env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET);
    for (const r of await svc.listRooms()) {
      // People only: the AI (kind 4) and recorders (kind 2) alone are not a meeting.
      const people = (await svc.listParticipants(r.name)).filter((p) => Number(p.kind) !== 4 && Number(p.kind) !== 2);
      if (people.length) {
        live.push(r.name);
        console.log(`${r.name}: ${people.length} participant(s)`);
      }
    }
  } catch (err) {
    console.error(`LiveKit could not be asked: ${(err as Error).message}`);
    process.exit(2);
  }
}

console.log(`${live.length} live meeting(s)`);
process.exit(live.length ? 10 : 0);
