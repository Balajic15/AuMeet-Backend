import { voice } from '@livekit/agents';
import * as google from '@livekit/agents-plugin-google';
import { GoogleGenAI, Modality } from '@google/genai';

/*
 * Maaya's live voice: Gemini Live speaks the reply itself (text in → speech out), instead of a text model whose
 * answer is then read out by a separate voice. Measured from the production host (Dec 2026, same key, same
 * question): first audio after ~0.5–0.8 s with gemini-3.8-live, against ~0.8–4.5 s of text plus ~0.2 s of voice
 * with the standard pipeline.
 *
 * Only the speaking changes: Maaya still hears every person through her own speech-to-text, decides whom to answer
 * and when, and asks for each reply with the same instructions – the live model receives the conversation as text.
 */

export interface LiveVoiceOptions {
  apiKey: string;
  model: string;
  voice: string;
}

/** The Gemini Live model for an Agent's `llm` (one instance serves every session it opens). */
export function liveVoiceModel(o: LiveVoiceOptions): google.realtime.RealtimeModel {
  return new google.realtime.RealtimeModel({
    apiKey: o.apiKey,
    model: o.model,
    voice: o.voice,
    modalities: [Modality.AUDIO],
    temperature: 0.4,
    // No audio goes in (Maaya transcribes each person herself); what she says comes back as text for the transcript.
    inputAudioTranscription: null,
    outputAudioTranscription: {},
    // Meetings run for hours: the oldest turns slide out instead of the session hitting its limit.
    contextWindowCompression: { slidingWindow: {} },
    // Maaya decides when to speak (turn gate, routing); the model never detects turns on its own.
    realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
  });
}

/**
 * Can this key open a live session with this model right now? Checked when a meeting starts, so a model that is
 * not available (key without access, model retired, outage) falls back to the standard voice instead of silence.
 */
export async function liveVoiceAvailable(
  o: LiveVoiceOptions,
  timeoutMs = 6000,
  connect: (o: LiveVoiceOptions, signal: { closed: boolean }) => Promise<{ close: () => void }> = defaultConnect,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const signal = { closed: false };
  let timer: NodeJS.Timeout | undefined;
  try {
    const session = await Promise.race([
      connect(o, signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs);
      }),
    ]);
    session.close();
    return { ok: true };
  } catch (err) {
    signal.closed = true;
    return { ok: false, reason: String((err as Error)?.message ?? err).slice(0, 200) };
  } finally {
    clearTimeout(timer);
  }
}

async function defaultConnect(o: LiveVoiceOptions, signal: { closed: boolean }): Promise<{ close: () => void }> {
  const ai = new GoogleGenAI({ apiKey: o.apiKey });
  return new Promise((resolve, reject) => {
    let session: { close: () => void } | null = null;
    let setupSeen = false;
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      session?.close();
      reject(err);
    };
    // Accepted only once the server confirmed the setup (a wrong model or key closes the socket instead) AND the
    // client has its session object – whichever of the two comes last settles it.
    const maybeReady = () => {
      if (settled || !setupSeen || !session) return;
      settled = true;
      if (signal.closed) session.close();
      else resolve(session);
    };
    ai.live
      .connect({
        model: o.model,
        config: { responseModalities: [Modality.AUDIO] },
        callbacks: {
          onmessage: (m: { setupComplete?: unknown }) => {
            if (m.setupComplete === undefined) return;
            setupSeen = true;
            maybeReady();
          },
          onerror: (e: unknown) => fail(new Error(String((e as Error)?.message ?? e))),
          onclose: (e: { code?: number; reason?: string }) => fail(new Error(e.reason || `closed (${e.code})`)),
        },
      })
      .then((s) => {
        session = s;
        if (settled) s.close();
        else maybeReady();
      }, (err: unknown) => fail(err instanceof Error ? err : new Error(String(err))));
  });
}

type SessionError = Parameters<voice.AgentSession['_onError']>[0];

/**
 * The meeting's voice session. An unrecoverable error of the live model would make the library close the whole
 * session at once (it retries STT / LLM / TTS errors a few times first, live-model errors not at all) – Maaya
 * would fall silent for the rest of the meeting. `onLiveFailure` gets the chance to switch to the standard voice
 * instead; it returns true when it did. Every other error is handled exactly as before.
 */
export class MeetingVoiceSession extends voice.AgentSession {
  onLiveFailure: ((error: SessionError) => boolean) | null = null;

  override _onError(error: SessionError): void {
    if (error.type === 'realtime_model_error' && !error.recoverable && this.onLiveFailure?.(error)) return;
    super._onError(error);
  }
}
