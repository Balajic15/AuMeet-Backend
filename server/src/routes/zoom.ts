import { Router } from 'express';
import { z } from 'zod';
import { env } from '../config/env.js';
import { requireAuth } from '../middleware/auth.js';
import { MeetingModel, toPublicMeeting } from '../models/Meeting.js';
import { UserModel } from '../models/User.js';
import { IntegrationError } from '../integrations/errors.js';
import { parseZoomLink, zoomConfigured, zoomReady } from '../integrations/zoom.js';
import { encryptSecret } from '../services/secrets.js';
import { generateMeetingCode, MEETING_CODE_RE } from '../utils/meetingCode.js';
import { badRequest, conflict, forbidden, gone, notFound } from '../utils/httpError.js';

/*
 * Maaya in Zoom calls (the browser side; the bot uses /api/internal/zoom/*):
 *   POST /api/zoom/meetings            – add a Zoom meeting by invite link (+ optional passcode); becomes an AuMeet
 *                                        meeting whose notes, memory and follow-through work as usual
 *   POST /api/zoom/meetings/:code/send – the host asks Maaya to join now (they must be in the Zoom call: Zoom only
 *                                        lets the bot in on behalf of a connected user who is present)
 *   POST /api/zoom/meetings/:code/leave
 */
const router = Router();
router.use(requireAuth);

const AddBody = z.object({
  link: z.string().trim().min(1).max(500),
  passcode: z.string().trim().max(64).optional(),
  title: z.string().trim().max(120).optional(),
  scheduledFor: z.coerce.date().optional(),
});

async function verified(userId: string) {
  if (!env.REQUIRE_EMAIL_VERIFICATION) return;
  const u = await UserModel.findById(userId).select({ emailVerified: 1 }).lean();
  if (!u?.emailVerified) throw forbidden('Please verify your email address first.');
}

async function hostedZoomMeeting(code: string, userId: string) {
  if (!MEETING_CODE_RE.test(code)) throw notFound('Meeting not found');
  const m = await MeetingModel.findOne({ code, platform: 'zoom' });
  if (!m) throw notFound('Meeting not found');
  if (m.host.toString() !== userId) throw forbidden('Only the person who added this Zoom meeting can do this');
  return m;
}

router.post('/meetings', async (req, res) => {
  if (!zoomConfigured()) throw notFound('Zoom is not configured on this server');
  await verified(req.auth!.sub);
  const body = AddBody.parse(req.body ?? {});
  let link;
  try {
    link = parseZoomLink(body.link);
  } catch (err) {
    throw badRequest(err instanceof IntegrationError ? err.message : 'That is not a Zoom meeting link');
  }
  // Adding the same Zoom meeting twice returns the existing one (its notes and memory stay together).
  const existing = await MeetingModel.findOne({ host: req.auth!.sub, platform: 'zoom', 'zoom.meetingNumber': link.meetingNumber, status: { $ne: 'ended' } });
  if (existing) return void res.json({ meeting: toPublicMeeting(existing), existing: true });

  const secret = encryptSecret({ passcode: body.passcode ?? '', linkPwd: link.linkPwd });
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const meeting = await MeetingModel.create({
        code: generateMeetingCode(),
        title: body.title || `Zoom meeting ${link.meetingNumber.replace(/(\d{3})(\d{3,4})(\d{4})/, '$1 $2 $3')}`,
        host: req.auth!.sub,
        scheduledFor: body.scheduledFor,
        platform: 'zoom',
        // Nobody joins an AuMeet room for a Zoom meeting: only the bridge does.
        settings: { allowGuests: false },
        zoom: { meetingNumber: link.meetingNumber, joinUrl: link.joinUrl, secret, bot: { status: 'idle' } },
      });
      res.locals['auditMeeting'] = meeting.code;
      return void res.status(201).json({ meeting: toPublicMeeting(meeting) });
    } catch (err) {
      if ((err as { code?: number }).code !== 11000) throw err;
    }
  }
  throw new Error('Could not allocate a unique meeting code');
});

router.post('/meetings/:code/send', async (req, res) => {
  const m = await hostedZoomMeeting(String(req.params.code), req.auth!.sub);
  if (m.status === 'ended') throw gone('This meeting has ended');
  if (m.settings?.aiEnabled === false) throw conflict('The AI is turned off for this meeting');
  if (!(await zoomReady(req.auth!.sub))) throw conflict('Connect your Zoom account in Settings first');
  const busy = ['requested', 'joining', 'waiting_host', 'waiting_room', 'waiting_permission', 'in_meeting'];
  if (!busy.includes(m.zoom?.bot?.status ?? 'idle')) {
    await MeetingModel.updateOne(
      { _id: m._id },
      { $set: { 'zoom.invitedBy': req.auth!.sub, 'zoom.bot.status': 'requested', 'zoom.bot.updatedAt': new Date() }, $unset: { 'zoom.bot.error': 1 } },
    );
  }
  res.status(202).json({ meeting: toPublicMeeting((await MeetingModel.findById(m._id))!) });
});

router.post('/meetings/:code/leave', async (req, res) => {
  const m = await hostedZoomMeeting(String(req.params.code), req.auth!.sub);
  const status = m.zoom?.bot?.status ?? 'idle';
  // Not claimed yet: cancel outright. In the call: the bot sees `leaving` on its next report and hangs up.
  const next = status === 'requested' ? 'idle' : ['joining', 'waiting_host', 'waiting_room', 'waiting_permission', 'in_meeting'].includes(status) ? 'leaving' : status;
  if (next !== status) await MeetingModel.updateOne({ _id: m._id }, { $set: { 'zoom.bot.status': next, 'zoom.bot.updatedAt': new Date() } });
  res.json({ meeting: toPublicMeeting((await MeetingModel.findById(m._id))!) });
});

export default router;
