'use strict';

/*
 * T3.1-T3.3 — VAD + turn-taking pause detection. Node port of the Python
 * stack's vad/detector.py, kept behaviorally identical:
 *
 * 1. Audio is chopped into fixed-size frames (the underlying WebRTC VAD
 *    requires exactly 10, 20, or 30ms of 16-bit mono PCM per call — we use
 *    20ms frames, 320 bytes at 8kHz).
 * 2. Each frame is classified independently as speech/not-speech by
 *    `node-vad` — literally the same WebRTC VAD C++ code Python's
 *    `webrtcvad` package wraps (both are extracted from Chromium's
 *    common_audio/vad), so the two stacks' raw classification behavior
 *    matches, not just the surrounding logic.
 * 3. A single frame's decision is noisy — we smooth with "hangover" logic:
 *    only flip from speaking to silent after HANGOVER_FRAMES consecutive
 *    silent frames, absorbing brief natural dips (plosives, breaths).
 * 4. Once a silence run is confirmed, we track how long it's been running;
 *    only when it crosses PAUSE_THRESHOLD_MS do we call it a real turn
 *    boundary rather than a mid-thought pause.
 *
 * PAUSE_THRESHOLD_MS started at 600ms (per T3.1's initial estimate), was
 * raised to 1100ms after a real call showed 600ms far too eager (see the
 * Python stack's git history / logs/ analysis), then tuned down to 900ms
 * after further live testing — kept in sync here.
 */

const VAD = require('node-vad');

const FRAME_MS = 20;
const SAMPLE_RATE = 8000;
const SAMPLE_WIDTH = 2;
const FRAME_BYTES = (SAMPLE_RATE * FRAME_MS / 1000) * SAMPLE_WIDTH; // 320

const HANGOVER_FRAMES = 5; // 5 * 20ms = 100ms of confirmed silence before flipping state
// Was re-validated at 900ms against logs/vad_CF81da8...jsonl (see git
// history) — that log's real pauses cleanly separated breaths (100-680ms)
// from turn boundaries (880ms+), with 900ms sitting right in the gap.
// Lowered to 600ms after a live two-person test call showed a different
// failure mode entirely: in fast, natural back-and-forth conversation, the
// "you" leg routinely started responding well under 900ms after the
// counterparty stopped talking — so by the time the safe window opened, you
// were already speaking, and maybeTriggerWhisper's own "don't interrupt
// you" gate (server.js) suppressed the trigger every time. 900ms was tuned
// against pause *shape* alone; it didn't account for how fast a real
// conversational partner replies. 600ms is the original T3.1 estimate this
// constant started at — MIN_SPEECH_MS_BEFORE_TRIGGER and
// WHISPER_COOLDOWN_MS (server.js) remain the actual anti-spam gates, so
// this mainly trades "might catch a breath" for "catches more real turns
// before you jump back in" — re-run scripts/analyze_vad_log.js against a
// fresh log if this needs re-tuning again.
const PAUSE_THRESHOLD_MS = 600;

class StreamingPauseDetector {
  constructor({
    mode = VAD.Mode.AGGRESSIVE,
    hangoverFrames = HANGOVER_FRAMES,
    pauseThresholdMs = PAUSE_THRESHOLD_MS,
  } = {}) {
    this.vad = new VAD(mode);
    this.hangoverFrames = hangoverFrames;
    this.pauseThresholdMs = pauseThresholdMs;
    this.isSpeaking = false;
    this.silentRun = 0;
    this.silenceStartMs = null;
    this.safeWindowEmitted = false;
    this.tMs = 0;
  }

  // Feed one FRAME_MS (20ms) frame of 16-bit PCM. Must be awaited and called
  // strictly in order (frame arrival order), since VAD state is sequential.
  // Returns a list of 0+ events, matching the Python detector's shape.
  async processFrame(frameBytes) {
    const event = await this.vad.processAudio(frameBytes, SAMPLE_RATE);
    const rawSpeech = event === VAD.Event.VOICE;
    const events = [];

    if (rawSpeech) {
      if (!this.isSpeaking) {
        this.isSpeaking = true;
        events.push({ type: 'speech_started', atMs: this.tMs });
      }
      this.silentRun = 0;
      this.silenceStartMs = null;
      this.safeWindowEmitted = false;
    } else {
      this.silentRun += 1;
      if (this.isSpeaking && this.silentRun >= this.hangoverFrames) {
        this.isSpeaking = false;
        this.silenceStartMs = this.tMs - (this.hangoverFrames - 1) * FRAME_MS;
        this.safeWindowEmitted = false;
        events.push({ type: 'went_silent', atMs: this.silenceStartMs });
      }

      if (!this.isSpeaking && this.silenceStartMs !== null && !this.safeWindowEmitted) {
        const duration = this.tMs - this.silenceStartMs;
        if (duration >= this.pauseThresholdMs) {
          this.safeWindowEmitted = true;
          events.push({
            type: 'safe_window_open',
            atMs: this.tMs,
            silenceDurationMs: duration,
          });
        }
      }
    }

    this.tMs += FRAME_MS;
    return events;
  }
}

module.exports = {
  FRAME_MS,
  SAMPLE_RATE,
  SAMPLE_WIDTH,
  FRAME_BYTES,
  HANGOVER_FRAMES,
  PAUSE_THRESHOLD_MS,
  StreamingPauseDetector,
};
