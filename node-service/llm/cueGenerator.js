'use strict';
const fs = require('fs');
const path = require('path');
const OpenAI = require('openai');

const PROMPTS_DIR = path.join(__dirname, '..', '..', 'docs', 'prompts');
const DEFAULT_DOMAIN = 'sales_pitch';

const promptCache = {}; // domain -> file content

function loadSystemPrompt(domain = DEFAULT_DOMAIN) {
  if (promptCache[domain]) return promptCache[domain];
  const promptPath = path.join(PROMPTS_DIR, `${domain}.txt`);
  if (!fs.existsSync(promptPath)) {
    throw new Error(
      `Unknown domain "${domain}" — no prompt file at docs/prompts/${domain}.txt. ` +
      `Add one (see docs/prompts/sales_pitch.txt for the expected format) or fix the caller.`
    );
  }
  const content = fs.readFileSync(promptPath, 'utf8');
  promptCache[domain] = content;
  return content;
}

// Splits the rendered transcript (one "[speaker]: text" line per turn, per
// TranscriptBuffer.render()) so the LATEST turn can be called out
// separately from everything before it. Live calls showed the model
// sometimes reacts to an older topic (e.g. pricing, still sitting in a
// growing multi-turn buffer) instead of what was just said, because the
// few-shot examples in the domain prompts only ever show a single short
// exchange — nothing told it to weight recency once the real transcript
// grew past that. Splitting the turns and explicitly labeling which one is
// "latest" (rather than relying on it just being at the bottom of one
// undifferentiated blob) is what actually fixes that.
// lastCue: the previous cue actually delivered this conference (or null).
// A live call showed the model converging on the same generic phrasing
// ("Ask about their priorities" / "growth expectations" / "growth goals")
// across genuinely different moments in one conversation — telling it what
// it already said, with an explicit "don't reuse this unless it's still the
// single most relevant point" instruction, is what actually breaks that
// pattern, the same way an EARLIER CONTEXT block alone wasn't enough to
// stop it reacting to a stale topic.
function buildUserMessage(transcriptText, { lastCue = null } = {}) {
  const lines = transcriptText.split('\n').filter(Boolean);
  if (lines.length === 0) {
    return 'Input Stream Context:\n(no transcript yet)\n\n[System Action]: Evaluate for a coaching cue per the rules above.';
  }
  const latest = lines[lines.length - 1];
  const earlier = lines.slice(0, -1).join('\n');
  const earlierBlock = earlier
    ? `EARLIER CONTEXT (background only — do not react to this again unless it is still unresolved):\n${earlier}\n\n`
    : '';
  const lastCueBlock = lastCue
    ? `YOUR LAST CUE was: "${lastCue}" — only give this same idea/phrasing again if it is still clearly the single most relevant point for the latest turn; otherwise give fresh, different guidance.\n\n`
    : '';
  return (
    `${earlierBlock}${lastCueBlock}LATEST TURN (react to this one — this is what just happened):\n${latest}\n\n` +
    `[System Action]: Evaluate for a coaching cue per the rules above, based on the latest turn.`
  );
}

let client = null;
function getClient() {
  if (!client) client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  return client;
}

// The model occasionally echoes literal formatting from the prompt's own
// worked examples (e.g. "Cyrano Audio Whisper: ...") or wraps its output in
// quote marks, despite the "no filler" instruction — strip both rather than
// speaking stray labels/punctuation.
function cleanCueText(rawText) {
  let text = rawText.trim();
  text = text.replace(/^\[?cyrano audio whisper\]?:\s*/i, '');
  text = text.replace(/^"+|"+$/g, '').trim();
  return text;
}

const CUE_MAX_WORDS = 5;

// Returns a string cue, or null if the model decided to stay silent. The
// domain's system prompt already instructs "emit NO audio output" when
// nothing qualifies — we ask it to emit the literal token NONE in that
// case, since a text completion always returns *something*, unlike a true
// audio silence token.
//
// max_tokens is capped tight (12, not just "a generous limit") specifically
// to backstop the domain prompt's 5-word rule at the API level — a live
// call showed 7-9 word cues take long enough to speak that they overlap the
// user's own resumed speech and become unintelligible. This is a hard cap,
// not a target; the prompt's instruction is what aims for 2-4 words.
async function generateCue(transcriptText, { domain = DEFAULT_DOMAIN, model = process.env.OPENAI_LLM_MODEL || 'gpt-4o-mini', lastCue = null } = {}) {
  const systemPrompt = loadSystemPrompt(domain);
  const response = await getClient().chat.completions.create({
    model,
    messages: [
      { role: 'system', content: systemPrompt + '\n\nIf no trigger condition is met, reply with exactly: NONE' },
      { role: 'user', content: buildUserMessage(transcriptText, { lastCue }) },
    ],
    max_tokens: 12,
    temperature: 0.3,
  });
  const text = cleanCueText(response.choices[0].message.content);
  if (text !== 'NONE' && text !== '' && text.split(/\s+/).length > CUE_MAX_WORDS) {
    // Not truncating — a chopped-off cue can read as broken/nonsensical,
    // worse than an overlong one. Logging this is how we'd notice the
    // prompt-level constraint needs reinforcing again.
    console.warn(`[llm] cue exceeded ${CUE_MAX_WORDS} words: "${text}"`);
  }
  return text === 'NONE' || text === '' ? null : text;
}

function listDomains() {
  return fs
    .readdirSync(PROMPTS_DIR)
    .filter((f) => f.endsWith('.txt'))
    .map((f) => f.replace(/\.txt$/, ''));
}

module.exports = { generateCue, buildUserMessage, loadSystemPrompt, listDomains, cleanCueText, DEFAULT_DOMAIN };
