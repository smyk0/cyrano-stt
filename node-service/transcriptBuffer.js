'use strict';

// Per-conference rolling transcript, tagged by speaker label ("you" /
// "counterparty"), windowed by total character count so the LLM prompt
// (see llm/cueGenerator.js) doesn't grow unbounded over a long call.
class TranscriptBuffer {
  constructor({ maxChars = 4000 } = {}) {
    this.maxChars = maxChars;
    this.lines = []; // { speaker, text, atMs }
  }

  addFinal(speaker, text, atMs) {
    if (!text) return;
    this.lines.push({ speaker, text, atMs });
    this._trim();
  }

  _trim() {
    let total = this.lines.reduce((n, l) => n + l.text.length, 0);
    while (total > this.maxChars && this.lines.length > 1) {
      total -= this.lines.shift().text.length;
    }
  }

  render() {
    return this.lines.map((l) => `[${l.speaker}]: ${l.text}`).join('\n');
  }
}

module.exports = { TranscriptBuffer };
