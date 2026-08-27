'use strict';

// Deterministic no-network provider so the service is runnable out of the box.
// Emits one canned partial + final transcript per session, timed off the
// first audio chunk received, so the plumbing can be exercised without a
// real STT vendor.
function createSession({ onTranscript }) {
  let chunks = 0;
  let timer = null;

  return {
    sendAudio(_buffer) {
      chunks += 1;
      if (chunks === 1) {
        timer = setTimeout(() => {
          onTranscript({ text: 'hello', isFinal: false, atMs: Date.now() });
        }, 150);
      }
    },
    close() {
      if (timer) clearTimeout(timer);
      onTranscript({ text: 'hello from the node stt service', isFinal: true, atMs: Date.now() });
    },
  };
}

module.exports = { createSession };
