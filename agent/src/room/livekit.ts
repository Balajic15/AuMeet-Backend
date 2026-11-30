import { AutoSubscribe, log, type JobContext, type voice } from '@livekit/agents';
import { AudioStream, ParticipantKind, RoomEvent, TrackKind, TrackSource, type RemoteParticipant, type RemoteTrack } from '@livekit/rtc-node';
import { config } from '../config.js';
import { verifyParticipant } from '../identity.js';
import { SAMPLE_RATE } from '../listener.js';
import type { Insights } from '../intel/schema.js';
import type { MeetingInfo, MeetingRoom, Person, RoomHandlers, VideoKind } from './types.js';

/*
 * AuMeet's own LiveKit rooms (the browser meeting room). Kept only until those rooms are removed – Maaya's product
 * is Zoom (room/zoom.ts). Everything here is what main.ts used to do with ctx.room directly.
 */

const CHAT_TOPIC = 'lk.chat';
/** Live notes for the meeting UI's Insights panel. */
const INSIGHTS_TOPIC = 'aumeet.insights';
/** Copilot feedback from participants: { key, kind, action: 'dismiss' | 'useful' }. */
const COPILOT_TOPIC = 'aumeet.copilot';
/** Live captions of what people say (the AI's own speech goes out on lk.transcription). */
const CAPTIONS_TOPIC = 'aumeet.captions';
const AI_STATUS_TOPIC = 'aumeet.ai-status';
/** Participant attributes: transcription opt-out, shared device, screen / camera visible to the AI. */
const ATTRS: Record<string, keyof Person> = {
  'aumeet.transcribe': 'transcribe',
  'aumeet.shared': 'shared',
  'aumeet.screenAi': 'screenAi',
  'aumeet.cameraAi': 'cameraAi',
};

export function parseDispatch(raw: string | undefined, roomName: string): MeetingInfo {
  try {
    const m = JSON.parse(raw || '{}') as Partial<MeetingInfo>;
    return { meetingCode: m.meetingCode ?? roomName, title: m.title ?? 'Meeting', proactive: m.proactive !== false };
  } catch {
    return { meetingCode: roomName, title: 'Meeting', proactive: true };
  }
}

const isHuman = (p: RemoteParticipant) => p.kind !== ParticipantKind.AGENT;

/** Account id from the token identity only; names only as the server signed them (identity.ts). */
function toPerson(p: RemoteParticipant): Person {
  const w = verifyParticipant(config().LIVEKIT_API_SECRET, p);
  const a = p.attributes ?? {};
  return {
    identity: p.identity,
    name: w.name,
    userId: w.userId,
    transcribe: a['aumeet.transcribe'] !== 'off',
    shared: a['aumeet.shared'] === '1',
    screenAi: a['aumeet.screenAi'] === 'on',
    cameraAi: a['aumeet.cameraAi'] === 'on',
  };
}

const VIDEO_SOURCE: Record<VideoKind, TrackSource> = { screen: TrackSource.SOURCE_SCREENSHARE, camera: TrackSource.SOURCE_CAMERA };

export class LiveKitRoom implements MeetingRoom {
  readonly kind = 'livekit' as const;
  readonly info: MeetingInfo;
  readonly sessionId: string;
  private h: RoomHandlers | null = null;
  private readonly logger = log();

  constructor(private readonly ctx: JobContext) {
    this.info = parseDispatch(ctx.job.metadata, ctx.job.room?.name ?? 'unknown');
    this.sessionId = ctx.job.id;
  }

  get agentIdentity(): string {
    return this.ctx.room.localParticipant?.identity ?? 'agent';
  }

  people(): Person[] {
    return [...this.ctx.room.remoteParticipants.values()].filter(isHuman).map(toPerson);
  }

  person(identity: string): Person | undefined {
    const p = this.ctx.room.remoteParticipants.get(identity);
    return p && isHuman(p) ? toPerson(p) : undefined;
  }

  async connect(h: RoomHandlers): Promise<void> {
    this.h = h;
    const room = this.ctx.room;
    room
      .on(RoomEvent.TrackSubscribed, (track, pub, p) => {
        if (!isHuman(p)) return;
        if (pub.source === TrackSource.SOURCE_SCREENSHARE && track.kind === TrackKind.KIND_VIDEO) return h.video(toPerson(p), 'screen', track);
        if (pub.source === TrackSource.SOURCE_CAMERA && track.kind === TrackKind.KIND_VIDEO) return h.video(toPerson(p), 'camera', track);
        if (track.kind === TrackKind.KIND_AUDIO && pub.source === TrackSource.SOURCE_MICROPHONE) h.audio(toPerson(p), this.audioOf(track));
      })
      .on(RoomEvent.TrackPublished, (pub, p) => {
        if (!isHuman(p)) return;
        if (pub.source === TrackSource.SOURCE_SCREENSHARE) h.changed(toPerson(p), ['screenAi']);
        if (pub.source === TrackSource.SOURCE_CAMERA) h.changed(toPerson(p), ['cameraAi']);
      })
      .on(RoomEvent.TrackUnpublished, (pub, p) => {
        if (pub.source === TrackSource.SOURCE_SCREENSHARE) h.videoEnded(p.identity, 'screen');
        if (pub.source === TrackSource.SOURCE_CAMERA) h.videoEnded(p.identity, 'camera');
      })
      .on(RoomEvent.ParticipantAttributesChanged, (changed, p) => {
        if (p.identity === room.localParticipant?.identity) return;
        const keys = Object.keys(changed).map((k) => ATTRS[k]).filter((k): k is keyof Person => !!k);
        const rp = room.remoteParticipants.get(p.identity);
        if (keys.length && rp && isHuman(rp)) h.changed(toPerson(rp), keys);
      })
      .on(RoomEvent.RoomMetadataChanged, (metadata) => h.settings(metadata))
      .on(RoomEvent.Reconnecting, () => this.logger.warn('room connection lost – reconnecting'))
      .on(RoomEvent.Reconnected, () => h.reconnected())
      .on(RoomEvent.DataReceived, (_payload, participant, _kind, topic) => {
        // The server (no participant) tells us a draft changed in the panel.
        if (topic === 'aumeet.issue' && !participant) h.issueChanged();
      })
      .on(RoomEvent.TrackUnsubscribed, (_track, pub, p) => {
        if (pub.source === TrackSource.SOURCE_MICROPHONE) h.audioEnded(p.identity);
        if (pub.source === TrackSource.SOURCE_SCREENSHARE) h.videoEnded(p.identity, 'screen');
        if (pub.source === TrackSource.SOURCE_CAMERA) h.videoEnded(p.identity, 'camera');
      })
      .on(RoomEvent.ParticipantConnected, (p) => {
        if (isHuman(p)) h.join(toPerson(p));
      })
      .on(RoomEvent.ParticipantDisconnected, (p) => {
        if (isHuman(p)) h.leave(toPerson(p));
      });

    room.registerTextStreamHandler(COPILOT_TOPIC, async (reader, from) => {
      const p = room.remoteParticipants.get(from.identity);
      if (!p || !isHuman(p)) return;
      let msg: unknown;
      try {
        msg = JSON.parse(await reader.readAll());
      } catch {
        return;
      }
      h.copilot(toPerson(p), msg);
    });
    room.registerTextStreamHandler(CHAT_TOPIC, async (reader, from) => {
      const text = await reader.readAll();
      const p = room.remoteParticipants.get(from.identity);
      if (p && isHuman(p)) h.chat(toPerson(p), text);
    });

    await this.ctx.connect(undefined, AutoSubscribe.AUDIO_ONLY);
  }

  private audioOf(track: RemoteTrack) {
    return () => new AudioStream(track, { sampleRate: SAMPLE_RATE, numChannels: 1 });
  }

  async startSession(session: voice.AgentSession, agent: voice.Agent): Promise<void> {
    await session.start({
      agent,
      room: this.ctx.room,
      inputOptions: { audioEnabled: false, textEnabled: false, closeOnDisconnect: false },
      outputOptions: { audioEnabled: true, transcriptionEnabled: true },
    });
    this.h?.settings(this.ctx.room.metadata);
  }

  relisten(identity: string): void {
    const p = this.ctx.room.remoteParticipants.get(identity);
    if (!p || !isHuman(p) || !this.h) return;
    for (const pub of p.trackPublications.values()) {
      if (pub.track && pub.source === TrackSource.SOURCE_MICROPHONE) this.h.audio(toPerson(p), this.audioOf(pub.track as RemoteTrack));
    }
  }

  wantVideo(identity: string, kind: VideoKind, want: boolean): void {
    const p = this.ctx.room.remoteParticipants.get(identity);
    for (const pub of p?.trackPublications.values() ?? []) {
      if (pub.source === VIDEO_SOURCE[kind] && pub.subscribed !== want) pub.setSubscribed(want);
    }
  }

  setName(name: string): void {
    const me = this.ctx.room.localParticipant;
    if (me && me.name !== name) void me.updateName(name).catch(() => {});
  }

  async sendInsights(insights: Insights, to?: string[]): Promise<void> {
    await this.ctx.room.localParticipant?.sendText(JSON.stringify({ type: 'insights', meetingCode: this.info.meetingCode, insights }), {
      topic: INSIGHTS_TOPIC,
      ...(to ? { destinationIdentities: to } : {}),
    });
  }

  async sendChat(text: string): Promise<void> {
    await this.ctx.room.localParticipant?.sendText(text, { topic: CHAT_TOPIC });
  }

  sendCaption(c: { id: string; identity: string; name: string; text: string; final: boolean }): void {
    void this.ctx.room.localParticipant?.sendText(JSON.stringify(c), { topic: CAPTIONS_TOPIC }).catch(() => {});
  }

  notifyStatus(state: 'error' | 'ok', reason: string): void {
    void this.ctx.room.localParticipant
      ?.publishData(new TextEncoder().encode(JSON.stringify({ type: 'ai-status', state, reason, at: Date.now() })), { topic: AI_STATUS_TOPIC, reliable: true })
      .catch(() => {});
  }

  setVision(state: string): void {
    void this.ctx.room.localParticipant?.setAttributes({ 'aumeet.vision': state }).catch(() => {});
  }

  onShutdown(cb: () => Promise<void> | void): void {
    this.ctx.addShutdownCallback(async () => {
      await cb();
    });
  }

  shutdown(reason: string): void {
    this.ctx.shutdown(reason);
  }
}
