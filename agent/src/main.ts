import { fileURLToPath } from 'node:url';
import {
  AutoSubscribe,
  ServerOptions,
  cli,
  defineAgent,
  llm,
  log,
  stt,
  voice,
  type JobContext,
  type JobProcess,
  type JobRequest,
  type VAD,
} from '@livekit/agents';
import * as cartesia from '@livekit/agents-plugin-cartesia';
import * as deepgram from '@livekit/agents-plugin-deepgram';
import * as google from '@livekit/agents-plugin-google';
import * as openai from '@livekit/agents-plugin-openai';
import { openAiFromEnv, ProviderRouter, type StructuredFn } from './ai/providers.js';
import { skipLocalTurnDetector } from './process-budget.js';
import * as silero from '@livekit/agents-plugin-silero';
import {
  ParticipantKind,
  RoomEvent,
  TrackKind,
  TrackSource,
  type RemoteParticipant,
  type RemoteTrack,
  type RemoteTrackPublication,
} from '@livekit/rtc-node';
import { geminiStructured, parseModels } from './gemini.js';
import { geminiKeysFromEnv, modelsForTask } from './ai/pool.js';
import { UsageMeter } from './ai/usage.js';
import { ThinkingLevel } from '@google/genai';
import { Moderator } from './intervene/moderator.js';
import { geminiBrain } from './brain.js';
import { geminiRouter } from './router.js';
import { loadBehaviour, wakeMatcher, type Behaviour } from './behaviour.js';
import { loadLearning, recordReaction, type IntentStats } from './learning.js';
import { AGENT_DISPLAY_NAME, config, tileName } from './config.js';
import { verifyParticipant } from './identity.js';
import { ScreenWatcher } from './screen/watcher.js';
import { renderScreen, ScreenIntel, type ScreenPolicy } from './screen/vision.js';
import { downscale, encodePng } from './screen/image.js';
import { CameraIntel, DEFAULT_CAMERA_POLICY, renderCamera, type CameraPolicy } from './screen/camera.js';
import { IssueDesk } from './jira/flow.js';
import { internalClient } from './jira/server.js';
import { OrgMemory } from './orgmemory.js';
import { VoiceMeter } from './voicemetrics.js';
import { TurnGate } from './turngate.js';
import { hostname } from 'node:os';
import { fence } from './untrusted.js';
import { languageName, voiceLanguage } from './language.js';
import { ParticipantListener } from './listener.js';
import { chatReplyInstruction, meetingInstructions, notesSection, replyInstruction, type MeetingInfo } from './prompts.js';
import { greetInstruction } from './prompts.js';
import { ReplyQueue } from './replyqueue.js';
import { getAssistantName, MeetingTranscript, recoverSpool, setAssistantName, TranscriptSink, type Utterance } from './transcript.js';
import { SharedDeviceVoices } from './voices.js';
import { SpeakerEmbedder } from './speakerembed.js';
import { emptyPrep, loadPrep, renderPrep, type MeetingPrep } from './prep.js';
import { connectMongo } from './db.js';
import { earlierSessionsBrief, historySearcher } from './memory.js';
import { FOLLOW_UP_ITEM, loadContinuity, renderCarryover, type Continuity } from './carryover.js';
import { loadLessons } from './lessons.js';
import { z } from 'zod';
import { MeetingAnalyzer } from './intel/analyzer.js';
import { geminiAnalyzer } from './intel/gemini.js';
import { geminiCopilot } from './intel/copilot.js';
import type { Person } from './intel/normalize.js';
import { renderNotes } from './intel/render.js';
import type { Insights } from './intel/schema.js';
import { InsightsStore } from './intel/store.js';

const CHAT_TOPIC = 'lk.chat';
/** Live notes for the meeting UI's Insights panel. */
const INSIGHTS_TOPIC = 'aumeet.insights';
/** Copilot feedback from participants: { key, kind, action: 'dismiss' | 'useful' }. */
const COPILOT_TOPIC = 'aumeet.copilot';
/** Live captions of what people say (the AI's own speech goes out on lk.transcription). */
const CAPTIONS_TOPIC = 'aumeet.captions';
const CAPTION_THROTTLE_MS = 250;
/** Participant attribute: 'off' = this person opted out of transcription (set in the lobby or the room). */
const TRANSCRIBE_ATTR = 'aumeet.transcribe';
/** Participant attribute: '1' = several people speak through this device (enables speaker separation). */
const SHARED_ATTR = 'aumeet.shared';
/** How long the AI stays after the last person leaves (they may just be reconnecting). */
const EMPTY_ROOM_GRACE_MS = 60_000;
/** Keep the model's view of the meeting bounded. */
const MAX_CONTEXT_ITEMS = 120;

interface ProcData extends Record<string, unknown> {
  vad: VAD;
}

interface DispatchInfo extends MeetingInfo {
  /** Host setting: may the AI speak up without being asked? */
  proactive: boolean;
}

function parseDispatch(raw: string | undefined, roomName: string): DispatchInfo {
  try {
    const m = JSON.parse(raw || '{}') as Partial<DispatchInfo>;
    return { meetingCode: m.meetingCode ?? roomName, title: m.title ?? 'Meeting', proactive: m.proactive !== false };
  } catch {
    return { meetingCode: roomName, title: 'Meeting', proactive: true };
  }
}

/** Account id from the token identity only; names only as the server signed them (see identity.ts). */
const who = (p: RemoteParticipant) => verifyParticipant(config().LIVEKIT_API_SECRET, p);
const userIdOf = (p: RemoteParticipant): string | null => who(p).userId;

const isHuman = (p: RemoteParticipant) => p.kind !== ParticipantKind.AGENT;
const transcribeAllowed = (p: RemoteParticipant) => p.attributes?.[TRANSCRIBE_ATTR] !== 'off';
const isSharedDevice = (p: RemoteParticipant) => p.attributes?.[SHARED_ATTR] === '1';

/**
 * Trimming the chat context can cut a tool call off while keeping its output; the model then sees an answer to a
 * question it never asked ("function output missing the corresponding function call"). Orphaned outputs are dropped.
 */
function pairedToolCalls<T extends { items: Array<{ type: string; callId?: string }> }>(chat: T): T {
  const calls = new Set(chat.items.filter((i) => i.type === 'function_call').map((i) => i.callId));
  chat.items = chat.items.filter((i) => i.type !== 'function_call_output' || calls.has(i.callId));
  return chat;
}
/** Participant attribute: 'on' = this person allowed the AI to see their shared screen (asked when they share). */
const SCREEN_ATTR = 'aumeet.screenAi';
const screenAllowed = (p: RemoteParticipant) => p.attributes?.[SCREEN_ATTR] === 'on' && transcribeAllowed(p);
/** Participant attribute: 'on' = this person allowed the AI to see their camera (off unless they turn it on). */
const CAMERA_ATTR = 'aumeet.cameraAi';
const cameraAllowed = (p: RemoteParticipant) => p.attributes?.[CAMERA_ATTR] === 'on' && transcribeAllowed(p);
const nameOf = (p: RemoteParticipant) => who(p).name;

export default defineAgent<ProcData>({
  // Load the voice-activity model once per worker process, not per meeting.
  prewarm: async (proc: JobProcess<ProcData>) => {
    proc.userData.vad = await silero.VAD.load({
      // Ignore coughs and short "mm-hm"s so they don't cut the AI off.
      minSpeechDuration: 250,
      minSilenceDuration: 500,
    });
  },

  entry: async (ctx: JobContext<ProcData>) => {
    const cfg = config();
    const logger = log().child({ room: ctx.room.name });
    const info = parseDispatch(ctx.job.metadata, ctx.job.room?.name ?? 'unknown');
    const models = parseModels(cfg.GEMINI_MODEL, cfg.GEMINI_FALLBACK_MODELS);
    const apiKeys = geminiKeysFromEnv(process.env);
    const usage = new UsageMeter('agent');
    // Structured model calls (notes, decisions, vision, Jira …) go over every configured provider with fallback
    // (ai/providers.ts): Gemini, and an OpenAI-compatible API when OPENAI_API_KEY + OPENAI_MODELS are set.
    const providers = new Map<string, StructuredFn>();
    if (apiKeys.length) providers.set('gemini', geminiStructured({ apiKeys, models, thinking: cfg.GEMINI_THINKING, env: process.env, onUsage: (u) => usage.add({ ...u, provider: 'gemini' }) }) as StructuredFn);
    const openaiStructured = openAiFromEnv(process.env, (u) => usage.add(u));
    if (openaiStructured) providers.set('openai', openaiStructured);
    const aiRouter = new ProviderRouter(providers, process.env, Date.now, (msg, data) => logger.warn(data, msg));
    const structured = aiRouter.structured as typeof aiRouter.structured;
    const openaiKey = (process.env['OPENAI_API_KEY'] || (process.env['OPENAI_API_KEYS'] ?? '').split(',')[0] || '').trim();
    const openaiBase = process.env['OPENAI_BASE_URL']?.trim() || undefined;

    // ---------- models ----------
    // Speech-to-text gets the AI's configured name as a key term (set once the behaviour is loaded).
    const makeStt = (keyterm: string[], diarize: boolean) =>
      new deepgram.STT({
        apiKey: cfg.DEEPGRAM_API_KEY,
        model: 'nova-3',
        language: 'multi', // automatic language detection, incl. switching mid-meeting
        smartFormat: true,
        punctuate: true,
        keyterm,
        // Speaker separation only for devices marked as shared by several people.
        ...(diarize ? { diarize: true } : {}),
      });
    // Optional second transcription provider (OPENAI_STT_MODEL, e.g. gpt-4o-mini-transcribe): used only while
    // Deepgram is failing; speaker separation on shared devices stays Deepgram-only.
    const withSttFallback = (primary: stt.STT): stt.STT =>
      openaiKey && process.env['OPENAI_STT_MODEL']
        ? new stt.FallbackAdapter({
            sttInstances: [primary, new openai.STT({ apiKey: openaiKey, baseURL: openaiBase, model: process.env['OPENAI_STT_MODEL'], detectLanguage: true })],
            vad: ctx.proc.userData.vad,
            attemptTimeoutMs: 10_000,
          })
        : primary;
    let sttEngine = withSttFallback(makeStt([], false));
    let sttShared = withSttFallback(makeStt([], true));
    const voices = new SharedDeviceVoices();
    // Speaker embeddings for shared devices (models/… from scripts/download-speaker-model.mjs); without the file,
    // Deepgram's diarization alone is used.
    const embedder = new SpeakerEmbedder(process.env['SPEAKER_MODEL_PATH'] || fileURLToPath(new URL('../models/wespeaker-resnet34.onnx', import.meta.url)));
    if (!embedder.available) logger.warn('speaker model missing – shared devices use diarization only (run scripts/download-speaker-model.mjs)');
    // Voice replies: same fast models, with automatic fallback when one is overloaded or slow.
    const voiceLlm = (model: string, apiKey: string) =>
      new google.LLM({
        apiKey,
        model,
        temperature: 0.4,
        ...(cfg.GEMINI_THINKING !== 'off'
          ? { thinkingConfig: { thinkingLevel: cfg.GEMINI_THINKING === 'low' ? ThinkingLevel.LOW : ThinkingLevel.MINIMAL } }
          : {}),
      });
    // Every (model, key) pair is a fallback option, interleaved so an overloaded model or a rate-limited key is
    // skipped after one attempt. A random starting key spreads meetings across keys.
    const voiceModels = modelsForTask('voice', models, process.env);
    const offset = Math.floor(Math.random() * apiKeys.length);
    const voiceOptions: Array<[string, string]> = [];
    for (let i = 0; i < apiKeys.length; i++) {
      voiceModels.forEach((m, j) => voiceOptions.push([m, apiKeys[(offset + i + j) % apiKeys.length]!]));
    }
    // A second provider for spoken replies (OPENAI_MODELS_VOICE, else OPENAI_MODELS): tried after the Gemini options,
    // or first when AI_ROUTE_VOICE starts with "openai".
    const openaiVoiceModels = (process.env['OPENAI_MODELS_VOICE'] || process.env['OPENAI_MODELS'] || '').split(',').map((m) => m.trim()).filter(Boolean);
    const voiceLlms: llm.LLM[] = voiceOptions.map(([m, k]) => voiceLlm(m, k));
    const openaiVoice = openaiKey ? openaiVoiceModels.map((model) => new openai.LLM({ apiKey: openaiKey, baseURL: openaiBase, model, temperature: 0.4 })) : [];
    const voiceFirstOpenai = /^\s*openai/i.test(process.env['AI_ROUTE_VOICE'] ?? '');
    const allVoice = voiceFirstOpenai ? [...openaiVoice, ...voiceLlms] : [...voiceLlms, ...openaiVoice];
    if (!allVoice.length) throw new Error('No model for spoken replies: set GOOGLE_API_KEY or OPENAI_API_KEY + OPENAI_MODELS');
    const brain =
      allVoice.length > 1
        ? new llm.FallbackAdapter({ llms: allVoice, attemptTimeout: Math.max(10, cfg.VOICE_LLM_TIMEOUT_SECONDS), maxRetryPerLLM: 0 })
        : allVoice[0]!;
    logger.info({ providers: aiRouter.names, voiceOptions: allVoice.length, sttFallback: !!(openaiKey && process.env['OPENAI_STT_MODEL']) }, 'AI providers');
    const voiceOut = new cartesia.TTS({
      apiKey: cfg.CARTESIA_API_KEY,
      model: cfg.CARTESIA_MODEL,
      language: 'en',
      ...(cfg.CARTESIA_VOICE_ID ? { voice: cfg.CARTESIA_VOICE_ID } : {}),
    });

    // ---------- storage ----------
    let mongo: Awaited<ReturnType<typeof connectMongo>> | null = null;
    if (cfg.MONGODB_URI) {
      try {
        mongo = await connectMongo(cfg.MONGODB_URI);
        usage.attach(mongo.db);
      } catch (err) {
        logger.warn({ err }, 'MongoDB unavailable – transcript and insights will not be saved');
      }
    }
    // ---------- behaviour (stored settings, not code) ----------
    let behaviour: Behaviour | null = null;
    let hostId: string | null = null;
    let learning: IntentStats[] = [];
    /** Lessons from this team's corrections of earlier notes (for the note-taker). */
    let lessons: string[] = [];
    let isWake: (text: string) => boolean = () => false;
    const applyBehaviour = (b: Behaviour | null) => {
      behaviour = b;
      if (b) {
        setAssistantName(b.name);
        // The tile shows the configured name (e.g. "Maaya"), not a hard-coded one.
        const me = ctx.room.localParticipant;
        if (me && me.name !== tileName(b.name)) void me.updateName(tileName(b.name)).catch(() => {});
      }
      isWake = b ? wakeMatcher(b) : () => false;
      const terms = b ? [b.name, ...b.wakeWords.filter((w) => /^[\p{Script=Latin}\s'-]+$/u.test(w))].slice(0, 20) : [];
      sttEngine = withSttFallback(makeStt(terms, false));
      sttShared = withSttFallback(makeStt(terms, true));
    };
    const reloadBehaviour = async () => {
      if (!mongo) return;
      try {
        const r = await loadBehaviour(mongo.db, info.meetingCode);
        hostId = r.hostId;
        usage.setHost(hostId);
        if (r.budgetLimited) logger.info({ hostId }, 'monthly AI budget reached: optional AI features paused for this meeting');
        applyBehaviour(r.behaviour);
        if (!r.behaviour) logger.error('no valid AI behaviour profile (ai_profiles/default) – the AI will only listen');
        if (hostId && r.behaviour?.learnFromReactions) learning = await loadLearning(mongo.db, hostId);
        if (hostId) lessons = await loadLessons(mongo.db, hostId);
      } catch (err) {
        logger.warn({ err }, 'could not load AI behaviour');
      }
    };
    await reloadBehaviour();

    // Lines the database did not take are spooled to disk (TRANSCRIPT_SPOOL_DIR, a volume in Docker) so they survive a
    // crash; lines an earlier process left there are uploaded now.
    const spoolDir = process.env['TRANSCRIPT_SPOOL_DIR'] || fileURLToPath(new URL('../spool', import.meta.url));
    const transcriptSink = mongo ? new TranscriptSink(mongo.db, { spoolDir }) : null;
    if (mongo) {
      void recoverSpool(mongo.db, spoolDir)
        .then((r) => r.files && logger.warn(r, 'recovered transcript lines an earlier agent process could not store'))
        .catch((err) => logger.warn({ err }, 'transcript spool recovery failed'));
    }
    // Utterances still on their way into the transcript (shared devices wait for the voice embedding first).
    const inFlight = new Set<Promise<unknown>>();
    const transcript = new MeetingTranscript(info.meetingCode, ctx.job.id, transcriptSink);
    const store = mongo ? new InsightsStore(mongo.db, info.meetingCode, ctx.job.id, info.title) : null;

    // Everyone who has been in the meeting, for attributing task owners.
    const people = new Map<string, Person>();
    const remember = (p: RemoteParticipant) => {
      if (isHuman(p)) people.set(p.identity, { identity: p.identity, name: nameOf(p), userId: userIdOf(p) });
    };

    // ---------- session ----------
    // Audio *input* is off: we listen to every participant ourselves (see ParticipantListener)
    // instead of linking the session to a single person. Audio *output* is the AI's voice.
    // ---------- memory of earlier sessions of this meeting link ----------
    let earlier = '';
    let prep: MeetingPrep = emptyPrep();
    let continuity: Continuity = { carryover: null, pastDecisions: [], earlierItems: [] };
    /** This meeting link plus the meeting it follows up on (host's choice in Prepare). */
    const memoryCodes = () => [info.meetingCode, ...(prep.followUpOf ? [prep.followUpOf] : [])];
    // Earlier sessions the people present may hear – decided by the server (OrgMemory.sessions); none until it said so.
    let allowedSessions: string[] = [];
    let withheldSessions = 0;
    /** Sessions behind the summaries of earlier sessions now in the instructions. */
    let earlierUsed = new Set<string>();
    const loadMemory = async () => {
      if (!mongo) return;
      try {
        const used = new Set<string>();
        [earlier, continuity] = await Promise.all([
          earlierSessionsBrief(mongo.db, memoryCodes(), ctx.job.id, 3, allowedSessions, used),
          loadContinuity(mongo.db, memoryCodes(), ctx.job.id, new Date(), allowedSessions),
        ]);
        earlierUsed = used;
      } catch (err) {
        logger.warn({ err }, 'could not load earlier sessions');
      }
    };
    const tools: Record<string, ReturnType<typeof llm.tool>> = {};
    const internal = internalClient(cfg.AUMEET_API_URL, cfg.INTERNAL_API_SECRET || cfg.LIVEKIT_API_SECRET);
    // ---------- organisational memory (what this room may hear is decided by the server) ----------
    const humans = () => [...ctx.room.remoteParticipants.values()].filter(isHuman);
    const org = new OrgMemory({
      internal,
      meetingCode: info.meetingCode,
      sessionId: ctx.job.id,
      people: () => {
        const ids = humans().map((p) => userIdOf(p));
        return { userIds: ids.filter((x): x is string => !!x), guests: ids.some((x) => !x), sharedDevice: humans().some(isSharedDevice) };
      },
      topic: () =>
        [
          info.title,
          prep.goal,
          ...prep.agenda.map((a) => a.title),
          analyzer.insights.summary,
          ...analyzer.insights.topics.map((t) => t.title),
          ...transcript.all.slice(-8).filter((u) => !u.isAgent).map((u) => u.text),
        ]
          .filter(Boolean)
          .join('\n'),
      onChange: () => {
        baseInstructions = composeBase();
        void refreshInstructions();
        logger.info({ items: org.threads.length }, 'organisational memory updated');
      },
      log: (msg, extra) => logger.warn(extra ?? {}, msg),
    });
    const memoryOn = () => (behaviour as Behaviour | null)?.memory?.enabled !== false;
    // ---------- provenance: what the AI says may come from earlier sessions ----------
    /** Bumped whenever someone joins: anything prepared for the room before is not used. */
    let roomGeneration = 0;
    let preparedFor = 0;
    /** Sessions behind answers the past-meetings tool gave in this room. */
    const toolSessions = new Set<string>();
    /** Every session whose content is in the AI's context now (instructions, background, tool answers). */
    const contextSessions = () => {
      const s = new Set<string>([...earlierUsed, ...toolSessions, ...org.sessionsInUse()]);
      for (const x of [continuity.carryover, ...continuity.pastDecisions, ...continuity.earlierItems]) for (const id of x?.sessionIds ?? []) s.add(id);
      return s;
    };
    /** AI lines (as they are in the chat context) that may repeat other sessions. */
    const borrowedTexts = new Set<string>();
    let replySources = new Set<string>();
    let replyGeneration = 0;
    const borrowed = (text: string): { sources?: string[] } => {
      const s = [...new Set([...contextSessions(), ...replySources])];
      if (!s.length) return {};
      borrowedTexts.add(text);
      // A reply begun before someone joined (and interrupted for them): out of the context too.
      if (replyGeneration !== roomGeneration) pruneBorrowed();
      return { sources: s };
    };
    /** Removes the past-meetings answers and borrowed AI lines from the chat context. */
    const pruneBorrowed = () => {
      ctxQueue = ctxQueue
        .then(async () => {
          const chat = assistant.chatCtx.copy();
          const before = chat.items.length;
          chat.items = chat.items.filter((it) => {
            if ((it.type === 'function_call' || it.type === 'function_call_output') && it.name === 'answer_from_past_meetings') return false;
            if (it.type === 'message' && it.role === 'assistant' && borrowedTexts.has(it.textContent ?? '')) return false;
            return true;
          });
          borrowedTexts.clear();
          if (chat.items.length !== before) await assistant.updateChatCtx(chat);
          if (chat.items.length !== before) logger.info({ removed: before - chat.items.length }, 'earlier-meeting content removed from the AI context (someone joined)');
        })
        .catch((err) => logger.warn({ err }, 'could not prune the chat context'));
    };
    tools['answer_from_past_meetings'] = llm.tool({
      description:
        'Answer ANY question about earlier meetings: what was discussed in a particular meeting ("our first meeting", ' +
        '"last week", "the design review", "last time"), who was assigned or owns something, what was decided and whether ' +
        'it changed, deadlines, progress, what is done or still pending. Never answer such questions from your own memory ' +
        'or instructions alone – call this. It only uses meetings everyone here may see, and cites meeting and date.',
      parameters: z.object({ question: z.string().describe('The question in full, as asked (keep words like "first", "last week")') }),
      execute: async ({ question }) => {
        const t = Date.now();
        const asker = [...transcript.all].reverse().find((u) => !u.isAgent)?.speakerName;
        const gen = roomGeneration;
        const r = await org.ask(question, asker);
        // Someone joined while the answer was being looked up: it was for the room before – never say it.
        if (gen !== roomGeneration) return 'The people in the meeting changed while looking this up. Say you will check again if they ask once more; give no details.';
        for (const id of r.sessionIds ?? []) toolSessions.add(id);
        logger.info({ found: r.found, error: r.error ?? null, sources: r.sources.length, withheld: r.withheld ?? 0, ms: Date.now() - t }, 'past meetings question');
        if (r.error) return "Meeting memory can't be reached right now – say so briefly and offer to try again; don't guess.";
        const privateNote = r.withheld
          ? ' Some earlier sessions of this meeting are not shared with everyone present, so they were not used; if it matters, say the host can share them (Prepare → "talk about earlier sessions in front of everyone") or ask in the app – never hint at their content.'
          : '';
        if (!r.found) return `Not found in the meetings everyone here may see. Say you could not find it – do not guess or invent.${privateNote}`;
        return `${r.answer}\nSources: ${r.sources.map((x) => `${x.ref} "${x.meetingTitle}" ${x.date ?? ''}${x.speaker ? ` (${x.speaker})` : ''}`).join('; ')}\n(Say which meeting and date; don't read out the [M1]/[K1]-style refs.)${privateNote}`;
      },
    });
    if (mongo) {
      try {
        prep = await loadPrep(mongo.db, info.meetingCode);
      } catch (err) {
        logger.warn({ err }, 'could not load meeting preparation');
      }
      await loadMemory();
      logger.info(
        { followUpOf: prep.followUpOf, carryover: !!continuity.carryover, pastDecisions: continuity.pastDecisions.length },
        'continuity loaded',
      );
      const searchDocs = historySearcher(mongo.db, {
        apiKeys,
        model: cfg.EMBEDDING_MODEL,
        dims: cfg.EMBEDDING_DIMS,
        meetingCode: info.meetingCode,
        source: 'documents',
      });
      tools['search_meeting_documents'] = llm.tool({
        description:
          'Search the documents the host attached to this meeting (specs, notes, slides). Use for any question about ' +
          'their content, and say which document the answer comes from.',
        parameters: z.object({ query: z.string().describe('What to look for, e.g. "data retention period"') }),
        execute: async ({ query }) => {
          const hits = await searchDocs(query, 6);
          return hits.length ? fence('DOCUMENT EXCERPTS', hits.map((h) => h.text).join('\n\n')) : 'Nothing relevant found in the meeting documents.';
        },
      });
    }
    tools['look_at_screen'] = llm.tool({
      description:
        'Look at the SCREEN someone is sharing right now (not a camera – that is look_at_participant; only works when they allowed it). Use when someone asks you to look ' +
        'at something, refers to what is on screen ("this error", "this button"), or wants your view on what they show.',
      parameters: z.object({}),
      execute: async () => {
        const w = [...screenWatchers.values()][0];
        if (!w || !w.watcher.latest) return 'Nobody is sharing a screen that you are allowed to see.';
        const obs = await screenIntel.analyse(w.watcher.latest, w.name, 'request');
        w.watcher.markAnalysed();
        const view = obs ?? screenIntel.latest;
        return view ? fence('SHARED SCREEN', renderScreen({ sharing: w.name, observations: [view] }, 1)) : 'I could not look at the screen just now.';
      },
    });
    tools['look_at_participant'] = llm.tool({
      description:
        "Look at a participant's CAMERA video right now (not their shared screen – that is look_at_screen; only people who allowed the AI to see their camera). Use when someone asks " +
        'what a person is doing or showing ("what is Ravi doing?", "can you see my whiteboard?", "look at what I am holding up"). ' +
        'Answer from the returned evidence: say what is observed, and present any interpretation as a guess. Never comment on ' +
        "someone's looks, identity, emotions or intentions.",
      parameters: z.object({
        person: z.string().describe('Name of the participant to look at; "" for the person who asked'),
        question: z.string().describe('What they want to know, in their words'),
      }),
      execute: async ({ person, question }) => {
        const wanted = person.trim().toLowerCase();
        const target =
          [...cameraWatchers.entries()].find(([, w]) => wanted && (w.name.toLowerCase() === wanted || w.name.toLowerCase().split(/\s+/)[0] === wanted)) ??
          (wanted ? undefined : [...cameraWatchers.entries()].find(([id]) => id === lastSpeaker?.identity));
        if (!target) {
          const known = [...ctx.room.remoteParticipants.values()].find((p) => isHuman(p) && nameOf(p).toLowerCase().startsWith(wanted || '\u0000'));
          if (known && !cameraAllowed(known)) return `${nameOf(known)} has not allowed you to see their camera, so you cannot tell. Say so, and that they can allow it with the eye button ("Let the AI see my camera") in the meeting controls – their camera video, which is separate from sharing their screen.`;
          if (known && cameraAllowed(known)) return `${nameOf(known)}'s camera is off or no picture has arrived yet.`;
          return cameraWatchers.size ? `Cameras you may see: ${[...cameraWatchers.values()].map((w) => w.name).join(', ')}. Ask whom they mean.` : 'Nobody has allowed you to see their camera. Say so: anyone can allow it with the eye button ("Let the AI see my camera") in the meeting controls (camera video – separate from screen sharing, which is look_at_screen).';
        }
        const [identity, w] = target;
        if (!w.watcher.latest || Date.now() - w.watcher.latestAt > 10_000) return `No current picture from ${w.name}'s camera (it may be off or frozen).`;
        const obs = await cameraIntel.analyse(w.watcher.latest, w.name, 'request', question);
        w.watcher.markAnalysed();
        const seen = obs ? cameraIntel.all(w.name) : cameraIntel.all(w.name);
        logger.info({ who: identity, looked: !!obs }, 'looked at a camera on request');
        return seen.length ? fence(`${w.name.toUpperCase()}'S CAMERA`, renderCamera(seen, 3)) : 'I could not look at the camera just now.';
      },
    });
    tools['jira_issue'] = llm.tool({
      description:
        'Create or work on a Jira issue (bug, user story or task) from the conversation – use whenever someone asks to ' +
        'create, file, raise or log a ticket/bug/story, to take a screenshot or record the screen for it, or answers ' +
        'questions about the ticket. Say what it returns.',
      parameters: z.object({ request: z.string().describe("What the participant asked for, in their words") }),
      execute: async ({ request }) => {
        if (!desk || !lastSpeaker) return 'Jira issues are not available in this meeting.';
        const line = [...transcript.all].reverse().find((u) => !u.isAgent && u.speakerId.startsWith(lastSpeaker!.identity)) ?? transcript.all.at(-1)!;
        // The workflow already took this line: don't run it twice (that asked the same question twice).
        const done = deskByLine.get(line.id);
        if (done) {
          const r = await done.catch(() => ({ acted: false, say: '' }));
          if (r.acted) return 'The ticket workflow has already answered this. Say nothing more about the ticket.';
        }
        const r = await runDesk(line, lastSpeaker, request);
        return r.say ? `Say this to them: ${r.say}` : 'Nothing to say about the ticket right now.';
      },
    });
    tools['set_speaking_mode'] = llm.tool({
      description:
        'Switch whether you speak up on your own. Use when someone asks you to stay quiet / stop interrupting ("quiet"), ' +
        'or to speak up / jump in again ("active"). In quiet mode you only answer when asked.',
      parameters: z.object({ mode: z.enum(['quiet', 'active']) }),
      execute: async ({ mode }) => {
        moderator.setQuiet(mode === 'quiet');
        logger.info({ mode }, 'speaking mode changed by a participant');
        return mode === 'quiet' ? 'Now quiet: answering only when asked.' : 'Speaking up again when it helps.';
      },
    });
    const presentNames = () => [...ctx.room.remoteParticipants.values()].filter(isHuman).map(nameOf);
    const composeBase = () =>
      [
        meetingInstructions(info, behaviour),
        prep && renderPrep(prep) ? fence('MEETING PREPARATION', renderPrep(prep)) : '',
        continuity.carryover ? fence('LEFT OPEN AT THE PREVIOUS MEETING', renderCarryover(continuity.carryover)) : '',
        earlier ? fence('EARLIER SESSIONS OF THIS MEETING', earlier) : '',
        memoryOn() ? org.render() : '',
        // Who is here right now (the AI must never claim it cannot see who is in the meeting).
        `PEOPLE IN THE MEETING NOW (besides you): ${presentNames().join(', ') || 'nobody yet'}`,
      ]
        .filter(Boolean)
        .join('\n\n');
    let baseInstructions = composeBase();
    let latestNotes = '';
    /** Notable things participants showed on camera (only those who allowed it), latest last. */
    let cameraNotes = '';
    const refreshInstructions = () =>
      assistant
        .updateInstructions(`${baseInstructions}\n\n${notesSection(latestNotes)}${cameraNotes ? `\n\n${fence('WHAT PARTICIPANTS SHOWED ON CAMERA (observed vs inferred is labelled)', cameraNotes)}` : ''}`)
        .catch(() => {});
    const assistant = new voice.Agent({ instructions: `${baseInstructions}\n\n${notesSection('')}`, tools });

    // ---------- conversation intelligence ----------
    const sendInsights = (insights: Insights, to?: string[]) =>
      ctx.room.localParticipant
        ?.sendText(JSON.stringify({ type: 'insights', meetingCode: info.meetingCode, insights }), {
          topic: INSIGHTS_TOPIC,
          ...(to ? { destinationIdentities: to } : {}),
        })
        .catch((err) => logger.warn({ err }, 'could not broadcast insights'));

    const analyzer = new MeetingAnalyzer({
      title: info.title,
      transcript,
      analyze: geminiAnalyzer(structured),
      copilot: geminiCopilot(structured),
      present: () => presentNames(),
      people: () => [...people.values()],
      prep: () => ({
        goal: prep.goal,
        agenda: trackedAgenda(),
        pastDecisions: memoryOn() ? [...continuity.pastDecisions, ...org.pastDecisions(continuity.pastDecisions)] : continuity.pastDecisions,
        earlierItems: memoryOn() ? [...continuity.earlierItems, ...org.earlierItems(continuity.earlierItems)] : continuity.earlierItems,
        lessons,
        copilot: (behaviour as Behaviour | null)?.copilot,
        copilotFeedback: learning
          .filter((x) => x.intent.startsWith('copilot_'))
          .map((x) => `- ${x.intent.slice(8).replace(/_/g, ' ')}: found useful ${x.engaged}×, dismissed ${x.rejected}×`)
          .join('\n'),
      }),
      ...(behaviour
        ? {
            batchSize: (behaviour as Behaviour).engine.analysisBatchLines,
            idleMs: (behaviour as Behaviour).engine.analysisIdleSeconds * 1000,
            minIntervalMs: (behaviour as Behaviour).engine.analysisMinIntervalSeconds * 1000,
          }
        : {}),
      onUpdate: (insights) => {
        void sendInsights(insights);
        moderator.notesUpdated();
        store?.save(insights, [...people.values()]).catch((err) => logger.warn({ err }, 'could not save insights'));
        // The voice assistant answers "what did we decide?" from the same notes everyone sees.
        latestNotes = renderNotes(insights);
        void refreshInstructions();
      },
      onError: (err) => logger.warn({ err }, 'meeting analysis failed; will retry with the next batch'),
    });

    /** The host's agenda, plus "Follow-ups from last meeting" first when something was left open. */
    const trackedAgenda = () => (continuity.carryover ? [FOLLOW_UP_ITEM, ...prep.agenda] : prep.agenda);
    // Goal, agenda and follow-ups are visible (and usable by the facilitator) before the first analysis.
    const seedNotes = () =>
      analyzer.seed({
        carryover: continuity.carryover,
        goal: prep.goal,
        agenda: trackedAgenda(),
        now: new Date(),
      });
    seedNotes();

    let orgTimer: NodeJS.Timeout | null = null;
    const refreshOrg = (delayMs = 3000) => {
      if (!memoryOn()) return;
      if (orgTimer) clearTimeout(orgTimer);
      orgTimer = setTimeout(() => void org.refresh().catch((err) => logger.warn({ err }, 'organisational memory refresh failed')), delayMs);
    };
    refreshOrg(0);

    // What the room may hear changes with who is in it: ask the server, then reload the background from only those
    // sessions. A join narrows at once (nothing from earlier meetings until the server answered for the new room).
    let scopeKey: string | null = null;
    let scopeTimer: NodeJS.Timeout | null = null;
    /** Bumped on every join: an answer the server gave for the room before it changed is never used. */
    let scopeGen = 0;
    const applyScope = async () => {
      const gen = scopeGen;
      const s = await org.sessions().catch(() => null);
      if (gen !== scopeGen) return; // the room changed meanwhile; a newer check is scheduled
      const next = s?.sessionIds ?? [];
      withheldSessions = s?.withheld ?? 0;
      const key = next.join(',');
      if (key === scopeKey) return;
      scopeKey = key;
      allowedSessions = next;
      await loadMemory();
      if (gen !== scopeGen) {
        allowedSessions = [];
        earlier = '';
        continuity = { carryover: null, pastDecisions: [], earlierItems: [] };
        return;
      }
      seedNotes();
      void sendInsights(analyzer.insights);
      baseInstructions = composeBase();
      void refreshInstructions();
      logger.info({ sessions: next.length, withheld: withheldSessions, unavailable: !s }, 'room memory scope');
    };
    const refreshScope = (delayMs = 0) => {
      if (scopeTimer) clearTimeout(scopeTimer);
      scopeTimer = setTimeout(() => void applyScope().catch((err) => logger.warn({ err }, 'room memory scope failed')), delayMs);
    };
    const narrowRoom = () => {
      const hadBorrowed = contextSessions().size > 0 || borrowedTexts.size > 0;
      roomGeneration++;
      scopeGen++;
      scopeKey = null;
      toolSessions.clear();
      if (hadBorrowed) {
        // Stop what it is saying or about to say (it may come from earlier meetings) …
        if (session.agentState === 'speaking' || session.agentState === 'thinking') {
          try {
            session.interrupt().await.catch(() => {});
          } catch {
            /* nothing to interrupt */
          }
        }
        // … and forget it: answers from the past-meetings tool, and AI lines said while earlier meetings were in context.
        pruneBorrowed();
      }
      if (analyzer.forgetBorrowed(new Set())) void sendInsights(analyzer.insights);
      allowedSessions = [];
      earlier = '';
      continuity = { carryover: null, pastDecisions: [], earlierItems: [] };
      org.narrow();
      seedNotes();
      baseInstructions = composeBase();
      void refreshInstructions();
      refreshScope(0);
      refreshOrg(0);
    };
    refreshScope(0);
    const orgInterval = setInterval(() => {
      refreshOrg(0);
      refreshScope(0);
    }, Math.max(1, (behaviour as Behaviour | null)?.memory?.liveRefreshMinutes ?? 5) * 60_000);
    ctx.addShutdownCallback(async () => {
      clearInterval(orgInterval);
      if (orgTimer) clearTimeout(orgTimer);
      if (scopeTimer) clearTimeout(scopeTimer);
    });

    // ---------- adaptive intervention ----------
    let lastLanguage = 'en';
    const agentIdle = () => session.agentState === 'listening' || session.agentState === 'idle';

    // ---------- shared screens (consent-based) ----------
    const screenPolicy = (): ScreenPolicy => ({
      enabled: true, minIntervalSeconds: 20, maxPerTenMinutes: 12, changeThreshold: 0.08, maxSide: 1280,
      ...((behaviour as Behaviour | null)?.screen ?? {}),
    });
    const screenIntel = new ScreenIntel({
      call: structured,
      policy: screenPolicy,
      transcript: () => transcript.all,
      onUpdate: (state) => {
        const updated = analyzer.setScreen(state);
        void sendInsights(updated);
        // Maaya's answers use what is on screen right away.
        latestNotes = renderNotes(updated);
        void refreshInstructions();
        store?.save(updated, [...people.values()]).catch(() => {});
      },
      onError: (err) => logger.warn({ err }, 'screen analysis failed'),
    });
    const screenWatchers = new Map<string, { watcher: ScreenWatcher; name: string; trackSid: string }>();
    const stopWatching = (identity: string) => {
      const w = screenWatchers.get(identity);
      if (!w) return;
      w.watcher.close();
      screenWatchers.delete(identity);
      screenIntel.setSharing([...screenWatchers.values()][0]?.name ?? null);
    };
    /** Subscribe to a screen share only when its owner allowed the AI to see it. */
    const syncScreen = (p: RemoteParticipant) => {
      if (!isHuman(p)) return;
      for (const pub of p.trackPublications.values()) {
        if (pub.source !== TrackSource.SOURCE_SCREENSHARE) continue;
        const want = screenAllowed(p) && screenPolicy().enabled;
        if (pub.subscribed !== want) pub.setSubscribed(want);
        if (!want) stopWatching(p.identity);
      }
    };
    const watchScreen = (track: RemoteTrack, p: RemoteParticipant) => {
      if (!screenAllowed(p)) return;
      stopWatching(p.identity);
      const name = nameOf(p);
      const watcher = new ScreenWatcher(track, {
        sampleMs: 1000,
        changeThreshold: () => screenPolicy().changeThreshold,
        onChange: async (img) => !!(await screenIntel.analyse(img, name, 'change')),
      });
      screenWatchers.set(p.identity, { watcher, name, trackSid: track.sid ?? '' });
      screenIntel.setSharing(name);
      logger.info({ who: p.identity }, 'watching shared screen (allowed by the sharer)');
    };
    // ---------- cameras (consent-based; looks on request, or on meaningful change when the host enables it) ----------
    const cameraPolicy = (): CameraPolicy => ({ ...DEFAULT_CAMERA_POLICY, ...((behaviour as Behaviour | null)?.camera ?? {}) });
    const cameraIntel = new CameraIntel({
      call: structured,
      policy: cameraPolicy,
      transcript: () => transcript.all,
      onUpdate: () => {
        const notable = [...cameraWatchers.values()].flatMap((w) => cameraIntel.all(w.name)).filter((o) => !o.nothingToReport && o.observed).sort((a, b) => a.at.localeCompare(b.at));
        cameraNotes = renderCamera(notable, 4);
        void refreshInstructions();
      },
      onError: (err) => logger.warn({ err }, 'camera analysis failed'),
    });
    const cameraWatchers = new Map<string, { watcher: ScreenWatcher; name: string }>();
    /** Everyone sees whether (and how) the AI looks at cameras: the agent's own participant attribute. */
    let visionShown = '';
    const publishVision = () => {
      const p = cameraPolicy();
      const state = JSON.stringify({
        camera: !p.enabled ? 'off' : p.continuous ? 'continuous' : 'on_request',
        cameras: [...cameraWatchers.values()].map((w) => w.name),
        screen: screenPolicy().enabled && screenWatchers.size ? [...screenWatchers.values()].map((w) => w.name) : [],
      });
      if (state === visionShown) return;
      visionShown = state;
      void ctx.room.localParticipant?.setAttributes({ 'aumeet.vision': state }).catch(() => {});
    };
    const stopCamera = (identity: string) => {
      const w = cameraWatchers.get(identity);
      if (!w) return;
      w.watcher.close();
      cameraIntel.forget(w.name);
      cameraWatchers.delete(identity);
      publishVision();
    };
    /** Subscribe to a camera only when its owner allowed the AI to see it. */
    const syncCamera = (p: RemoteParticipant) => {
      if (!isHuman(p)) return;
      for (const pub of p.trackPublications.values()) {
        if (pub.source !== TrackSource.SOURCE_CAMERA) continue;
        const want = cameraAllowed(p) && cameraPolicy().enabled;
        if (pub.subscribed !== want) pub.setSubscribed(want);
        if (!want) stopCamera(p.identity);
      }
    };
    const watchCamera = (track: RemoteTrack, p: RemoteParticipant) => {
      if (!cameraAllowed(p)) return;
      stopCamera(p.identity);
      const name = nameOf(p);
      const watcher = new ScreenWatcher(track, {
        sampleMs: 1500,
        changeThreshold: () => cameraPolicy().changeThreshold,
        // Only analysed when the host enabled continuous looks (and within the limits); otherwise just kept for requests.
        onChange: async (img) => (cameraIntel.allowed(name, 'change') ? !!(await cameraIntel.analyse(img, name, 'change')) : false),
      });
      cameraWatchers.set(p.identity, { watcher, name });
      publishVision();
      logger.info({ who: p.identity }, 'camera visible to the AI (allowed by the participant)');
    };
    // ---------- Jira issues from the conversation ----------
    const desk = mongo
      ? new IssueDesk({
          db: mongo.db,
          call: structured,
          meetingCode: info.meetingCode,
          sessionId: ctx.job.id,
          hostId: () => hostId,
          transcript: () => transcript.all,
          screen: () => analyzer.insights.screen ?? null,
          internal,
          screenshot: async () => {
            const w = [...screenWatchers.values()][0];
            if (!w?.watcher.latest) return null;
            const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
            return { name: `screenshot-${w.name.replace(/[^\w-]+/g, '_')}-${stamp}.png`, data: encodePng(downscale(w.watcher.latest, 1920)) };
          },
          screenTrack: () => {
            const w = [...screenWatchers.values()][0];
            return w?.trackSid ? { sid: w.trackSid, sharer: w.name } : null;
          },
          onChange: (drafts) => {
            const updated = analyzer.setIssues(drafts);
            void sendInsights(updated);
            store?.save(updated, [...people.values()]).catch(() => {});
            latestNotes = renderNotes(updated);
            void refreshInstructions();
          },
        })
      : null;
    void desk?.reload().catch(() => {});
    /** Who the AI is talking to (for the Jira tool, which the voice model calls without knowing identities). */
    let lastSpeaker: { identity: string; name: string; userId: string | null } | null = null;
    const speakerOf = (p: RemoteParticipant) => ({ identity: p.identity, name: nameOf(p), userId: userIdOf(p) });

    const moderator = new Moderator({
      enabled: info.proactive,
      title: info.title,
      brain: geminiBrain(structured),
      behaviour: () => behaviour,
      facilitator: () => prep.facilitator,
      // The brain sees the same organisational knowledge as the voice (earlier decisions, owners, deadlines, explanations).
      prep: () => {
        preparedFor = roomGeneration;
        return [renderPrep(prep), memoryOn() ? org.render() : ''].filter(Boolean).join('\n\n');
      },
      learning: () => learning,
      insights: () => analyzer.insights,
      transcript: () => transcript.all,
      present: presentNames,
      agentIdle,
      speak: (message, d) => {
        // Composed before someone joined (from what the room could hear then): not said.
        if (preparedFor !== roomGeneration) {
          logger.info({ intent: d.intent }, 'remark dropped: the people in the room changed while it was prepared');
          return;
        }
        logger.info({ intent: d.intent, key: d.topicKey, reason: d.reason }, 'speaking up');
        voiceOut.updateOptions({ language: voiceLanguage(lastLanguage) });
        voiceMeter.replyRequested('proactive');
        session.say(message, { allowInterruptions: true });
      },
      onReaction: (r) => {
        logger.info({ intent: r.intent, reaction: r.reaction }, 'reaction to a remark');
        if (!mongo || !hostId || r.reaction === 'pending') return;
        void recordReaction(mongo.db, {
          hostId, meetingCode: info.meetingCode, sessionId: ctx.job.id, intent: r.intent, reaction: r.reaction, message: r.message, at: new Date(r.at),
        }).catch((err) => logger.warn({ err }, 'could not save reaction'));
      },
      log: (msg, data) => logger.debug(data ?? {}, msg),
    });
    const route = geminiRouter(structured);
    const session = new voice.AgentSession({ llm: brain, tts: voiceOut, vad: null, turnDetection: 'manual' });

    let lastAgentReplyAt: number | null = null;
    let lastAddressedBy: string | null = null;
    let lastAddressedName: string | null = null;
    let lastAgentText = '';

    // ---------- voice feel (response time, interruptions), saved per session ----------
    let slowReported = false;
    const voiceMeter = new VoiceMeter({
      slowMs: () => (behaviour as Behaviour | null)?.voice?.slowReplyMs ?? null,
      onSlow: (sample) => {
        logger.warn({ ...sample }, 'slow voice reply');
        // One report per meeting (the server emails the host if they asked for it).
        if (slowReported || (behaviour as Behaviour | null)?.voice?.alertSlow === false) return;
        slowReported = true;
        void internal('/voice/slow', { meetingCode: info.meetingCode, sessionId: ctx.job.id, sample, summary: voiceMeter.summary() }).catch(() => {});
      },
    });
    const saveVoiceMetrics = async () => {
      if (!mongo || !voiceMeter.takeDirty()) return;
      await mongo.db.collection('meeting_insights').updateOne({ sessionId: ctx.job.id }, { $set: { voiceMetrics: voiceMeter.summary() } }).catch(() => {});
    };
    const voiceTimer = setInterval(() => void saveVoiceMetrics(), 30_000);
    ctx.addShutdownCallback(async () => {
      clearInterval(voiceTimer);
      voiceMeter.agentStopped();
      await saveVoiceMetrics();
    });

    // Per-step timing of each reply: the model's first words and the voice's first audio.
    session.on(voice.AgentSessionEventTypes.MetricsCollected, (ev) => {
      const m = ev.metrics as { type?: string; ttftMs?: number; ttfbMs?: number };
      if (m.type === 'llm_metrics' && typeof m.ttftMs === 'number') voiceMeter.stage('llm', m.ttftMs);
      if (m.type === 'tts_metrics' && typeof m.ttfbMs === 'number') voiceMeter.stage('tts', m.ttfbMs);
    });
    // ---------- reply reliability: a requested reply must be heard, or the room is told it failed ----------
    const AI_STATUS_TOPIC = 'aumeet.ai-status';
    const notifyStatus = (state: 'error' | 'ok', reason: string) =>
      ctx.room.localParticipant
        ?.publishData(new TextEncoder().encode(JSON.stringify({ type: 'ai-status', state, reason, at: Date.now() })), { topic: AI_STATUS_TOPIC, reliable: true })
        .catch(() => {});
    let replyWatch: NodeJS.Timeout | null = null;
    const watchReply = (what: string) => {
      if (replyWatch) clearTimeout(replyWatch);
      const ms = (behaviour as Behaviour | null)?.voice?.replyTimeoutMs ?? 15_000;
      replyWatch = setTimeout(() => {
        replyWatch = null;
        voiceMeter.note('reply_timeout');
        logger.warn({ what, ms }, 'reply did not start in time');
        notifyStatus('error', 'reply_timeout');
      }, ms);
    };
    const replyStarted = () => {
      if (replyWatch) clearTimeout(replyWatch);
      replyWatch = null;
    };
    ctx.addShutdownCallback(async () => replyStarted());

    session.on(voice.AgentSessionEventTypes.AgentStateChanged, (ev) => {
      // What the reply being prepared could draw on (it may be added to the context only after someone joined).
      if (ev.newState === 'thinking' || (ev.newState === 'speaking' && ev.oldState !== 'thinking')) {
        replySources = contextSessions();
        replyGeneration = roomGeneration;
      }
      if (ev.newState === 'speaking') {
        voiceMeter.agentSpeaking();
        voiceMeter.note('answered');
        replyStarted();
      }
      if (ev.oldState === 'speaking' && ev.newState !== 'speaking') voiceMeter.agentStopped();
      if (ev.oldState === 'thinking' && (ev.newState === 'listening' || ev.newState === 'idle')) voiceMeter.replyCancelled();
      if (ev.oldState === 'speaking' && ev.newState !== 'speaking') {
        lastAgentReplyAt = Date.now();
        moderator.agentFinishedSpeaking();
      }
    });
    // Record what the AI actually said (interrupted replies are truncated to what was spoken).
    session.on(voice.AgentSessionEventTypes.ConversationItemAdded, (ev) => {
      const item = ev.item;
      if (item.type === 'message' && item.role === 'assistant' && item.textContent) {
        lastAgentText = item.textContent;
        transcript.add({
          speakerId: ctx.room.localParticipant?.identity ?? 'agent',
          speakerName: getAssistantName(),
          userId: null,
          isAgent: true,
          channel: 'voice',
          text: item.textContent,
          language: '',
          at: Date.now(),
          ...borrowed(item.textContent),
        });
      }
    });
    session.on(voice.AgentSessionEventTypes.Error, (ev) => {
      logger.error({ err: ev.error }, 'session error');
      const recoverable = (ev.error as { recoverable?: boolean } | undefined)?.recoverable;
      if (recoverable === false) {
        voiceMeter.note('reply_failed');
        replyStarted();
        notifyStatus('error', 'reply_failed');
      }
    });
    // Tools a reply used (they add seconds: "why was that answer slow?").
    session.on(voice.AgentSessionEventTypes.FunctionToolsExecuted, (ev) => {
      const names = ((ev as { functionCalls?: Array<{ name?: string }> }).functionCalls ?? []).map((c) => c.name ?? '?');
      for (const n of names) voiceMeter.note(`tool_${n}`);
      logger.info({ tools: names }, 'reply used tools');
    });

    // Serialise chat-context updates so concurrent speakers can't lose each other's lines.
    let ctxQueue: Promise<void> = Promise.resolve();
    const appendToContext = (role: 'user' | 'assistant', content: string) => {
      ctxQueue = ctxQueue
        .then(async () => {
          const chat = assistant.chatCtx.copy();
          chat.addMessage({ role, content });
          await assistant.updateChatCtx(pairedToolCalls(chat.truncate(MAX_CONTEXT_ITEMS)));
        })
        .catch((err) => logger.warn({ err }, 'could not update chat context'));
      return ctxQueue;
    };

    // ---------- reacting to speech ----------
    /** Replies wait until the person has finished their turn (turngate.ts); the pause length is an AI setting. */
    const turnGate = new TurnGate({
      pauseMs: () => (behaviour as Behaviour | null)?.limits.pauseMs ?? 1800,
      maxWaitMs: () => (behaviour as Behaviour | null)?.voice?.maxTurnWaitMs ?? 8000,
      noWordsMs: () => (behaviour as Behaviour | null)?.voice?.noWordsPauseMs ?? 1500,
    });
    /** Resolves when the AI is free (listening/idle) or after `ms`; true if it became free. */
    const waitUntilIdle = (ms: number) =>
      new Promise<boolean>((resolve) => {
        if (agentIdle()) return resolve(true);
        const t = setTimeout(() => {
          session.off(voice.AgentSessionEventTypes.AgentStateChanged, onState);
          resolve(agentIdle());
        }, ms);
        const onState = () => {
          if (!agentIdle()) return;
          clearTimeout(t);
          session.off(voice.AgentSessionEventTypes.AgentStateChanged, onState);
          resolve(true);
        };
        session.on(voice.AgentSessionEventTypes.AgentStateChanged, onState);
      });
    /** The language of each person's latest words (a reply uses the language of the whole turn). */
    const languageBy = new Map<string, string>();

    // Spoken replies, one at a time, each to its person by name (replyqueue.ts).
    const replies = new ReplyQueue({ idle: agentIdle, waitUntilIdle, onError: (err) => logger.warn({ err }, 'queued reply failed') });
    const queueReply = (identity: string, start: () => voice.SpeechHandle | null | undefined) => replies.add(identity, start);

    /** The issue workflow, one step at a time in the order people spoke; results kept per line (see jira_issue). */
    let deskChain: Promise<unknown> = Promise.resolve();
    const deskByLine = new Map<number, Promise<{ acted: boolean; say: string }>>();
    const runDesk = (ln: Utterance, who: { identity: string; name: string; userId: string | null }, request?: string, addressed = false) => {
      const job = deskChain.then(() => desk!.handle(ln, who, request, addressed));
      deskChain = job.catch(() => {});
      deskByLine.set(ln.id, job);
      if (deskByLine.size > 50) deskByLine.delete(deskByLine.keys().next().value!);
      return job;
    };
    const onSpeechStart = (p: RemoteParticipant) => {
      turnGate.speechStart(p.identity);
      voiceMeter.humanSpeechStart(p.identity);
      moderator.humanSpeechStarted(p.identity);
    };
    /**
     * Words are being recognised. Someone really talking stops the AI (full duplex) – but only words do: sound alone
     * (noise, a cough, the AI's own echo) cut replies off before their first word (measured), so it takes
     * voice.interruptMinWords recognised words.
     */
    const onWords = (p: RemoteParticipant, text: string) => {
      turnGate.words(p.identity);
      const words = text.trim().split(/\s+/).filter(Boolean).length;
      if (words < ((behaviour as Behaviour | null)?.voice?.interruptMinWords ?? 2)) return;
      if (session.agentState === 'speaking' || session.agentState === 'thinking') {
        logger.debug({ who: p.identity, words }, 'interrupted by participant');
        try {
          session.interrupt().await.catch(() => {});
        } catch {
          /* nothing interruptible right now */
        }
      }
    };

    const onUtterance = async (p: RemoteParticipant, text: string, language: string, dgVoice: string | null = null, speechMs = 0, spokenAt?: number, audio?: { pcm: Int16Array; sampleRate: number }) => {
      // Shared device: which voice this is – speaker embedding first, Deepgram's diarization as fallback.
      let voice = dgVoice;
      if (isSharedDevice(p)) {
        const t = Date.now();
        const emb = audio ? await embedder.embed(audio.pcm, audio.sampleRate).catch(() => null) : null;
        voice = voices.resolve(p.identity, dgVoice, emb);
        voiceMeter.note(emb ? 'voice_embedded' : 'voice_by_diarization');
        if (Date.now() - t > 500) logger.debug({ ms: Date.now() - t }, 'speaker embedding slow');
      }
      const now = Date.now();
      // Words that arrive late (after a reconnect) keep the time they were spoken, so notes and memory see them in order.
      const at = spokenAt && spokenAt <= now && now - spokenAt < 120_000 ? spokenAt : now;
      if (now - at > 2500) voiceMeter.note('late_line');
      // On a shared device each voice is its own speaker ("Room laptop (voice 2)" or the name they gave).
      const who = voices.label(p.identity, nameOf(p), voice, text);
      const speakerKey = voice === null ? p.identity : `${p.identity}#voice${voice}`;
      transcript.add({
        speakerId: speakerKey,
        speakerName: who,
        // A voice on a shared device may not be the account holder.
        userId: voice === null ? userIdOf(p) : null,
        isAgent: false,
        channel: 'voice',
        text,
        language,
        at,
        ...(speechMs > 0 ? { durationMs: speechMs } : {}),
      });
      await appendToContext('user', `${who}: ${text}`);
      analyzer.notify();
      moderator.lineAdded();
      if (language) lastLanguage = language;
      if (language) languageBy.set(p.identity, language);
      voiceMeter.note('utterance');
      const line = transcript.all[transcript.all.length - 1]!;

      // A reply to this person is already waiting for the end of their turn: this line is part of that turn.
      if (turnGate.pending(p.identity)) {
        turnGate.utterance(p.identity, text);
        return;
      }
      turnGate.utterance(p.identity, text);

      const speaker = { identity: p.identity, name: who, userId: voice === null ? userIdOf(p) : null };
      /** Answer this person (by name) once their turn is over; replies to several people are said one after another. */
      const answer = (why: string, ln: Utterance, turnOver = false) => {
        lastAddressedBy = speakerKey;
        lastAddressedName = who;
        lastSpeaker = speaker;
        const reply = () =>
          queueReply(p.identity, () => {
            const lang = languageBy.get(p.identity) || language;
            voiceOut.updateOptions({ language: voiceLanguage(lang) });
            voiceMeter.replyRequested('answer', p.identity);
            voiceMeter.note('answer_requested');
            logger.info({ line: ln.id, who, why }, 'answering');
            watchReply('answer');
            try {
              return session.generateReply({ instructions: replyInstruction(who, languageName(lang), why), allowInterruptions: true });
            } catch (err) {
              replyStarted();
              voiceMeter.note('reply_failed');
              logger.error({ err, line: ln.id }, 'could not start a reply');
              notifyStatus('error', 'reply_failed');
              return null;
            }
          });
        if (turnOver) reply();
        else turnGate.request(p.identity, reply);
      };

      /** Should the AI answer this line (said to it, a follow-up, a question it can answer)? Then answer. */
      const routeAndAnswer = async (ln: Utterance, turnOver: boolean) => {
        // Fast path: the configured name (or one of its spellings) was said.
        if (isWake(ln.text)) return answer('they addressed you by name', ln, turnOver);
        if (!behaviour) return;
        // Otherwise the model judges from context: follow-up, misheard name, question to the room.
        const routeArgs = () => ({
          line: ln,
          recent: transcript.all.slice(-12),
          behaviour: behaviour as Behaviour,
          answerRoomQuestions: prep.replyMode === 'any',
          lastAnswer:
            lastAgentReplyAt !== null && lastAddressedName
              ? { to: lastAddressedName, text: lastAgentText, secondsAgo: Math.round((Date.now() - lastAgentReplyAt) / 1000) }
              : null,
          participants: [...people.values()].map((x) => x.name),
          peoplePresent: presentNames().length,
        });
        let d: Awaited<ReturnType<typeof route>>;
        try {
          d = await route(routeArgs());
        } catch (first) {
          // One retry: a failed decision must not silently swallow a question.
          try {
            d = await route(routeArgs());
          } catch (err) {
            voiceMeter.note('route_failed');
            logger.warn({ err, firstErr: String((first as Error)?.message ?? first).slice(0, 160), line: ln.id }, 'could not decide whether to answer');
            return;
          }
        }
        logger.info({ line: ln.id, respond: d.respond, kind: d.kind, reason: d.reason }, 'line routed');
        if (!d.respond) {
          voiceMeter.note('not_addressed');
          return;
        }
        // Someone ELSE spoke since: an implicit follow-up has lost its moment. Someone talking TO the AI is always
        // answered (by name, after whatever it is saying now).
        const otherSince = transcript.all.some((u) => !u.isAgent && u.id > ln.id && u.speakerId !== ln.speakerId);
        if (otherSince && d.kind !== 'direct') {
          voiceMeter.note('moment_passed');
          logger.info({ line: ln.id }, 'not answering: someone else spoke in the meantime');
          return;
        }
        answer(d.kind === 'follow_up' ? 'following up on your last answer' : d.kind === 'room_question' ? 'they asked the room a question you can answer' : 'they are talking to you', ln, turnOver);
      };

      // A Jira draft is open: the issue workflow owns this person's turn – one step per finished turn (not one per
      // fragment), in order, and never answered a second time by the normal reply.
      if (desk?.active) {
        turnGate.request(p.identity, () => {
          void (async () => {
            const last = [...transcript.all].reverse().find((u) => u.speakerId === line.speakerId && !u.isAgent) ?? line;
            try {
              const r = await runDesk(last, speaker);
              if (r.acted) {
                if (r.say) {
                  queueReply(p.identity, () => {
                    voiceOut.updateOptions({ language: voiceLanguage(languageBy.get(p.identity) || language) });
                    voiceMeter.replyRequested('jira', p.identity);
                    watchReply('jira');
                    return session.say(r.say, { allowInterruptions: true });
                  });
                }
                return;
              }
            } catch (err) {
              logger.warn({ err }, 'issue workflow failed');
            }
            await routeAndAnswer(last, true);
          })();
        });
        return;
      }
      await routeAndAnswer(line, false);
    };

    // ---------- copilot feedback ----------
    ctx.room.registerTextStreamHandler(COPILOT_TOPIC, async (reader, from) => {
      const p = ctx.room.remoteParticipants.get(from.identity);
      if (!p || !isHuman(p)) return;
      let msg: { key?: unknown; kind?: unknown; action?: unknown };
      try {
        msg = JSON.parse(await reader.readAll());
      } catch {
        return;
      }
      const key = typeof msg.key === 'string' ? msg.key.slice(0, 80) : '';
      const kind = typeof msg.kind === 'string' && /^[a-z_]{1,30}$/.test(msg.kind) ? msg.kind : 'suggestion';
      if (!key || (msg.action !== 'dismiss' && msg.action !== 'useful')) return;
      if (msg.action === 'dismiss') {
        const updated = analyzer.dismissSuggestion(key);
        if (updated) {
          void sendInsights(updated);
          store?.save(updated, [...people.values()]).catch(() => {});
        }
      }
      logger.info({ key, kind, action: msg.action }, 'copilot feedback');
      // The team's reactions shape later suggestions (same learning as spoken remarks).
      if (mongo && hostId && behaviour?.learnFromReactions) {
        void recordReaction(mongo.db, {
          hostId, meetingCode: info.meetingCode, sessionId: ctx.job.id, intent: `copilot_${kind}`,
          reaction: msg.action === 'useful' ? 'engaged' : 'rejected', message: key, at: new Date(),
        }).catch(() => {});
      }
    });

    // ---------- chat ----------
    ctx.room.registerTextStreamHandler(CHAT_TOPIC, async (reader, from) => {
      const text = (await reader.readAll()).trim();
      const p = ctx.room.remoteParticipants.get(from.identity);
      if (!text || !p || !isHuman(p) || !transcribeAllowed(p)) return;
      transcript.add({
        speakerId: p.identity,
        speakerName: nameOf(p),
        userId: userIdOf(p),
        isAgent: false,
        channel: 'chat',
        text,
        language: '',
        at: Date.now(),
      });
      remember(p);
      await appendToContext('user', `${nameOf(p)} (in chat): ${text}`);
      analyzer.notify();
      const chatLine = transcript.all[transcript.all.length - 1]!;
      const addressed = isWake(text) || /^@ai\b/i.test(text);
      if (desk && (desk.active || addressed)) {
        try {
          const r = await desk.handle(chatLine, speakerOf(p), undefined, addressed);
          if (r.acted) {
            if (r.say) await sendChat(r.say);
            return;
          }
        } catch (err) {
          logger.warn({ err }, 'issue workflow failed');
        }
      }
      if (addressed) return replyInChat(nameOf(p));
      if (!behaviour) return;
      // Like speech: the model judges whether the message is meant for the AI (a question while alone with it,
      // a follow-up to its last answer, a misspelled name …).
      const line = transcript.all[transcript.all.length - 1]!;
      try {
        const d = await route({
          line,
          recent: transcript.all.slice(-12),
          behaviour,
          answerRoomQuestions: prep.replyMode === 'any',
          lastAnswer:
            lastAgentReplyAt !== null && lastAddressedName
              ? { to: lastAddressedName, text: lastAgentText, secondsAgo: Math.round((Date.now() - lastAgentReplyAt) / 1000) }
              : null,
          participants: [...people.values()].map((x) => x.name),
          peoplePresent: presentNames().length,
        });
        logger.debug({ respond: d.respond, kind: d.kind, reason: d.reason, channel: 'chat' }, 'route');
        if (d.respond && desk) {
          const r = await desk.handle(line, speakerOf(p), undefined, true).catch(() => ({ acted: false, say: '' }));
          if (r.acted) {
            if (r.say) await sendChat(r.say);
            return;
          }
        }
        if (d.respond) await replyInChat(nameOf(p));
      } catch (err) {
        logger.debug({ err }, 'chat routing failed');
      }
    });

    /** A chat message from the AI (also kept in its context and the transcript). */
    const sendChat = async (out: string) => {
      await ctx.room.localParticipant?.sendText(out, { topic: CHAT_TOPIC });
      await appendToContext('assistant', `(in chat) ${out}`);
      transcript.add({
        speakerId: ctx.room.localParticipant?.identity ?? 'agent', speakerName: getAssistantName(), userId: null, isAgent: true,
        channel: 'chat', text: out, language: '', at: Date.now(), ...borrowed(`(in chat) ${out}`),
      });
    };

    const replyInChat = async (speaker: string) => {
      try {
        const chat = assistant.chatCtx.copy();
        chat.addMessage({ role: 'system', content: `${baseInstructions}\n\n${notesSection(latestNotes)}` });
        chat.addMessage({ role: 'system', content: chatReplyInstruction(speaker) });
        let out = '';
        for await (const chunk of brain.chat({ chatCtx: chat })) out += chunk.delta?.content ?? '';
        out = out.trim();
        if (!out) return;
        await ctx.room.localParticipant?.sendText(out, { topic: CHAT_TOPIC });
        await appendToContext('assistant', `(in chat) ${out}`);
        transcript.add({
          speakerId: ctx.room.localParticipant?.identity ?? 'agent',
          speakerName: getAssistantName(),
          userId: null,
          isAgent: true,
          channel: 'chat',
          text: out,
          language: '',
          at: Date.now(),
          ...borrowed(`(in chat) ${out}`),
        });
      } catch (err) {
        logger.error({ err }, 'chat reply failed');
      }
    };

    // ---------- participants ----------
    const listeners = new Map<string, ParticipantListener>();
    let greeted = false;
    let emptyTimer: NodeJS.Timeout | null = null;

    const humansPresent = () => [...ctx.room.remoteParticipants.values()].some(isHuman);

    /**
     * Greetings: when the AI joins it says hello to everyone present; someone who arrives before the conversation has
     * started is greeted by name; once anyone has spoken, nobody is greeted any more (not even later arrivals).
     * Each person at most once. The wording is the model's; AI settings → voice.greet turns it off.
     */
    const greetedPeople = new Set<string>();
    const conversationStarted = () => transcript.all.some((u) => !u.isAgent);
    const greet = (who: RemoteParticipant[], arriving: boolean) => {
      const fresh = who.filter((x) => isHuman(x) && !greetedPeople.has(x.identity));
      for (const x of fresh) greetedPeople.add(x.identity);
      if (!fresh.length || (behaviour as Behaviour | null)?.voice?.greet === false || conversationStarted()) return;
      queueReply(`greet:${fresh.map((x) => x.identity).join(',')}`, () => {
        if (conversationStarted()) return null; // someone started talking meanwhile: no greeting now
        logger.info({ who: fresh.map((x) => x.identity), arriving }, 'greeting');
        voiceMeter.replyRequested('greeting');
        return session.generateReply({ instructions: greetInstruction(fresh.map(nameOf), arriving), allowInterruptions: true });
      });
    };

    /** The voice session runs (a greeting before that would fail and never be repeated). */
    let sessionReady = false;
    const greetOnce = () => {
      if (greeted || !sessionReady || !humansPresent()) return;
      greeted = true;
      if (analyzer.insights.carryover) void sendInsights(analyzer.insights);
      greet(humans(), false);
      // Opening the meeting as facilitator is the brain's call (the hello itself was said above).
      moderator.start();
    };

    // ---------- live captions ----------
    // Partial text is throttled per speaker; every utterance ends with a final caption.
    const captionSeq = new Map<string, number>();
    const lastPartialAt = new Map<string, number>();
    const sendCaption = (p: RemoteParticipant, text: string, final: boolean) => {
      const seq = captionSeq.get(p.identity) ?? 0;
      if (!final) {
        const now = Date.now();
        if (now - (lastPartialAt.get(p.identity) ?? 0) < CAPTION_THROTTLE_MS) return;
        lastPartialAt.set(p.identity, now);
      } else {
        captionSeq.set(p.identity, seq + 1);
        lastPartialAt.delete(p.identity);
      }
      void ctx.room.localParticipant
        ?.sendText(JSON.stringify({ id: `${p.identity}#${seq}`, identity: p.identity, name: nameOf(p), text, final }), {
          topic: CAPTIONS_TOPIC,
        })
        .catch(() => {});
    };

    const listen = (track: RemoteTrack, pub: RemoteTrackPublication, p: RemoteParticipant) => {
      if (track.kind !== TrackKind.KIND_AUDIO || pub.source !== TrackSource.SOURCE_MICROPHONE || !isHuman(p)) return;
      remember(p);
      // Privacy opt-out: their audio is not processed at all (no transcript, notes or captions).
      if (!transcribeAllowed(p)) {
        stopListening(p.identity);
        logger.info({ who: p.identity }, 'participant opted out of transcription');
        return;
      }
      listeners.get(p.identity)?.close();
      listeners.set(
        p.identity,
        new ParticipantListener(p, track, isSharedDevice(p) ? sttShared : sttEngine, ctx.proc.userData.vad, {
          onSpeechStart: () => onSpeechStart(p),
          onSpeechEnd: () => {
            voiceMeter.humanSpeechEnd(p.identity);
            turnGate.speechEnd(p.identity);
            moderator.humanSpeechEnded(p.identity);
          },
          onPartial: (text) => {
            sendCaption(p, text, false);
            onWords(p, text);
          },
          onIssue: (issue) => {
            voiceMeter.note(issue.kind);
            const lvl = issue.kind === 'stt_gave_up' ? 'error' : issue.kind === 'duplicate_dropped' ? 'debug' : 'warn';
            logger[lvl]({ who: p.identity, ...issue }, 'audio pipeline');
            if (issue.kind === 'stt_gave_up') notifyStatus('error', 'transcription_failed');
          },
          onUtterance: (text, lang, voice, speechMs, spokenAt, audio) => {
            sendCaption(p, text, true);
            const job = onUtterance(p, text, lang, voice, speechMs, spokenAt, audio).catch(() => {});
            inFlight.add(job);
            void job.finally(() => inFlight.delete(job));
          },
        }, undefined, isSharedDevice(p)),
      );
      logger.info({ who: p.identity }, 'listening to participant');
    };

    const stopListening = (identity: string) => {
      listeners.get(identity)?.close();
      listeners.delete(identity);
    };

    /** Start listening again to someone whose mic track is already subscribed (e.g. they opted back in). */
    const relisten = (p: RemoteParticipant) => {
      for (const pub of p.trackPublications.values()) {
        if (pub.track && pub.source === TrackSource.SOURCE_MICROPHONE) listen(pub.track as RemoteTrack, pub as RemoteTrackPublication, p);
      }
    };

    // Host toggled "AI can speak up on its own" during the meeting.
    let lastPrepVersion: number | null = null;
    const applyRoomSettings = (raw: string | undefined) => {
      try {
        const s = JSON.parse(raw || '{}') as { aiProactive?: boolean; aiReplyMode?: string; aiFacilitator?: boolean; prepVersion?: number };
        if (s.aiReplyMode === 'any' || s.aiReplyMode === 'named') prep.replyMode = s.aiReplyMode;
        if (typeof s.aiFacilitator === 'boolean' && s.aiFacilitator !== prep.facilitator) {
          prep.facilitator = s.aiFacilitator;
          baseInstructions = composeBase();
          void refreshInstructions();
          logger.info({ facilitator: s.aiFacilitator }, 'facilitator mode changed by host');
        }
        if (typeof s.prepVersion === 'number' && s.prepVersion !== lastPrepVersion && mongo) {
          lastPrepVersion = s.prepVersion;
          void loadPrep(mongo.db, info.meetingCode)
            .then(async (p) => {
              const followUpChanged = p.followUpOf !== prep.followUpOf;
              prep = { ...p, replyMode: prep.replyMode };
              if (followUpChanged) await loadMemory();
              refreshScope(0); // the host may have changed what the room may hear
              await reloadBehaviour();
              seedNotes();
              void sendInsights(analyzer.insights);
              baseInstructions = composeBase();
              void refreshInstructions();
              logger.info({ goal: !!p.goal, agenda: p.agenda.length, documents: p.documents.length }, 'meeting preparation reloaded');
            })
            .catch((err) => logger.warn({ err }, 'could not reload meeting preparation'));
        }
        if (typeof s.aiProactive === 'boolean' && s.aiProactive !== moderator.isEnabled) {
          moderator.setEnabled(s.aiProactive);
          logger.info({ proactive: s.aiProactive }, 'proactive mode changed by host');
        }
      } catch {
        /* not our metadata */
      }
    };

    ctx.room
      .on(RoomEvent.TrackSubscribed, (track, pub, p) => {
        if (pub.source === TrackSource.SOURCE_SCREENSHARE && track.kind === TrackKind.KIND_VIDEO) return watchScreen(track, p);
        if (pub.source === TrackSource.SOURCE_CAMERA && track.kind === TrackKind.KIND_VIDEO) return watchCamera(track, p);
        listen(track, pub, p);
        greetOnce();
      })
      .on(RoomEvent.TrackPublished, (pub, p) => {
        if (pub.source === TrackSource.SOURCE_SCREENSHARE) syncScreen(p);
        if (pub.source === TrackSource.SOURCE_CAMERA) syncCamera(p);
      })
      .on(RoomEvent.TrackUnpublished, (pub, p) => {
        if (pub.source === TrackSource.SOURCE_SCREENSHARE) stopWatching(p.identity);
        if (pub.source === TrackSource.SOURCE_CAMERA) stopCamera(p.identity);
      })
      .on(RoomEvent.ParticipantAttributesChanged, (changed, p) => {
        if (!(TRANSCRIBE_ATTR in changed || SHARED_ATTR in changed || SCREEN_ATTR in changed || CAMERA_ATTR in changed) || p.identity === ctx.room.localParticipant?.identity) return;
        const rp = ctx.room.remoteParticipants.get(p.identity);
        if (!rp) return;
        if (SCREEN_ATTR in changed || TRANSCRIBE_ATTR in changed) syncScreen(rp);
        if (CAMERA_ATTR in changed || TRANSCRIBE_ATTR in changed) syncCamera(rp);
        if (!(TRANSCRIBE_ATTR in changed || SHARED_ATTR in changed)) return;
        if (SHARED_ATTR in changed) voices.forget(rp.identity);
        if (transcribeAllowed(rp)) relisten(rp); // also switches diarization on/off
        else stopListening(rp.identity);
      })
      .on(RoomEvent.RoomMetadataChanged, (metadata) => applyRoomSettings(metadata))
      .on(RoomEvent.Reconnecting, () => logger.warn('room connection lost – reconnecting'))
      .on(RoomEvent.Reconnected, () => {
        logger.info('room connection restored');
        voiceMeter.note('room_reconnected');
        void sendInsights(analyzer.insights);
      })
      .on(RoomEvent.DataReceived, (_payload, participant, _kind, topic) => {
        // The server (no participant) tells us a draft changed in the panel: reload it.
        if (topic === 'aumeet.issue' && !participant) void desk?.reload().catch(() => {});
      })
      .on(RoomEvent.TrackUnsubscribed, (_track, pub, p) => {
        if (pub.source === TrackSource.SOURCE_MICROPHONE) stopListening(p.identity);
        if (pub.source === TrackSource.SOURCE_SCREENSHARE) stopWatching(p.identity);
        if (pub.source === TrackSource.SOURCE_CAMERA) stopCamera(p.identity);
      })
      .on(RoomEvent.ParticipantConnected, (p) => {
        if (emptyTimer) clearTimeout(emptyTimer);
        emptyTimer = null;
        remember(p);
        if (isHuman(p)) {
          narrowRoom();
          // Greeted only if the conversation has not started (a moment later, once their audio is up).
          if (greeted) setTimeout(() => greet([p], true), 1500);
        }
        // Late joiners get the notes so far right away.
        if (isHuman(p) && (analyzer.insights.analyzedThrough > 0 || analyzer.insights.carryover)) {
          void sendInsights(analyzer.insights, [p.identity]);
        }
      })
      .on(RoomEvent.ParticipantDisconnected, (p) => {
        stopListening(p.identity);
        stopWatching(p.identity);
        stopCamera(p.identity);
        moderator.participantLeft(p.identity);
        turnGate.forget(p.identity);
        languageBy.delete(p.identity);
        refreshOrg();
        refreshScope(3000);
        baseInstructions = composeBase(); // who is in the room
        void refreshInstructions();
        if (!humansPresent() && !emptyTimer) {
          emptyTimer = setTimeout(() => {
            if (!humansPresent()) ctx.shutdown('everyone left');
          }, EMPTY_ROOM_GRACE_MS);
        }
      });

    const tickTimer = setInterval(() => moderator.tick(), 2_000);
    ctx.addShutdownCallback(async () => {
      clearInterval(tickTimer);
      if (emptyTimer) clearTimeout(emptyTimer);
      moderator.stop();
      // Transcript complete, in this order: every listener lets speech-to-text finish what it already heard, those
      // last lines reach the transcript, the transcript is flushed, and only then the session is marked complete
      // (the server's worker waits for that marker, or a grace period if this process dies first).
      await Promise.all([...listeners.values()].map((l) => l.finish(3000).catch(() => l.close())));
      await Promise.race([Promise.all([...inFlight]), new Promise((r) => setTimeout(r, 3000))]);
      for (const id of [...screenWatchers.keys()]) stopWatching(id);
      for (const id of [...cameraWatchers.keys()]) stopCamera(id);
      listeners.clear();
      // Final notes + summary for the dashboard.
      try {
        const final = await analyzer.finish();
        if (final.analyzedThrough > 0) await store?.save(final, [...people.values()], { ended: true });
      } catch (err) {
        logger.warn({ err }, 'final analysis failed');
      }
      const waiting = (await transcriptSink?.drain()) ?? 0;
      try {
        await store?.complete({ lines: transcript.all.length, waiting, lost: transcriptSink?.stats.failed ?? 0 });
      } catch (err) {
        logger.warn({ err }, 'could not mark the transcript complete (the server processes the session after a grace period)');
      }
      if (transcriptSink) {
        for (let i = 0; i < transcriptSink.stats.retried; i++) voiceMeter.note('transcript_save_retried');
        for (let i = 0; i < transcriptSink.stats.failed; i++) voiceMeter.note('transcript_save_failed');
        await saveVoiceMetrics();
      }
      await usage.close();
      await mongo?.close();
    });

    // Handlers are attached first so no early tracks are missed.
    await ctx.connect(undefined, AutoSubscribe.AUDIO_ONLY);
    await session.start({
      agent: assistant,
      room: ctx.room,
      inputOptions: { audioEnabled: false, textEnabled: false, closeOnDisconnect: false },
      outputOptions: { audioEnabled: true, transcriptionEnabled: true },
    });
    sessionReady = true;

    applyRoomSettings(ctx.room.metadata);
    if (behaviour && ctx.room.localParticipant?.name !== tileName((behaviour as Behaviour).name)) {
      await ctx.room.localParticipant?.updateName(tileName((behaviour as Behaviour).name)).catch((err: unknown) => logger.debug({ err }, 'could not set the AI name'));
    }

    // Pick up anyone whose tracks were subscribed during connect (and count everyone present as attending).
    for (const p of ctx.room.remoteParticipants.values()) {
      remember(p);
      syncScreen(p);
      syncCamera(p);
      for (const pub of p.trackPublications.values()) {
        if (pub.track && !listeners.has(p.identity)) listen(pub.track as RemoteTrack, pub as RemoteTrackPublication, p);
      }
    }
    greetOnce();
    logger.info({ meeting: info.meetingCode }, 'AI joined');
  },
});

// Accept every dispatch with a friendly display name for the tile in the meeting UI.
const requestFunc = async (req: JobRequest) => {
  await req.accept(tileName(AGENT_DISPLAY_NAME));
};

/**
 * "The agent worker is alive" for the server's watchdog (alerts when it stops), written by the main worker process
 * whether or not a meeting is running.
 */
async function startHeartbeat(uri: string | undefined, agentName: string): Promise<void> {
  if (!uri) return;
  try {
    const mongo = await connectMongo(uri);
    const beat = () =>
      mongo.db
        .collection<{ _id: string }>('service_heartbeats')
        .updateOne({ _id: `agent:${agentName}` }, { $set: { at: new Date(), host: hostname(), pid: process.pid } }, { upsert: true })
        .catch(() => {});
    await beat();
    setInterval(() => void beat(), 60_000).unref();
  } catch {
    /* the watchdog will notice the missing heartbeat */
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const cfg = config();
  void startHeartbeat(cfg.MONGODB_URI, cfg.AGENT_NAME);
  skipLocalTurnDetector(cfg.AGENT_LOCAL_TURN_DETECTOR);
  cli.runApp(
    new ServerOptions({
      agent: fileURLToPath(import.meta.url),
      agentName: cfg.AGENT_NAME,
      requestFunc,
      wsURL: cfg.LIVEKIT_URL,
      apiKey: cfg.LIVEKIT_API_KEY,
      apiSecret: cfg.LIVEKIT_API_SECRET,
      drainTimeout: cfg.AGENT_DRAIN_MINUTES * 60_000,
      numIdleProcesses: cfg.AGENT_IDLE_PROCESSES,
    }),
  );
}
