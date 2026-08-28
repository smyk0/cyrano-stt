'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { TranscriptBuffer } = require('./transcriptBuffer');

test('renders lines tagged by speaker in insertion order', () => {
  const buf = new TranscriptBuffer();
  buf.addFinal('counterparty', 'the range we budgeted is $95-105k', 1000);
  buf.addFinal('you', 'that is lower than I expected', 2000);
  assert.equal(
    buf.render(),
    '[counterparty]: the range we budgeted is $95-105k\n[you]: that is lower than I expected'
  );
});

test('trims oldest lines once maxChars is exceeded, keeping at least one line', () => {
  const buf = new TranscriptBuffer({ maxChars: 10 });
  buf.addFinal('you', 'aaaaaaaaaa', 1000); // 10 chars, at the limit
  buf.addFinal('you', 'bbbbbbbbbb', 2000); // pushes total over -> should drop the first
  assert.equal(buf.render(), '[you]: bbbbbbbbbb');
});

test('ignores empty/undefined text', () => {
  const buf = new TranscriptBuffer();
  buf.addFinal('you', '', 1000);
  buf.addFinal('you', undefined, 2000);
  assert.equal(buf.render(), '');
});
