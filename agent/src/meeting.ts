import { join } from 'node:path';
import { llm, log, stt, voice, type VAD } from '@livekit/agents';
import * as cartesia from '@livekit/agents-plugin-cartesia';
import * as deepgram from '@livekit/agents-plugin-deepgram';
import * as google from '@livekit/agents-plugin-google';
import * as openai from '@livekit/agents-plugin-openai';
import { ProviderRouter, type StructuredFn } from '../../shared/ai/providers.js';
import { providersFromEnv, routerAliases } from '../../shared/ai/registry.js';
import { orderVoice, preferring } from './ai/preference.js';
import type { RemoteTrack } from '@livekit/rtc-node';
import { geminiStructured, parseModels } from './gemini.js';
import { geminiKeysFromEnv, modelsForTask } from '../../shared/ai/pool.js';
import { UsageMeter } from './ai/usage.js';
import { ThinkingLevel } from '@google/genai';
import { Moderator } from './intervene/moderator.js';
import { geminiBrain } from './brain.js';
import { addresseeIn, answerWithoutCheck, geminiRouter, hedged, lastSpoken } from './router.js';
import { loadBehaviour, wakeMatcher, type Behaviour } from './behaviour.js';
import { loadLearning, recordReaction, type IntentStats } from './learning.js';
import { config, tileName } from './config.js';
import { ScreenWatcher } from './screen/watcher.js';
import { renderScreen, ScreenIntel, type ScreenPolicy } from './screen/vision.js';
import { downscale, encodePng } from './screen/image.js';
import { CameraIntel, DEFAULT_CAMERA_POLICY, renderCamera, type CameraPolicy } from './screen/camera.js';
import { IssueDesk } from './jira/flow.js';
import { internalClient } from './jira/server.js';
import { OrgMemory } from './orgmemory.js';
import { VoiceMeter } from './voicemetrics.js';
import { TurnGate } from './turngate.js';
import { TurnRouting } from './turnrouting.js';
import { SlowAnswers } from './slowanswers.js';
import { fence } from './untrusted.js';
import { languageName, voiceLanguage } from './language.js';
import { ParticipantListener } from './listener.js';
import { chatReplyInstruction, meetingInstructions, notesSection, replyInstruction, verbatimInstruction } from './prompts.js';
import { liveVoiceAvailable, liveVoiceModel, MeetingVoiceSession } from './livevoice.js';
import { controlsContext, endMeetingInstruction, farewellInstruction, greetInstruction, lateAnswerInstruction, leaveInstruction, lookupCheckingNote, lookupStillRunningNote, waitingRoomInstruction } from './prompts.js';
import { ReplyQueue } from './replyqueue.js';
import { getAssistantName, isPlaceholderLine, MeetingTranscript, recoverSpool, setAssistantName, TranscriptSink, type Utterance } from './transcript.js';
import { SharedDeviceVoices } from './voices.js';
import { appRoot } from './appRoot.js';
import { SpeakerEmbedder } from './speakerembed.js';
import { emptyPrep, loadPrep, renderPrep, type MeetingPrep } from './prep.js';
import { connectMongo } from './db.js';
import { FAREWELL_MAX_MS } from './room/zoom.js';
import { decideControl, decideLeave } from './room/controlpolicy.js';
import { CONTROL_ACTIONS, isFrameFeed, type ControlAction, type AudioIn, type MeetingRoom, type Person, type RoomHandlers, type VideoKind, type VideoSource } from './room/types.js';
import { earlierSessionsBrief, historySearcher } from './memory.js';
import { FOLLOW_UP_ITEM, loadContinuity, renderCarryover, type Continuity } from './carryover.js';
import { loadLessons } from './lessons.js';
import { z } from 'zod';
import { MeetingAnalyzer } from './intel/analyzer.js';
import { geminiAnalyzer } from './intel/gemini.js';
import { geminiCopilot } from './intel/copilot.js';
import type { Person as NotesPerson } from './intel/normalize.js';
import { renderNotes } from './intel/render.js';
import type { Insights } from './intel/schema.js';
import { InsightsStore } from './intel/store.js';

/*
 * One meeting, as Maaya lives it: listening to each person, notes and decisions, memory across meetings, answers
 * by voice and chat, Jira, screens and cameras (where allowed). The call itself – Zoom or an AuMeet room – is
 * behind MeetingRoom (room/types.ts); nothing here knows which one it is.
 */

/** Keep the model's view of the meeting bounded. */
const MAX_CONTEXT_ITEMS = 120;
/** How long the AI stays after the last person leaves (they may just be reconnecting). */
const EMPTY_ROOM_GRACE_MS = 60_000;
const CAPTION_THROTTLE_MS = 250;

/**
 * Trimming the chat context can cut a tool call off while keeping its output; the model then sees an answer to a
 * question it never asked ("function output missing the corresponding function call"). Orphaned outputs are dropped.
 */
function pairedToolCalls<T extends { items: Array<{ type: string; callId?: string }> }>(chat: T): T {
  const calls = new Set(chat.items.filter((i) => i.type === 'function_call').map((i) => i.callId));
  chat.items = chat.items.filter((i) => i.type !== 'function_call_output' || calls.has(i.callId));
  return chat;
}
const screenAllowed = (p: Person) => p.screenAi && p.transcribe;
const cameraAllowed = (p: Person) => p.cameraAi && p.transcribe;

/** A goodbye waits at most this long for someone to finish talking (the host asked her to leave: she goes soon). */
const FAREWELL_QUIET_MS = 3000;

/** Below the voice plugin's 5-minute connection lifetime (Cartesia): an older connection is replaced before a reply. */
const VOICE_CONNECTION_FRESH_MS = 4 * 60_000;

/** Silence (ms) that ends an utterance for speech-to-text when the AI settings don't say (voice.endpointingMs). */
const DEFAULT_ENDPOINTING_MS = 300;

export async function runMeeting(room: MeetingRoom, vad: VAD): Promise<void> {
    const cfg = config();
    const info = room.info;
    const logger = log().child({ room: info.meetingCode });
    const models = parseModels(cfg.GEMINI_MODEL, cfg.GEMINI_FALLBACK_MODELS);
    const apiKeys = geminiKeysFromEnv(process.env);
    const usage = new UsageMeter('agent');
    // Structured model calls (notes, decisions, vision, Jira …) go over every configured provider with fallback
    // (ai/providers.ts): Gemini and the OpenAI-compatible providers with keys in .env (ai/registry.ts). The meeting's
    // chosen provider (its AI settings, read at each call) is tried first.
    const providers = new Map<string, StructuredFn>();
    const labels: Record<string, string> = { gemini: 'Gemini' };
    if (apiKeys.length) providers.set('gemini', geminiStructured({ apiKeys, models, thinking: cfg.GEMINI_THINKING, env: process.env, overloadCooldownMs: cfg.GEMINI_OVERLOAD_COOLDOWN_MS, onUsage: (u) => usage.add({ ...u, provider: 'gemini' }) }) as StructuredFn);
    const registry = providersFromEnv(process.env, (u) => usage.add(u), (m) => logger.warn(m));
    for (const p of registry) {
      providers.set(p.id, p.structured);
      labels[p.id] = p.label;
    }
    const aiRouter = new ProviderRouter(providers, process.env, Date.now, (msg, data) => logger.warn(data, msg), labels, routerAliases(registry));
    const notConfigured = new Set<string>();
    const structured = preferring(
      aiRouter.structured as StructuredFn,
      () => behaviour?.provider,
      (id) => aiRouter.has(id),
      (id) => {
        if (notConfigured.has(id)) return;
        notConfigured.add(id);
        logger.warn({ provider: id }, 'chosen AI provider not configured in the agent – using Automatic');
      },
    ) as typeof aiRouter.structured;
    // Optional second speech-to-text (OPENAI_STT_MODEL) uses the OPENAI_* key and address.
    const openaiKey = (process.env['OPENAI_API_KEY'] || (process.env['OPENAI_API_KEYS'] ?? '').split(',')[0] || '').trim();
    const openaiBase = process.env['OPENAI_BASE_URL']?.trim() || undefined;

    // ---------- models ----------
    // Speech-to-text gets the AI's configured name as a key term (set once the behaviour is loaded).
    // End of speech: the plugin's default (25 ms of silence) ended an utterance at every breath – a sentence with a
    // pause became several lines, each routed (a model call) on its own, and a fragment without its full stop made
    // the reply wait limits.pauseMs. AI settings → voice.endpointingMs sets it; below the voice-activity silence
    // (500 ms, main.ts) it costs the reply no time, because the reply waits for that anyway. utteranceEndMs ends an
    // utterance by the gap between words when noise keeps Deepgram from ever hearing silence.
    const makeStt = (keyterm: string[], diarize: boolean, endpointingMs: number) =>
      new deepgram.STT({
        apiKey: cfg.DEEPGRAM_API_KEY,
        model: 'nova-3',
        language: 'multi', // automatic language detection, incl. switching mid-meeting
        smartFormat: true,
        punctuate: true,
        endpointing: endpointingMs,
        utteranceEndMs: 1000,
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
            vad: vad,
            attemptTimeoutMs: 10_000,
          })
        : primary;
    let sttEngine = withSttFallback(makeStt([], false, DEFAULT_ENDPOINTING_MS));
    let sttShared = withSttFallback(makeStt([], true, DEFAULT_ENDPOINTING_MS));
    const voices = new SharedDeviceVoices();
    // Speaker embeddings for shared devices (models/… from scripts/download-speaker-model.mjs); without the file,
    // Deepgram's diarization alone is used.
    const embedder = new SpeakerEmbedder(process.env['SPEAKER_MODEL_PATH'] || join(appRoot(), 'models', 'wespeaker-resnet34.onnx'));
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
    // Spoken replies when the live voice is not used: the Gemini options plus every configured provider's models
    // (<ID>_MODELS_VOICE, else its models). Ordered once the meeting's AI settings are loaded (below): its chosen
    // provider first, then AI_ROUTE_VOICE, then Gemini.
    const voiceGroups = new Map<string, llm.LLM[]>();
    if (voiceOptions.length) voiceGroups.set('gemini', voiceOptions.map(([m, k]) => voiceLlm(m, k)));
    for (const p of registry) {
      const own = (process.env[`${p.id.toUpperCase()}_MODELS_VOICE`] ?? '').split(',').map((m) => m.trim()).filter(Boolean);
      voiceGroups.set(p.id, (own.length ? own : p.voice.models).map((model) => new openai.LLM({ apiKey: p.voice.apiKey, baseURL: p.voice.baseUrl, model, temperature: 0.4 })));
    }
    if (![...voiceGroups.values()].some((g) => g.length)) throw new Error('No model for spoken replies: set GOOGLE_API_KEY or a provider key such as GROQ_API_KEY');
    logger.info({ providers: aiRouter.names, sttFallback: !!(openaiKey && process.env['OPENAI_STT_MODEL']) }, 'AI providers');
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
        // The AI shows with its configured name (e.g. "Maaya"), not a hard-coded one.
        room.setName(tileName(b.name));
      }
      isWake = b ? wakeMatcher(b) : () => false;
      const terms = b ? [b.name, ...b.wakeWords.filter((w) => /^[\p{Script=Latin}\s'-]+$/u.test(w))].slice(0, 20) : [];
      const endpointing = b?.voice?.endpointingMs ?? DEFAULT_ENDPOINTING_MS;
      sttEngine = withSttFallback(makeStt(terms, false, endpointing));
      sttShared = withSttFallback(makeStt(terms, true, endpointing));
    };
    const reloadBehaviour = async () => {
      if (!mongo) return;
      try {
        const r = await loadBehaviour(mongo.db, info.meetingCode);
        hostId = r.hostId;
        usage.setHost(hostId);
        if (r.budgetLimited) logger.info({ hostId }, 'monthly AI budget reached: optional AI features paused for this meeting');
        applyBehaviour(r.behaviour);
        // Paths and messages only (never the values): the host's settings can hold their own text.
        if (r.notes.defaultIssues.length) logger.error({ issues: r.notes.defaultIssues }, 'stored AI settings (ai_profiles/default) are not valid – using the seed');
        for (const s of r.notes.skipped) logger.warn({ layer: s.layer, issues: s.issues }, 'a stored AI settings layer is not valid and was left out');
        if (r.notes.newerSchema) logger.error({ storedVersion: r.notes.newerSchema.stored }, 'AI settings were written by a newer AuMeet than this agent – settings it does not know are ignored; deploy the agent again');
        if (hostId && r.behaviour?.learnFromReactions) learning = await loadLearning(mongo.db, hostId);
        if (hostId) lessons = await loadLessons(mongo.db, hostId);
      } catch (err) {
        logger.warn({ err }, 'could not load AI behaviour');
      }
    };
    await reloadBehaviour();
    // The spoken-reply fallback, the meeting's chosen provider first (fixed for this meeting).
    const allVoice = orderVoice(voiceGroups, (behaviour as Behaviour | null)?.provider, process.env['AI_ROUTE_VOICE']);
    const brain =
      allVoice.length > 1
        ? new llm.FallbackAdapter({ llms: allVoice, attemptTimeout: Math.max(10, cfg.VOICE_LLM_TIMEOUT_SECONDS), maxRetryPerLLM: 0 })
        : allVoice[0]!;
    logger.info({ voiceOptions: allVoice.length, provider: (behaviour as Behaviour | null)?.provider ?? 'auto' }, 'spoken-reply fallback');

    // Lines the database did not take are spooled to disk (TRANSCRIPT_SPOOL_DIR, a volume in Docker) so they survive a
    // crash; lines an earlier process left there are uploaded now.
    const spoolDir = process.env['TRANSCRIPT_SPOOL_DIR'] || join(appRoot(), 'spool');
    const transcriptSink = mongo ? new TranscriptSink(mongo.db, { spoolDir }) : null;
    if (mongo) {
      void recoverSpool(mongo.db, spoolDir)
        .then((r) => r.files && logger.warn(r, 'recovered transcript lines an earlier agent process could not store'))
        .catch((err) => logger.warn({ err }, 'transcript spool recovery failed'));
    }
    // Utterances still on their way into the transcript (shared devices wait for the voice embedding first).
    const inFlight = new Set<Promise<unknown>>();
    const transcript = new MeetingTranscript(info.meetingCode, room.sessionId, transcriptSink);
    const store = mongo ? new InsightsStore(mongo.db, info.meetingCode, room.sessionId, info.title) : null;

    // Everyone who has been in the meeting, for attributing task owners.
    const people = new Map<string, NotesPerson>();
    const remember = (p: Person) => {
      people.set(p.identity, { identity: p.identity, name: p.name, userId: p.userId });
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
          earlierSessionsBrief(mongo.db, memoryCodes(), room.sessionId, 3, allowedSessions, used),
          loadContinuity(mongo.db, memoryCodes(), room.sessionId, new Date(), allowedSessions),
        ]);
        earlierUsed = used;
      } catch (err) {
        logger.warn({ err }, 'could not load earlier sessions');
      }
    };
    const tools: Record<string, ReturnType<typeof llm.tool>> = {};
    const internal = internalClient(cfg.AUMEET_API_URL, cfg.INTERNAL_API_SECRET || cfg.LIVEKIT_API_SECRET);
    // ---------- organisational memory (what this room may hear is decided by the server) ----------
    const humans = () => room.people();
    const org = new OrgMemory({
      internal,
      meetingCode: info.meetingCode,
      sessionId: room.sessionId,
      people: () => {
        const ids = humans().map((p) => p.userId);
        return { userIds: ids.filter((x): x is string => !!x), guests: ids.some((x) => !x), sharedDevice: humans().some((p) => p.shared) };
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
          if (chat.items.length !== before) {
            if (liveVoice) {
              // A live session cannot forget (and a resumed one would bring the content back): a fresh agent opens a
              // new live session that starts from the pruned conversation.
              assistant = makeAgent(chat);
              session.updateAgent(assistant);
            } else await assistant.updateChatCtx(chat);
          }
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
        const asker = lastSpeaker;
        const askerName = asker?.name ?? [...transcript.all].reverse().find((u) => !u.isAgent)?.speakerName;
        const key = asker?.identity ?? 'room';
        if (pastLookups.busy(key)) return lookupStillRunningNote();
        const gen = roomGeneration;
        const work = org.ask(question, askerName).then((r) => {
          logger.info({ found: r.found, error: r.error ?? null, sources: r.sources.length, withheld: r.withheld ?? 0, ms: Date.now() - t }, 'past meetings question');
          return r;
        });
        const quick = await pastLookups.within(
          key,
          work,
          (behaviour as Behaviour | null)?.voice?.slowLookupMs ?? 1500,
          (r) => answerLater(key, asker, question, () => pastAnswer(r, gen)),
          (err) => {
            logger.warn({ err }, 'past meetings question failed');
            answerLater(key, asker, question, () => "Meeting memory can't be reached right now – say so briefly and offer to try again; don't guess.");
          },
        );
        if (quick) return pastAnswer(quick.value, gen);
        voiceMeter.note('lookup_slow');
        logger.info({ afterMs: Date.now() - t }, 'past meetings question is slow: answering once it is found');
        return lookupCheckingNote();
      },
    });
    /** The past-meetings result as the model is given it (also decides what may be said to this room). */
    const pastAnswer = (r: Awaited<ReturnType<typeof org.ask>>, gen: number): string => {
      // Someone joined while the answer was being looked up: it was for the room before – never say it.
      if (gen !== roomGeneration) return 'The people in the meeting changed while looking this up. Say you will check again if they ask once more; give no details.';
      for (const id of r.sessionIds ?? []) toolSessions.add(id);
      if (r.error) return "Meeting memory can't be reached right now – say so briefly and offer to try again; don't guess.";
      const privateNote = r.withheld
        ? ' Some earlier sessions of this meeting are not shared with everyone present, so they were not used; if it matters, say the host can share them (Prepare → "talk about earlier sessions in front of everyone") or ask in the app – never hint at their content.'
        : '';
      if (!r.found) return `Not found in the meetings everyone here may see. Say you could not find it – do not guess or invent.${privateNote}`;
      return `${r.answer}\nSources: ${r.sources.map((x) => `${x.ref} "${x.meetingTitle}" ${x.date ?? ''}${x.speaker ? ` (${x.speaker})` : ''}`).join('; ')}\n(Say which meeting and date; don't read out the [M1]/[K1]-style refs.)${privateNote}`;
    };
    /** Slow lookups (slowanswers.ts): the result is said in its own reply, whatever was said meanwhile. */
    const pastLookups = new SlowAnswers();
    const answerLater = (key: string, asker: { identity: string; name: string } | null, question: string, result: () => string) => {
      const who = asker?.name ?? 'them';
      queueReply(`lookup:${key}`, () => {
        // Composed when it is said: someone may have joined since the lookup finished.
        const text = result();
        const lang = (asker && languageBy.get(asker.identity)) || lastLanguage;
        voiceOut.updateOptions({ language: voiceLanguage(lang) });
        voiceMeter.replyRequested('lookup_answer');
        voiceMeter.note('lookup_answered_later');
        logger.info({ who: asker?.identity ?? null }, 'answering the past-meetings question now that it was found');
        watchReply('lookup_answer');
        return session.generateReply({ instructions: lateAnswerInstruction(who, question, text, languageName(lang)), allowInterruptions: true });
      });
    };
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
          const known = humans().find((p) => p.name.toLowerCase().startsWith(wanted || '\u0000'));
          if (known && !cameraAllowed(known)) return `${known.name} has not allowed you to see their camera, so you cannot tell. Say so, and that they can allow it with the eye button ("Let the AI see my camera") in the meeting controls – their camera video, which is separate from sharing their screen.`;
          if (known && cameraAllowed(known)) return `${known.name}'s camera is off or no picture has arrived yet.`;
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
        'create, file, raise or log a ticket/bug/story (also one linked to an earlier issue: "link it to the auth failure ' +
        'from Monday"), to take a screenshot or record the screen for it, or answers questions about the ticket. When ' +
        'work that should be tracked comes up you may offer a ticket (linked to the earlier issue it belongs to), but ' +
        'call this only once they say yes. Say what it returns.',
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
    // ---------- running the call: host controls (Zoom; only when Maaya is host or co-host there) ----------
    const controls = room.controls;
    /** The meeting ends for everyone once the goodbye has been said (see AgentStateChanged). */
    let endAfterGoodbye: ReturnType<typeof setTimeout> | null = null;
    /** When the goodbye was asked for: only speech that started after it is the goodbye. */
    let goodbyeAskedAt = 0;
    /** When the AI last started speaking. */
    let speakingSince = 0;
    const endMeetingNow = () => {
      if (endAfterGoodbye) clearTimeout(endAfterGoodbye);
      endAfterGoodbye = null;
      logger.info('ending the meeting for everyone (asked by the host)');
      void controls?.run('end_meeting', {}).then((r) => {
        if (r.ok) return;
        logger.warn({ error: r.error }, 'Zoom did not end the meeting');
        leavingCall = false; // still in the call: carry on
      });
    };
    if (controls) {
      tools['meeting_status'] = llm.tool({
        description:
          'The live state of this Zoom call: your own role (host / co-host / none), everyone present with their role and raised hands, and who is in the waiting room. ' +
          'Use before acting on people when unsure, or when asked who is waiting, who has a hand up, who the host is.',
        parameters: z.object({}),
        execute: async () => {
          const st = controls.state();
          return JSON.stringify({
            yourRole: st.selfRole,
            people: st.people.map((p) => ({ name: p.name, role: p.role, handRaised: p.handRaised })),
            waitingRoom: st.waiting.map((w) => w.name),
          });
        },
      });
      tools['meeting_control'] = llm.tool({
        description:
          'Use the host controls of this Zoom call. Only when the host or a co-host asks you (by voice) – if someone else asks, ask the host first and act once the host agrees. ' +
          'Actions: mute / ask_unmute (a person), mute_all, ask_all_unmute; stop_video / ask_start_video; spotlight / unspotlight (a person), unspotlight_all; ' +
          'lower_hand (a person), lower_all_hands; rename (a person, to new_name); remove (out of the meeting); put_in_waiting_room; ' +
          'make_host, make_cohost, revoke_cohost; admit / remove_from_waiting_room (someone in the waiting room), admit_all; ' +
          'switches with on=true/false: waiting_room (for new arrivals), lock (nobody new can join), mute_on_entry, allow_unmute_self, allow_start_video, allow_rename, allow_chat, allow_whiteboard, ' +
          'recording (cloud recording start/stop), pause_recording (pause/resume); end_meeting (ends it for everyone). ' +
          'remove, remove_from_waiting_room, put_in_waiting_room, make_host, revoke_cohost and end_meeting need confirmed=true: ask "are you sure?" first, and only call with confirmed=true once they said yes. ' +
          'Say what it returns (done, or why not) in a few words.',
        parameters: z.object({
          action: z.enum(Object.keys(CONTROL_ACTIONS) as [ControlAction, ...ControlAction[]]),
          person: z.string().describe('Who it is about (their name as said, or "me" for the person asking); "" when the action is for everyone or a switch'),
          on: z.boolean().describe('For switches: true to turn on / start / pause, false to turn off / stop / resume. Otherwise true.'),
          new_name: z.string().describe('For rename: the new name; otherwise ""'),
          confirmed: z.boolean().describe('true only after the person asking confirmed an action that needs it'),
        }),
        execute: async ({ action, person, on, new_name, confirmed }) => {
          const st = controls.state();
          const d = decideControl(st, lastSpeaker?.identity ?? null, action, person, confirmed);
          if (!d.go) {
            logger.info({ action, asker: lastSpeaker?.identity, why: d.say }, 'host control not done');
            return d.say;
          }
          const { target, who } = d;
          if (action === 'rename' && !new_name.trim()) return 'Ask what the new name should be.';
          logger.info({ action, who, on, by: d.asker }, 'host control');
          voiceMeter.note(`control_${action}`);
          if (action === 'end_meeting') {
            if (st.selfRole !== 'host') return 'Not done: only the host can end the meeting for everyone in Zoom (you are a co-host). The host can end it, or make you host first.';
            // Goodbye first: the call ends when this reply has been said (or after FAREWELL_MAX_MS at the latest).
            if (endAfterGoodbye) clearTimeout(endAfterGoodbye);
            goodbyeAskedAt = Date.now();
            endAfterGoodbye = setTimeout(endMeetingNow, FAREWELL_MAX_MS);
            leavingCall = true;
            return endMeetingInstruction(languageName(lastLanguage));
          }
          const r = await controls.run(action, target, { on, ...(action === 'rename' ? { name: new_name.trim() } : {}) });
          if (!r.ok) logger.warn({ action, code: r.code, error: r.error }, 'Zoom refused a host control');
          return r.ok ? `Done${who ? ` (${who})` : ''}.` : `Not done: ${r.error ?? 'Zoom refused it'}.`;
        },
      });
    }
    // ---------- leaving when asked by voice (every kind of call) ----------
    /** She leaves once her goodbye has been said (see AgentStateChanged), or after FAREWELL_MAX_MS at the latest. */
    let leaveAfterGoodbye: ReturnType<typeof setTimeout> | null = null;
    const leaveNow = () => {
      if (leaveAfterGoodbye) clearTimeout(leaveAfterGoodbye);
      leaveAfterGoodbye = null;
      logger.info('leaving the meeting (asked by voice)');
      room.shutdown('asked to leave');
    };
    room.onShutdown(async () => {
      if (leaveAfterGoodbye) clearTimeout(leaveAfterGoodbye);
      leaveAfterGoodbye = null;
    });
    tools['leave_meeting'] = llm.tool({
      description:
        'Leave this meeting yourself – everyone else stays. Use when someone asks you to leave, go, drop off or says you can go now. ' +
        `Not for ending the meeting for everyone${controls ? ' (that is meeting_control end_meeting)' : ''}. ` +
        'Never say you are leaving without calling this: only this makes you leave. Say what it returns.',
      parameters: z.object({}),
      execute: async () => {
        const present = humans();
        const asker = lastSpeaker;
        const st = controls?.state();
        const role = st && asker ? st.people.find((p) => p.identity === asker.identity)?.role : undefined;
        const askerIsHost = role === 'host' || role === 'cohost' || (!!hostId && !!asker?.userId && asker.userId === hostId);
        const hosts = st ? st.people.filter((p) => p.role === 'host').map((p) => p.name) : present.filter((p) => !!hostId && p.userId === hostId).map((p) => p.name);
        const d = decideLeave({ peoplePresent: present.length, askerIsHost, hosts });
        if (!d.go) {
          logger.info({ asker: asker?.identity ?? null }, 'not leaving: asked by someone other than the host');
          return d.say;
        }
        voiceMeter.note('leave_asked');
        logger.info({ by: asker?.identity ?? null }, 'asked to leave: leaving after the goodbye');
        leavingCall = true;
        goodbyeAskedAt = Date.now();
        if (leaveAfterGoodbye) clearTimeout(leaveAfterGoodbye);
        leaveAfterGoodbye = setTimeout(leaveNow, FAREWELL_MAX_MS);
        return leaveInstruction(languageName(lastLanguage));
      },
    });
    const presentNames = () => humans().map((p) => p.name);
    const composeBase = () =>
      [
        meetingInstructions(info, behaviour),
        prep && renderPrep(prep) ? fence('MEETING PREPARATION', renderPrep(prep)) : '',
        continuity.carryover ? fence('LEFT OPEN AT THE PREVIOUS MEETING', renderCarryover(continuity.carryover)) : '',
        earlier ? fence('EARLIER SESSIONS OF THIS MEETING', earlier) : '',
        memoryOn() ? org.render() : '',
        // Who is here right now (the AI must never claim it cannot see who is in the meeting).
        `PEOPLE IN THE MEETING NOW (besides you): ${presentNames().join(', ') || 'nobody yet'}`,
        controls ? controlsSummary() : '',
      ]
        .filter(Boolean)
        .join('\n\n');
    function controlsSummary(): string {
      const st = controls!.state();
      return controlsContext({
        selfRole: st.selfRole,
        hosts: st.people.filter((p) => p.role === 'host').map((p) => p.name),
        cohosts: st.people.filter((p) => p.role === 'cohost').map((p) => p.name),
        waiting: st.waiting.map((w) => w.name),
        hands: st.people.filter((p) => p.handRaised).map((p) => p.name),
      });
    }
    let baseInstructions = composeBase();
    let latestNotes = '';
    /** Notable things participants showed on camera (only those who allowed it), latest last. */
    let cameraNotes = '';
    /** The instructions as they are now (a fresh agent – live voice fallback, pruned context – starts from these). */
    let instructionsNow = `${baseInstructions}\n\n${notesSection('')}`;
    const refreshInstructions = () => {
      instructionsNow = `${baseInstructions}\n\n${notesSection(latestNotes)}${cameraNotes ? `\n\n${fence('WHAT PARTICIPANTS SHOWED ON CAMERA (observed vs inferred is labelled)', cameraNotes)}` : ''}`;
      return assistant.updateInstructions(instructionsNow).catch(() => {});
    };

    // ---------- Maaya's voice: live (Gemini Live speaks the reply) or standard (text model + Cartesia) ----------
    // AI settings → voice.engine. The live model is checked first; if it can't be reached, the standard voice is used.
    const liveOpts = apiKeys.length ? { apiKey: apiKeys[offset % apiKeys.length]!, model: cfg.GEMINI_LIVE_MODEL, voice: cfg.GEMINI_LIVE_VOICE } : null;
    let liveVoice = false;
    if (liveOpts && (behaviour as Behaviour | null)?.voice?.engine !== 'standard') {
      const check = await liveVoiceAvailable(liveOpts);
      liveVoice = check.ok;
      if (check.ok) logger.info({ model: liveOpts.model, voice: liveOpts.voice }, 'live voice on');
      else logger.warn({ model: liveOpts.model, reason: check.reason }, 'live voice unavailable – using the standard voice');
    }
    /**
     * Maaya's agent. With the live voice its model is Gemini Live, which overrides the session's text model + voice.
     * Every agent gets its OWN live model: given the same model object, the session reuses the old live session (with
     * everything said in it) instead of opening a new one – measured: the pruned conversation was not pruned, and
     * the attempt to delete from it closed the session. A new model object opens a new session from `chatCtx`.
     */
    const makeAgent = (chatCtx?: llm.ChatContext) =>
      new voice.Agent({ instructions: instructionsNow, tools, ...(chatCtx ? { chatCtx } : {}), ...(liveVoice && liveOpts ? { llm: liveVoiceModel(liveOpts) } : {}) });
    let assistant = makeAgent();

    // ---------- conversation intelligence ----------
    const sendInsights = (insights: Insights, to?: string[]) =>
      room.sendInsights(insights, to).catch((err) => logger.warn({ err }, 'could not broadcast insights'));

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
    room.onShutdown(async () => {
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
    const syncScreen = (p: Person) => {
      const want = screenAllowed(p) && screenPolicy().enabled;
      room.wantVideo(p.identity, 'screen', want);
      if (!want) stopWatching(p.identity);
    };
    const watchScreen = (track: VideoSource, p: Person) => {
      if (!screenAllowed(p)) return;
      stopWatching(p.identity);
      const name = p.name;
      const watcher = new ScreenWatcher(track, {
        sampleMs: 1000,
        changeThreshold: () => screenPolicy().changeThreshold,
        onChange: async (img) => !!(await screenIntel.analyse(img, name, 'change')),
      });
      // A call's track can also be recorded for a ticket; sampled pictures (Zoom) cannot.
      screenWatchers.set(p.identity, { watcher, name, trackSid: isFrameFeed(track) ? '' : (track.sid ?? '') });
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
      room.setVision(state);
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
    const syncCamera = (p: Person) => {
      const want = cameraAllowed(p) && cameraPolicy().enabled;
      room.wantVideo(p.identity, 'camera', want);
      if (!want) stopCamera(p.identity);
    };
    const watchCamera = (track: VideoSource, p: Person) => {
      if (!cameraAllowed(p)) return;
      stopCamera(p.identity);
      const name = p.name;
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
          sessionId: room.sessionId,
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
    const speakerOf = (p: Person) => ({ identity: p.identity, name: p.name, userId: p.userId });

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
        if (leavingCall) return;
        // Composed before someone joined (from what the room could hear then): not said.
        if (preparedFor !== roomGeneration) {
          logger.info({ intent: d.intent }, 'remark dropped: the people in the room changed while it was prepared');
          return;
        }
        logger.info({ intent: d.intent, key: d.topicKey, reason: d.reason }, 'speaking up');
        voiceOut.updateOptions({ language: voiceLanguage(lastLanguage) });
        voiceMeter.replyRequested('proactive');
        // A question she asked on her own: the answer ("yes", even without her name) is routed to her as a follow-up.
        if (speak(message)) lastAddressed = { to: addresseeIn(d.addressee, presentNames()), unprompted: true };
      },
      onReaction: (r) => {
        logger.info({ intent: r.intent, reaction: r.reaction }, 'reaction to a remark');
        if (!mongo || !hostId || r.reaction === 'pending') return;
        void recordReaction(mongo.db, {
          hostId, meetingCode: info.meetingCode, sessionId: room.sessionId, intent: r.intent, reaction: r.reaction, message: r.message, at: new Date(r.at),
        }).catch((err) => logger.warn({ err }, 'could not save reaction'));
      },
      log: (msg, data) => logger.debug(data ?? {}, msg),
    });
    const route = geminiRouter(structured);
    // The session's own model + voice are the standard pipeline; the live voice is the agent's model (makeAgent).
    const session = new MeetingVoiceSession({ llm: brain, tts: voiceOut, vad: null, turnDetection: 'manual' });
    /** A sentence that is already written: the live model says it word for word (one voice), else Cartesia reads it. */
    const speak = (text: string): voice.SpeechHandle | null => {
      try {
        return liveVoice
          ? session.generateReply({ instructions: verbatimInstruction(text), allowInterruptions: true })
          : session.say(text, { allowInterruptions: true });
      } catch (err) {
        // E.g. while the voice is being switched (live → standard): the sentence is lost, the meeting goes on.
        voiceMeter.note('reply_failed');
        logger.warn({ err }, 'could not speak');
        return null;
      }
    };

    let lastAgentReplyAt: number | null = null;
    let lastAddressedBy: string | null = null;
    /** Whom the AI last addressed: a person it answered, or the addressee of a remark it made on its own. */
    let lastAddressed: { to: string | null; unprompted: boolean } = { to: null, unprompted: false };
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
        void internal('/voice/slow', { meetingCode: info.meetingCode, sessionId: room.sessionId, sample, summary: voiceMeter.summary() }).catch(() => {});
      },
    });
    const saveVoiceMetrics = async () => {
      if (!mongo || !voiceMeter.takeDirty()) return;
      await mongo.db.collection('meeting_insights').updateOne({ sessionId: room.sessionId }, { $set: { voiceMetrics: voiceMeter.summary() } }).catch(() => {});
    };
    const voiceTimer = setInterval(() => void saveVoiceMetrics(), 30_000);
    room.onShutdown(async () => {
      clearInterval(voiceTimer);
      voiceMeter.agentStopped();
      await saveVoiceMetrics();
    });

    // Per-step timing of each reply: the model's first words and the voice's first audio.
    session.on(voice.AgentSessionEventTypes.MetricsCollected, (ev) => {
      const m = ev.metrics as { type?: string; ttftMs?: number; ttfbMs?: number };
      if (m.type === 'llm_metrics' && typeof m.ttftMs === 'number') voiceMeter.stage('llm', m.ttftMs);
      if (m.type === 'tts_metrics' && typeof m.ttfbMs === 'number') voiceMeter.stage('tts', m.ttfbMs);
      // Live voice: the model's first audio is the whole "speak" step (there is no separate voice).
      if (m.type === 'realtime_model_metrics' && typeof m.ttftMs === 'number' && m.ttftMs >= 0) voiceMeter.stage('llm', m.ttftMs);
    });
    // ---------- reply reliability: a requested reply must be heard, or the room is told it failed ----------
    const notifyStatus = (state: 'error' | 'ok', reason: string) => room.notifyStatus(state, reason);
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
    room.onShutdown(async () => replyStarted());

    /**
     * The reply being prepared and whom it answers. If that person keeps talking before it has said a word (they had
     * only paused), it is cancelled – and asked for again once they finish, so it answers the whole turn instead of
     * being lost.
     */
    let preparing: { identity: string; again: () => void } | null = null;

    /**
     * The voice's connection (Cartesia) is closed by its pool after 5 minutes unused, and the next reply then opens a
     * new one while the person waits for it (prewarm() does nothing while the stale one is still in the pool). When
     * someone starts talking after a quiet stretch, the stale connection is replaced in the background – done long
     * before any reply to what they are saying.
     */
    let voiceUsedAt = Date.now();
    const keepVoiceWarm = () => {
      if (liveVoice || Date.now() - voiceUsedAt < VOICE_CONNECTION_FRESH_MS) return;
      voiceUsedAt = Date.now();
      void voiceOut
        .releaseIdleConnections()
        .then(() => voiceOut.prewarm())
        .catch((err) => logger.debug({ err }, 'could not refresh the voice connection'));
    };

    session.on(voice.AgentSessionEventTypes.AgentStateChanged, (ev) => {
      if (ev.newState !== 'thinking') preparing = null;
      if (ev.newState === 'speaking') voiceUsedAt = speakingSince = Date.now();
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
        if (endAfterGoodbye && speakingSince >= goodbyeAskedAt) endMeetingNow(); // the goodbye has been said
        if (leaveAfterGoodbye && speakingSince >= goodbyeAskedAt) leaveNow();
      }
    });
    // Record what the AI actually said (interrupted replies are truncated to what was spoken).
    session.on(voice.AgentSessionEventTypes.ConversationItemAdded, (ev) => {
      const item = ev.item;
      if (item.type === 'message' && item.role === 'assistant' && item.textContent) {
        if (isPlaceholderLine(item.textContent)) {
          voiceMeter.note('placeholder_reply');
          logger.info({ text: item.textContent.slice(0, 80) }, 'reply without words not recorded');
          return;
        }
        lastAgentText = item.textContent;
        transcript.add({
          speakerId: room.agentIdentity,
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
    // The live voice broke down for good: the rest of the meeting uses the standard voice, same conversation (instead
    // of the library closing the session and Maaya falling silent).
    session.onLiveFailure = () => {
      if (!liveVoice) return false;
      liveVoice = false;
      voiceMeter.note('live_fallback');
      logger.warn('live voice failed – switching to the standard voice for the rest of the meeting');
      assistant = makeAgent(assistant.chatCtx.copy());
      session.updateAgent(assistant);
      return true;
    };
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
          // A live session cannot drop old turns (Gemini compresses them itself): trim only now and then, so the
          // conversation a reconnect re-sends stays bounded without a removal on every line.
          const trimmed = liveVoice && chat.items.length <= MAX_CONTEXT_ITEMS * 2 ? chat : chat.truncate(MAX_CONTEXT_ITEMS);
          await assistant.updateChatCtx(pairedToolCalls(trimmed));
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
    /** One "should I answer?" decision per turn, per speaker (turnrouting.ts). */
    const turnRouting = new TurnRouting();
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

    /** Asked to leave the call: from now on she says nothing but her goodbye. */
    let leavingCall = false;
    /**
     * Nobody may be talking when the AI starts to speak – not the person it answers (the turn gate saw to that) and
     * not anyone else. Waits until the room is quiet, at most `maxMs`; after that it goes ahead (counted, so it shows
     * if this ever happens).
     */
    const waitForQuiet = async (maxMs = (behaviour as Behaviour | null)?.voice?.maxTurnWaitMs ?? 8000) => {
      if (!turnGate.someoneTalking()) return;
      voiceMeter.note('reply_waited_for_quiet');
      const until = Date.now() + maxMs;
      while (turnGate.someoneTalking()) {
        if (Date.now() >= until) {
          voiceMeter.note('reply_over_speech');
          return;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
    };

    // Spoken replies, one at a time, each to its person by name (replyqueue.ts), never over someone talking.
    const replies = new ReplyQueue({ idle: agentIdle, waitUntilIdle, waitForQuiet: () => waitForQuiet(), onError: (err) => logger.warn({ err }, 'queued reply failed') });
    const queueReply = (identity: string, start: () => voice.SpeechHandle | null | undefined) =>
      !leavingCall && replies.add(identity, () => (leavingCall ? null : start()));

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
    const onSpeechStart = (p: Person) => {
      keepVoiceWarm();
      turnGate.speechStart(p.identity);
      voiceMeter.humanSpeechStart(p.identity);
      moderator.humanSpeechStarted(p.identity);
    };
    /**
     * Words are being recognised. Someone really talking stops the AI (full duplex) – but only words do: sound alone
     * (noise, a cough, the AI's own echo) cut replies off before their first word (measured), so it takes
     * voice.interruptMinWords recognised words.
     */
    const onWords = (p: Person, text: string) => {
      turnGate.words(p.identity);
      const words = text.trim().split(/\s+/).filter(Boolean).length;
      if (words < ((behaviour as Behaviour | null)?.voice?.interruptMinWords ?? 2)) return;
      if (session.agentState === 'speaking' || session.agentState === 'thinking') {
        logger.debug({ who: p.identity, words }, 'interrupted by participant');
        const again = session.agentState === 'thinking' && preparing?.identity === p.identity ? preparing.again : null;
        preparing = null;
        if (again) {
          // They paused, the reply started, they went on: answer once the turn is really over.
          voiceMeter.note('reply_deferred');
          turnGate.request(p.identity, again);
        }
        try {
          session.interrupt().await.catch(() => {});
        } catch {
          /* nothing interruptible right now */
        }
      }
    };

    const onUtterance = async (p: Person, text: string, language: string, dgVoice: string | null = null, speechMs = 0, spokenAt?: number, audio?: { pcm: Int16Array; sampleRate: number }) => {
      voiceMeter.transcribed(p.identity);
      // Shared device: which voice this is – speaker embedding first, Deepgram's diarization as fallback.
      let voice = dgVoice;
      if (p.shared) {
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
      const who = voices.label(p.identity, p.name, voice, text);
      const speakerKey = voice === null ? p.identity : `${p.identity}#voice${voice}`;
      transcript.add({
        speakerId: speakerKey,
        speakerName: who,
        // A voice on a shared device may not be the account holder.
        userId: voice === null ? p.userId : null,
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
        // A pause did not end their turn (the reply waits for all of it).
        voiceMeter.note('turn_continued');
        turnGate.utterance(p.identity, text);
        return;
      }
      turnGate.utterance(p.identity, text);

      const speaker = { identity: p.identity, name: who, userId: voice === null ? p.userId : null };
      /** Answer this person (by name) once their turn is over; replies to several people are said one after another. */
      const answer = (why: string, ln: Utterance, turnOver = false) => {
        lastAddressedBy = speakerKey;
        lastAddressed = { to: who, unprompted: false };
        lastSpeaker = speaker;
        const reply = (): void => {
          queueReply(p.identity, () => {
            preparing = { identity: p.identity, again: reply };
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
        };
        if (turnOver) reply();
        else turnGate.request(p.identity, reply);
      };

      /** Should the AI answer this line (said to it, a follow-up, a question it can answer)? Then answer. */
      const routeAndAnswer = async (ln: Utterance, turnOver: boolean) => {
        // One decision per turn (turnrouting.ts): this line is judged together with this person's earlier lines that
        // are still waiting for a decision – and those earlier decisions no longer count (no second reply).
        const { token, turn } = turnRouting.begin(speakerKey, ln);
        const superseded = () => {
          voiceMeter.note('route_superseded');
          logger.info({ line: ln.id }, 'decision dropped: the same person said more meanwhile');
        };
        // Fast path: the configured name (or one of its spellings) was said.
        if (isWake(turn.text)) {
          turnRouting.settle(speakerKey, token);
          return answer('they addressed you by name', ln, turnOver);
        }
        const voiceCfg = (behaviour as Behaviour | null)?.voice;
        // Alone with the AI and asking it something: nobody else it could be meant for (AI settings decide).
        if (answerWithoutCheck(turn, presentNames().length, voiceCfg?.aloneQuestionsSkipCheck ?? true)) {
          turnRouting.settle(speakerKey, token);
          voiceMeter.note('route_skipped_alone');
          return answer('they are talking to you', ln, turnOver);
        }
        if (!behaviour) {
          turnRouting.settle(speakerKey, token);
          return;
        }
        // Otherwise the model judges from context: follow-up, misheard name, question to the room.
        const routeArgs = () => ({
          line: turn,
          recent: transcript.all.slice(-12),
          behaviour: behaviour as Behaviour,
          answerRoomQuestions: prep.replyMode === 'any',
          lastAnswer: lastSpoken(lastAddressed, lastAgentText, lastAgentReplyAt, Date.now()),
          participants: [...people.values()].map((x) => x.name),
          peoplePresent: presentNames().length,
        });
        let d: Awaited<ReturnType<typeof route>>;
        try {
          // Two attempts: a slow one gets company after voice.routeHedgeMs, a failed one is retried at once – a
          // failed or stuck decision must neither swallow a question nor leave the person waiting.
          // The second attempt starts at another model; each model call has its own time limit (a busy model was
          // measured hanging for 20 s).
          d = await hedged(
            (attempt) => route(routeArgs(), { attempt, timeoutMs: voiceCfg?.routeTimeoutMs ?? 4000 }),
            voiceCfg?.routeHedgeMs ?? 1500,
            () => voiceMeter.note('route_hedged'),
          );
        } catch (err) {
          if (!turnRouting.settle(speakerKey, token)) return superseded();
          voiceMeter.note('route_failed');
          logger.warn({ err, line: ln.id }, 'could not decide whether to answer');
          return;
        }
        if (!turnRouting.settle(speakerKey, token)) return superseded();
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
                    return speak(r.say);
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
    const onCopilot = (_p: Person, raw: unknown) => {
      const msg = (raw && typeof raw === 'object' ? raw : {}) as { key?: unknown; kind?: unknown; action?: unknown };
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
          hostId, meetingCode: info.meetingCode, sessionId: room.sessionId, intent: `copilot_${kind}`,
          reaction: msg.action === 'useful' ? 'engaged' : 'rejected', message: key, at: new Date(),
        }).catch(() => {});
      }
    };

    // ---------- chat ----------
    const onChat = async (p: Person, raw: string) => {
      const text = raw.trim();
      if (!text || !p.transcribe) return;
      transcript.add({
        speakerId: p.identity,
        speakerName: p.name,
        userId: p.userId,
        isAgent: false,
        channel: 'chat',
        text,
        language: '',
        at: Date.now(),
      });
      remember(p);
      await appendToContext('user', `${p.name} (in chat): ${text}`);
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
      if (addressed) return replyInChat(p.name);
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
          lastAnswer: lastSpoken(lastAddressed, lastAgentText, lastAgentReplyAt, Date.now()),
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
        if (d.respond) await replyInChat(p.name);
      } catch (err) {
        logger.debug({ err }, 'chat routing failed');
      }
    };

    /** A chat message from the AI (also kept in its context and the transcript). */
    const sendChat = async (out: string) => {
      await room.sendChat(out);
      await appendToContext('assistant', `(in chat) ${out}`);
      transcript.add({
        speakerId: room.agentIdentity, speakerName: getAssistantName(), userId: null, isAgent: true,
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
        await room.sendChat(out);
        await appendToContext('assistant', `(in chat) ${out}`);
        transcript.add({
          speakerId: room.agentIdentity,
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

    const humansPresent = () => humans().length > 0;

    /**
     * The host pressed "Ask Maaya to leave": she stops what she is saying, lets whoever is talking finish (briefly),
     * says goodbye in the meeting's language – in her own words – and the room leaves once it has been heard.
     */
    room.setFarewell?.(async () => {
      leavingCall = true;
      if (!behaviour || !humansPresent()) return;
      try {
        await session.interrupt().await;
      } catch {
        /* nothing to interrupt */
      }
      await waitForQuiet(FAREWELL_QUIET_MS);
      voiceOut.updateOptions({ language: voiceLanguage(lastLanguage) });
      voiceMeter.replyRequested('farewell');
      logger.info('saying goodbye before leaving');
      const h = session.generateReply({ instructions: farewellInstruction(languageName(lastLanguage)), allowInterruptions: false });
      await h.waitForPlayout();
    });

    /**
     * Greetings: when the AI joins it says hello to everyone present; someone who arrives before the conversation has
     * started is greeted by name; once anyone has spoken, nobody is greeted any more (not even later arrivals).
     * Each person at most once. The wording is the model's; AI settings → voice.greet turns it off.
     */
    const greetedPeople = new Set<string>();
    const conversationStarted = () => transcript.all.some((u) => !u.isAgent);
    const greet = (who: Person[], arriving: boolean) => {
      const fresh = who.filter((x) => !greetedPeople.has(x.identity));
      for (const x of fresh) greetedPeople.add(x.identity);
      if (!fresh.length || (behaviour as Behaviour | null)?.voice?.greet === false || conversationStarted()) return;
      queueReply(`greet:${fresh.map((x) => x.identity).join(',')}`, () => {
        if (conversationStarted()) return null; // someone started talking meanwhile: no greeting now
        logger.info({ who: fresh.map((x) => x.identity), arriving }, 'greeting');
        voiceMeter.replyRequested('greeting');
        return session.generateReply({ instructions: greetInstruction(fresh.map((x) => x.name), arriving), allowInterruptions: true });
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
    const sendCaption = (p: Person, text: string, final: boolean) => {
      const seq = captionSeq.get(p.identity) ?? 0;
      if (!final) {
        const now = Date.now();
        if (now - (lastPartialAt.get(p.identity) ?? 0) < CAPTION_THROTTLE_MS) return;
        lastPartialAt.set(p.identity, now);
      } else {
        captionSeq.set(p.identity, seq + 1);
        lastPartialAt.delete(p.identity);
      }
      room.sendCaption({ id: `${p.identity}#${seq}`, identity: p.identity, name: p.name, text, final });
    };

    const listen = (p: Person, open: () => AudioIn) => {
      remember(p);
      // Privacy opt-out: their audio is not processed at all (no transcript, notes or captions).
      if (!p.transcribe) {
        stopListening(p.identity);
        logger.info({ who: p.identity }, 'participant opted out of transcription');
        return;
      }
      listeners.get(p.identity)?.close();
      listeners.set(
        p.identity,
        new ParticipantListener(p, p.shared ? sttShared : sttEngine, vad, {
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
        }, open, p.shared),
      );
      logger.info({ who: p.identity }, 'listening to participant');
    };

    const stopListening = (identity: string) => {
      listeners.get(identity)?.close();
      listeners.delete(identity);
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

    const handlers: RoomHandlers = {
      audio: (p, open) => {
        listen(p, open);
        greetOnce();
      },
      audioEnded: (identity) => stopListening(identity),
      video: (p, kind, track) => (kind === 'screen' ? watchScreen(track, p) : watchCamera(track, p)),
      videoEnded: (identity, kind) => (kind === 'screen' ? stopWatching(identity) : stopCamera(identity)),
      changed: (p, keys) => {
        if (keys.includes('screenAi') || keys.includes('transcribe')) syncScreen(p);
        if (keys.includes('cameraAi') || keys.includes('transcribe')) syncCamera(p);
        if (!(keys.includes('transcribe') || keys.includes('shared'))) return;
        if (keys.includes('shared')) voices.forget(p.identity);
        if (p.transcribe) room.relisten(p.identity); // also switches diarization on/off
        else stopListening(p.identity);
      },
      settings: (raw) => applyRoomSettings(raw),
      playoutGap: (g) => {
        voiceMeter.playoutGap(g);
        if (g.kind === 'late') logger.debug({ ms: g.ms }, 'voice sent late: a gap in the call');
      },
      reconnected: () => {
        logger.info('call connection restored');
        voiceMeter.note('room_reconnected');
        void sendInsights(analyzer.insights);
      },
      issueChanged: () => void desk?.reload().catch(() => {}),
      controlsChanged: (note, kind) => {
        baseInstructions = composeBase();
        void refreshInstructions();
        void appendToContext('user', `(meeting event, not said by anyone) ${note}`);
        if (kind !== 'waiting_join' || !controls || leavingCall) return;
        // Someone is waiting to be let in: the host hears it (unless they asked for quiet, or Maaya cannot admit anyway).
        const st = controls.state();
        if (st.selfRole === 'none' || moderator.isQuiet || !st.waiting.length) return;
        const host = st.people.find((p) => p.role === 'host')?.name ?? '';
        queueReply('waiting-room', () => {
          const now = controls.state().waiting.map((w) => w.name);
          if (!now.length) return null; // already let in
          logger.info({ waiting: now.length }, 'telling the host who is in the waiting room');
          voiceMeter.replyRequested('waiting_room');
          return session.generateReply({ instructions: waitingRoomInstruction(now, host, languageName(lastLanguage)) });
        });
      },
      chat: (p, text) => void onChat(p, text).catch((err) => logger.warn({ err }, 'chat handling failed')),
      copilot: (p, msg) => onCopilot(p, msg),
      join: (p) => {
        if (emptyTimer) clearTimeout(emptyTimer);
        emptyTimer = null;
        remember(p);
        narrowRoom();
        syncScreen(p);
        syncCamera(p);
        // Greeted only if the conversation has not started (a moment later, once their audio is up).
        if (greeted) setTimeout(() => greet([p], true), 1500);
        // Late joiners get the notes so far right away.
        if (analyzer.insights.analyzedThrough > 0 || analyzer.insights.carryover) void sendInsights(analyzer.insights, [p.identity]);
      },
      leave: (p) => {
        stopListening(p.identity);
        stopWatching(p.identity);
        stopCamera(p.identity);
        moderator.participantLeft(p.identity);
        turnGate.forget(p.identity);
        turnRouting.forget(p.identity);
        languageBy.delete(p.identity);
        refreshOrg();
        refreshScope(3000);
        baseInstructions = composeBase(); // who is in the room
        void refreshInstructions();
        if (!humansPresent() && !emptyTimer) {
          emptyTimer = setTimeout(() => {
            if (!humansPresent()) room.shutdown('everyone left');
          }, EMPTY_ROOM_GRACE_MS);
        }
      },
    };

    const tickTimer = setInterval(() => moderator.tick(), 2_000);
    room.onShutdown(async () => {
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

    // Handlers are attached first so no early audio is missed.
    await room.connect(handlers);
    await room.startSession(session, assistant);
    sessionReady = true;
    if (behaviour) room.setName(tileName((behaviour as Behaviour).name));

    // Count everyone present as attending, and listen to anyone whose audio arrived during connect.
    for (const p of humans()) {
      remember(p);
      syncScreen(p);
      syncCamera(p);
      if (!listeners.has(p.identity)) room.relisten(p.identity);
    }
    greetOnce();
    logger.info({ meeting: info.meetingCode, call: room.kind }, 'AI joined');
}
