'use strict';

// Every provider module exports createSession({ onTranscript }) returning
//   { sendAudio(mulawBuffer), close() }
// onTranscript is called with { text, isFinal, atMs } as results arrive.
// mulawBuffer is the RAW 8-bit G.711 mu-law bytes Twilio sends (before our
// own PCM16 decode for VAD) — most telephony-facing STT providers, OpenAI's
// Realtime API included, accept 8kHz mu-law natively, so handing it over
// undecoded avoids a pointless decode/resample round trip. If a provider you
// add genuinely needs PCM16 instead, decode inside that provider module.
//
// To add a real provider: create ./<name>Provider.js with that shape, add
// it to the map below, and set STT_PROVIDER=<name> in .env.
const PROVIDERS = {
  stub: () => require('./stubProvider').createSession,
  openai: () => require('./openaiProvider').createSession,
};

function createSttProvider() {
  const provider = process.env.STT_PROVIDER || 'stub';
  const factory = PROVIDERS[provider];
  if (!factory) {
    throw new Error(
      `Unknown STT_PROVIDER "${provider}" — implement node-server/stt/${provider}Provider.js ` +
      `with the same createSession({ onTranscript }) shape and register it in stt/index.js.`
    );
  }
  return factory();
}

module.exports = { createSttProvider };
