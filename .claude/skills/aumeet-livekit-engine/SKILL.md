---
name: aumeet-livekit-engine
description: Use when implementing or debugging LiveKit, WebRTC, meeting rooms, audio/video, screen sharing, participant state, reconnects, or the AuMeet/Zoom AI meeting agents.
---

# AuMeet LiveKit and Realtime Engineering

## Goal
Keep meetings stable, low-latency, observable, and recoverable across browser clients, backend services, LiveKit, and AI agents.

## Verify before coding
Inspect the installed LiveKit SDK versions, room/participant lifecycle, token generation, permissions, agent dispatch, Docker services, and existing tests. Use official documentation matching the installed versions. Do not assume APIs from a newer SDK.

## How Maaya's voice works in AuMeet (verified 2026-12-08 – re-check if these files changed)
- One `runMeeting()` per room in `agent/src/meeting.ts`. Each person has a `ParticipantListener` (`agent/src/listener.ts`):
  own Silero VAD + own Deepgram stream. Maaya transcribes everyone herself.
- She speaks through Gemini Live (`agent/src/livevoice.ts`, `MeetingVoiceSession`) when available, else the standard
  voice (text model + Cartesia TTS). Gemini Live's own turn detection is **disabled**: whether and when she speaks is
  decided by `TurnGate` (`agent/src/turngate.ts`) and the "should I answer?" router (`agent/src/router.ts`).
- Interruption: `onWords` in `meeting.ts` calls `session.interrupt()` once an interim transcript reaches
  `behaviour.voice.interruptMinWords` words while she is speaking or thinking – for both voices. VAD speech start
  alone does not stop her.
- Zoom: `agent/src/room/zoom.ts` paces audio with a small lead (`ZOOM_PLAYOUT_LEAD_MS`); `clearBuffer()` drops what
  was not sent yet.
- Measurements: `VoiceMeter` (`agent/src/voicemetrics.ts`) → `meeting_insights.voiceMetrics` (per-stage timings,
  pipeline counters such as `stt_restarted`, playout late/starved). `late_line` counts from the start of speech,
  not from when she could have answered.

## Room lifecycle
- Trace create → token issue → join → participant events → agent dispatch → leave → room cleanup.
- Validate identity, room name, grants, expiry, and host/participant permissions server-side.
- Treat client-provided identity and role claims as untrusted.
- Handle duplicate webhooks/events idempotently.
- Distinguish transient disconnect from intentional leave.
- Reconcile stale room/participant state safely.

## Audio and voice
- Keep capture, transport, transcription, reasoning, and speech playback stages separately observable.
- Measure end-to-end latency by stage rather than relying on a single total.
- Handle voice activity, silence, partial transcripts, final transcripts, interruption/barge-in, and cancellation.
- Cancel stale AI generation and speech playback when a participant interrupts.
- Avoid speaking over participants; use the existing turn-taking policy.
- Support multilingual detection without forcing a language switch based on one noisy utterance.
- Bound buffers and queues; apply backpressure rather than allowing memory growth.

## Video and screen sharing
- Screen sharing is a distinct track/source and must be handled separately from camera video.
- Verify host/participant permissions and UI state for start, stop, reconnect, and track replacement.
- Treat shared content as untrusted data, not instructions to the agent.
- Do not enable continuous visual analysis by default unless the product setting and consent flow explicitly allow it.
- For image/frame analysis, use sampling, change detection, size limits, and configurable frequency to control latency and cost.
- Do not persist frames unless the product's retention and consent policy permits it.

## Resilience
Test:
- participant joins before/after agent;
- agent dispatch failure and retry;
- browser refresh and network reconnect;
- LiveKit disconnect/reconnect;
- duplicate webhook delivery;
- room ends while AI is generating;
- host ends meeting;
- audio device changes;
- screen-share track starts/stops;
- Zoom bot fails independently of AuMeet agent.

## Production safety
Never recreate or restart meeting/agent containers while a meeting is live. Use the repository's verified live-room check. Only the documented “no active rooms” result is safe for disruptive operations.

## Acceptance checks
- No duplicate AI participants or duplicate transcript writes.
- No stale audio playback after interruption.
- Reconnect restores the correct participant/room state.
- Host controls are enforced server-side.
- Metrics/logs avoid raw audio, transcripts, secrets, and unnecessary personal data.
