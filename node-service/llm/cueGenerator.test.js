'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildUserMessage, loadSystemPrompt, cleanCueText } = require('./cueGenerator');

test('buildUserMessage embeds the transcript verbatim', () => {
  const msg = buildUserMessage('[counterparty]: hello');
  assert.match(msg, /\[counterparty\]: hello/);
});

test('buildUserMessage labels a single-turn transcript as the latest turn, with no earlier-context block', () => {
  const msg = buildUserMessage('[counterparty]: hello');
  assert.match(msg, /LATEST TURN.*\n\[counterparty\]: hello/);
  assert.doesNotMatch(msg, /EARLIER CONTEXT/);
});

test('buildUserMessage splits a multi-turn transcript into earlier context vs. the latest turn', () => {
  const transcript = '[you]: so about the pricing\n[counterparty]: got it\n[counterparty]: when are the northern lights visible?';
  const msg = buildUserMessage(transcript);
  assert.match(msg, /EARLIER CONTEXT.*\n\[you\]: so about the pricing\n\[counterparty\]: got it/s);
  assert.match(msg, /LATEST TURN.*\n\[counterparty\]: when are the northern lights visible\?/);
  // the latest line must not also appear inside the earlier-context block
  const earlierBlock = msg.split('LATEST TURN')[0];
  assert.doesNotMatch(earlierBlock, /northern lights/);
});

test('buildUserMessage handles an empty transcript without throwing', () => {
  const msg = buildUserMessage('');
  assert.match(msg, /no transcript yet/);
});

test('buildUserMessage omits the last-cue block when no lastCue is given', () => {
  const msg = buildUserMessage('[counterparty]: hello');
  assert.doesNotMatch(msg, /YOUR LAST CUE/);
});

test('buildUserMessage includes the last cue with an anti-repetition instruction when given', () => {
  const msg = buildUserMessage('[counterparty]: hello', { lastCue: 'Ask about their priorities.' });
  assert.match(msg, /YOUR LAST CUE was: "Ask about their priorities\."/);
  assert.match(msg, /only give this same idea\/phrasing again if it is still clearly the single most relevant point/);
});

test('loadSystemPrompt defaults to the sales_pitch domain', () => {
  const prompt = loadSystemPrompt();
  assert.match(prompt, /Cyrano/);
  assert.match(prompt, /EXTREME BREVITY/);
});

test('loadSystemPrompt loads the trip_friend domain, including its Iceland selling points', () => {
  const prompt = loadSystemPrompt('trip_friend');
  assert.match(prompt, /Iceland/);
  assert.match(prompt, /Northern Lights/);
});

test('loadSystemPrompt loads the hr_recruiting domain', () => {
  const prompt = loadSystemPrompt('hr_recruiting');
  assert.match(prompt, /Candidate/);
  assert.match(prompt, /competing offer/);
});

test('loadSystemPrompt throws a clear error for an unknown domain', () => {
  assert.throws(() => loadSystemPrompt('not_a_real_domain'), /Unknown domain "not_a_real_domain"/);
});

test('cleanCueText strips a wrapping quote pair', () => {
  assert.equal(cleanCueText('"Lock in a call date together."'), 'Lock in a call date together.');
});

test('cleanCueText strips an echoed "Cyrano Audio Whisper:" label with a leading quote', () => {
  assert.equal(
    cleanCueText('Cyrano Audio Whisper: "Mention off-season pricing and the Blue Lagoon.'),
    'Mention off-season pricing and the Blue Lagoon.'
  );
});

test('cleanCueText strips a bracketed "[Cyrano Audio Whisper]:" label', () => {
  assert.equal(cleanCueText('[Cyrano Audio Whisper]: Ask about their timeline.'), 'Ask about their timeline.');
});

test('cleanCueText leaves an already-clean cue untouched', () => {
  assert.equal(cleanCueText('Stop talking. Let them answer.'), 'Stop talking. Let them answer.');
});
