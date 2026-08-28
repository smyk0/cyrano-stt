'use strict';

// Streams one leg's raw G.711 mu-law audio directly to OpenAI's Realtime
// API (GA, not the old Beta shape — see below) in transcription-only mode
// (no conversational response — just streaming ASR), per the confirmed
// decision to use OpenAI for STT/LLM/TTS rather than a separate vendor. One
// session per leg, matching the existing per-speaker WebSocket separation
// in server.js — no diarization needed.
//
// GA vs Beta, verified directly against the live API (2026-08-26): the old
// `OpenAI-Beta: realtime=v1` header now gets a hard `beta_api_shape_disabled`
// rejection — that header must NOT be sent. The session-config message type
// is `session.update` (not `transcription_session.update`), and the audio
// format lives at `session.audio.input.format = { type: "audio/pcmu" }`
// (not a flat `input_audio_format` string) for 8kHz mu-law, confirmed via a
// `session.updated` echo. Transcript event names below
// (conversation.item.input_audio_transcription.{delta,completed}) are
// unverified against this GA shape — if nothing reaches onTranscript, check
// for "[stt:openai] unhandled event" lines, which log the real event type.
const WebSocket = require('ws');

const REALTIME_URL = 'wss://api.openai.com/v1/realtime?intent=transcription';

function createSession({ onTranscript }) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error('OPENAI_API_KEY is not set — required for STT_PROVIDER=openai.');
  }
  const model = process.env.OPENAI_STT_MODEL || 'gpt-4o-mini-transcribe';

  const ws = new WebSocket(REALTIME_URL, {
    headers: {
      Authorization: `Bearer ${apiKey}`,
    },
  });

  let ready = false;
  const pendingChunks = [];

  function sendAudioChunk(mulawBuffer) {
    ws.send(JSON.stringify({
      type: 'input_audio_buffer.append',
      audio: mulawBuffer.toString('base64'),
    }));
  }

  ws.on('open', () => {
    ws.send(JSON.stringify({
      type: 'session.update',
      session: {
        type: 'transcription',
        audio: {
          input: {
            format: { type: 'audio/pcmu' },
            transcription: { model },
            // Let OpenAI's own VAD segment turns for transcription purposes
            // — this is independent of, and doesn't replace, Cyrano's own
            // vad/detector.js gating that decides when to actually whisper.
            turn_detection: { type: 'server_vad' },
          },
        },
      },
    }));
    ready = true;
    while (pendingChunks.length) sendAudioChunk(pendingChunks.shift());
  });

  ws.on('message', (raw) => {
    let event;
    try {
      event = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (event.type === 'conversation.item.input_audio_transcription.completed') {
      onTranscript({ text: event.transcript, isFinal: true, atMs: Date.now() });
    } else if (event.type === 'conversation.item.input_audio_transcription.delta') {
      onTranscript({ text: event.delta, isFinal: false, atMs: Date.now() });
    } else if (event.type === 'error') {
      console.error('[stt:openai] realtime error:', JSON.stringify(event.error || event));
    } else if (![
      'session.created',
      'session.updated',
      'input_audio_buffer.speech_started',
      'input_audio_buffer.speech_stopped',
      'input_audio_buffer.committed',
      'conversation.item.added',
      'conversation.item.done',
    ].includes(event.type)) {
      // Log anything unrecognized rather than silently dropping it — the
      // fastest way to reconcile this file against the live API's actual
      // event names is to read what it's really sending.
      console.log('[stt:openai] unhandled event:', event.type);
    }
  });

  ws.on('error', (err) => {
    console.error('[stt:openai] websocket error:', err.message);
  });

  return {
    sendAudio(mulawBuffer) {
      if (!ready) {
        pendingChunks.push(mulawBuffer);
        return;
      }
      sendAudioChunk(mulawBuffer);
    },
    close() {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
    },
  };
}

module.exports = { createSession };
