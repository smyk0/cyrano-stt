'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { formatElapsed } = require('./liveFeed');

test('formatElapsed formats sub-minute durations as mm:ss.d', () => {
  assert.equal(formatElapsed(19500), '00:19.5');
});

test('formatElapsed formats multi-minute durations', () => {
  assert.equal(formatElapsed(67100), '01:07.1');
});

test('formatElapsed rounds to the nearest tenth of a second', () => {
  assert.equal(formatElapsed(700), '00:00.7');
});

test('formatElapsed floors negative/zero input to 00:00.0', () => {
  assert.equal(formatElapsed(-50), '00:00.0');
});
