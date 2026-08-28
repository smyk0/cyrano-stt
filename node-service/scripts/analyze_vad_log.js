'use strict';

// Usage: node scripts/analyze_vad_log.js <path-to-vad_*.jsonl> [candidateThresholdMs...]
//
// Retunes PAUSE_THRESHOLD_MS against a recorded call's real pause lengths.
//
// IMPORTANT: a logged `safe_window_open` event's `silence_duration_ms` is
// NOT the real pause length — the detector emits that event the instant
// cumulative silence first crosses whatever PAUSE_THRESHOLD_MS was active
// when the log was captured, so the field is always exactly that threshold
// (verified against logs/vad_CF81da8...jsonl: all 31 safe_window_open
// events in that log read exactly 600ms, the threshold at capture time —
// it tells you nothing about how much longer the silence actually ran).
//
// Instead, this reconstructs each speaker's ACTUAL pause length from
// consecutive `went_silent` -> `speech_started` event pairs (or ->end of
// log, for a pause that was still open when the call ended) and evaluates
// candidate thresholds against those real durations.
//
// Handles both the Python stack's snake_case log field names (at_ms) and
// the Node stack's camelCase ones (atMs), since either may be handed in.

const fs = require('fs');

const [, , logPath, ...candidateArgs] = process.argv;

if (!logPath) {
  console.error('Usage: node scripts/analyze_vad_log.js <path-to-vad_*.jsonl> [candidateThresholdMs...]');
  process.exit(1);
}

const candidates = candidateArgs.length ? candidateArgs.map(Number) : [900, 1000, 1100, 1200];

const lines = fs
  .readFileSync(logPath, 'utf8')
  .trim()
  .split('\n')
  .filter(Boolean)
  .map((line) => JSON.parse(line));

const vadEvents = lines.filter((l) => l.kind === 'vad_event');

function atMsOf(event) {
  return event.at_ms ?? event.atMs;
}

// Reconstruct real pause durations, per speaker, in event order.
const pausesBySpeaker = {};
const openSilenceStart = {};

for (const event of vadEvents) {
  const speaker = event.speaker;
  if (event.type === 'went_silent') {
    openSilenceStart[speaker] = atMsOf(event);
  } else if (event.type === 'speech_started' && openSilenceStart[speaker] != null) {
    const durationMs = atMsOf(event) - openSilenceStart[speaker];
    (pausesBySpeaker[speaker] ||= []).push(durationMs);
    delete openSilenceStart[speaker];
  }
}

const allPauses = Object.values(pausesBySpeaker).flat();

console.log(`log: ${logPath}`);
console.log(`reconstructed pauses (went_silent -> speech_started pairs): ${allPauses.length}`);
for (const [speaker, pauses] of Object.entries(pausesBySpeaker)) {
  console.log(`  speaker=${speaker}: ${pauses.length} pauses, lengths=[${pauses.sort((a, b) => a - b).join(', ')}]ms`);
}
console.log('');

for (const candidateMs of candidates) {
  const wouldOpenSafeWindow = allPauses.filter((d) => d >= candidateMs).length;
  console.log(`at ${candidateMs}ms threshold: ${wouldOpenSafeWindow} of ${allPauses.length} reconstructed pauses would open a safe window`);
}

console.log('');
console.log('Note: this counts EVERY confirmed pause on EITHER track, not just');
console.log('whisper-eligible ones (counterparty-only, gated by cooldown/min-speech in');
console.log('_maybe_trigger_whisper/maybeTriggerWhisper) — use it to judge how "eager"');
console.log('a candidate threshold is against real breath/inter-phrase pause lengths,');
console.log('then cross-check the actual trigger rate with a live test call.');
