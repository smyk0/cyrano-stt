'use strict';

// Every provider exports createSession({ onTranscript }) returning
//   { sendAudio(mulawBuffer), close() }
// onTranscript is called with { text, isFinal, atMs } as results arrive.
//
// To add a real provider: create ./<name>Provider.js with that shape and
// register it below, then set STT_PROVIDER=<name>.
const PROVIDERS = {
  stub: () => require('./stubProvider').createSession,
  openai: () => require('./openaiProvider').createSession,
};

function createSttProvider() {
  const provider = process.env.STT_PROVIDER || 'stub';
  const factory = PROVIDERS[provider];
  if (!factory) {
    throw new Error(
      `Unknown STT_PROVIDER "${provider}" — implement providers/${provider}Provider.js ` +
      `with the same createSession({ onTranscript }) shape and register it in providers/index.js.`
    );
  }
  return factory();
}

module.exports = { createSttProvider };
