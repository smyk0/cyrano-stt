'use strict';

// Deterministic stand-in: emits a fixed line of "transcript" text once
// enough audio has accumulated, so downstream code (transcript buffer, LLM
// call) can be built and verified before a real STT provider is wired in.
// Replace STT_PROVIDER in .env once you've picked a real one.
const STUB_TEXT = '[stub STT — replace STT_PROVIDER before demo]';
const STUB_TRIGGER_BYTES = 4000; // ~0.5s of 8kHz 8-bit mu-law

function createSession({ onTranscript }) {
  let bytesSeen = 0;
  let emitted = false;
  return {
    sendAudio(mulawBuffer) {
      bytesSeen += mulawBuffer.length;
      if (!emitted && bytesSeen > STUB_TRIGGER_BYTES) {
        emitted = true;
        onTranscript({ text: STUB_TEXT, isFinal: true, atMs: Date.now() });
      }
    },
    close() {},
  };
}

module.exports = { createSession, STUB_TEXT };
