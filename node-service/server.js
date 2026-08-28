require('dotenv').config();
const fs = require('fs');
const path = require('path');
const express = require('express');
const twilio = require('twilio');
const { WebSocketServer } = require('ws');

const { mulawDecode } = require('./vad/mulaw');
const { StreamingPauseDetector, FRAME_BYTES } = require('./vad/detector');
const { createSttProvider } = require('./stt');
const { TranscriptBuffer } = require('./transcriptBuffer');
const { generateCue, listDomains, DEFAULT_DOMAIN } = require('./llm/cueGenerator');
const { addClient, broadcast, formatElapsed } = require('./liveFeed');

const {
  TWILIO_ACCOUNT_SID,
  TWILIO_AUTH_TOKEN,
  TWILIO_NUMBER,
  PUBLIC_BASE_URL,
  CONFERENCE_NAME = 'cyrano-test',
  PORT = 3000,
} = process.env;

const client = twilio(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN);
const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// SSML <prosody volume="..."> only takes effect with an SSML-capable voice
// (Amazon Polly here) — Twilio's default basic voices ignore it silently.
const WHISPER_VOICE = 'Polly.Joanna';
// Bumped from 'x-soft' — live calls showed multiple "I am not getting any
// cues" reports from the person the whisper was meant for, suggesting it
// was too quiet to reliably notice over a real conversation, not just quiet
// enough to stay private from the counterparty.
const WHISPER_VOLUME = 'soft'; // default | silent | x-soft | soft | medium | loud | x-loud | +/-ndB

const POLL_INTERVAL_MS = 2000;
const CONFERENCE_READY_TIMEOUT_MS = 90000;
const PARTICIPANT_CONNECTED_TIMEOUT_MS = 90000;

// Tuned from the Python stack's real-call log analysis — see vad/detector.js
// for PAUSE_THRESHOLD_MS's own history. These two gates sit on top of it:
const WHISPER_COOLDOWN_MS = 7000; // don't re-trigger within N ms of the last whisper
const MIN_SPEECH_MS_BEFORE_TRIGGER = 1500; // counterparty must say something substantive first

// Grace window on the "you're talking" gate below — see maybeTriggerWhisper.
// A live test call showed you routinely start responding well under 900ms
// after the counterparty stops, so by the time the safe window opens you're
// already mid-response and the strict version of this gate suppressed
// almost every real trigger opportunity. If you started talking within the
// last WHISPER_YOU_TALKING_GRACE_MS, treat it as still-effectively-silent
// rather than skipping outright — you're a few words into a sentence, not
// deep into one, so a quiet whisper landing shortly after is a reasonable
// trade against never firing at all in fast back-and-forth conversation.
// Lowered from 400ms after a live call showed one of two grace-allowed
// triggers landed audibly over your own speech ("you were speaking in
// between, so I was not able to understand that") — 200ms narrows the
// window to catch only a near-instant restart, trading fewer rescued
// opportunities for less overlap risk.
const WHISPER_YOU_TALKING_GRACE_MS = 200;


const LOG_DIR = path.join(__dirname, 'logs');
fs.mkdirSync(LOG_DIR, { recursive: true });

function logEvent(conferenceSid, record) {
  const line = JSON.stringify({ wallTime: new Date().toISOString(), ...record });
  const filePath = path.join(LOG_DIR, `vad_${conferenceSid || 'unknown'}.jsonl`);
  fs.appendFileSync(filePath, line + '\n');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---- Adds a participant to CONFERENCE_NAME, creating it on first join.
// Uses the Conference Participants API directly (not a plain
// client.calls.create() + <Dial><Conference> TwiML) — that's the only way
// to get a `label` set on the participant at all, which waitForParticipant-
// CallSid below depends on to find "you" vs "counterparty". A call that
// joins a conference via TwiML instead has no label, ever. ----
function dialIntoConference(to, label, extraParams = {}) {
  return client.conferences(CONFERENCE_NAME).participants.create({
    from: TWILIO_NUMBER,
    to,
    label,
    ...extraParams,
  });
}

// ---- TwiML: fetched when we Announce onto your leg (see sendWhisper) ----
// `text` always travels as a query param (see sendWhisper's announceUrl),
// regardless of HTTP method — unlike Flask's request.values, Express
// doesn't merge query + body, so checking req.body here for POST silently
// found nothing and returned an empty (but valid) <Response/> every time.
//
// `sentAtMs` + `conferenceSid` are instrumentation only: they let us
// measure how long it took Twilio to actually fetch this webhook after we
// issued the Announce API call — the part of the whisper's total latency
// our JSONL log couldn't see before (VAD decision -> API call was already
// confirmed instant; this covers the next hop: API call -> webhook fetch).
app.all('/twiml/whisper', (req, res) => {
  const params = { ...req.query, ...req.body };
  const text = params.text;
  const sentAtMs = params.sentAtMs ? Number(params.sentAtMs) : null;
  const conferenceSid = params.conferenceSid || null;
  if (sentAtMs !== null) {
    const webhookFetchLagMs = Date.now() - sentAtMs;
    console.log(`[whisper] webhook fetch lag: ${webhookFetchLagMs}ms`);
    logEvent(conferenceSid, { kind: 'webhook_fetch_received', sentAtMs, receivedAtMs: Date.now(), webhookFetchLagMs });
  }

  const twiml = new twilio.twiml.VoiceResponse();
  if (text) {
    const say = twiml.say({ voice: WHISPER_VOICE });
    say.prosody({ volume: WHISPER_VOLUME }, text);
  }
  res.type('text/xml').send(twiml.toString());
});

// ---- Privately whisper `text` onto your leg via Conference Participant
// Announce — no third leg, no Coaching flag, no browser client. ----
async function sendWhisper(conferenceSid, yourCallSid, text) {
  const announceUrl =
    `${PUBLIC_BASE_URL}/twiml/whisper?text=${encodeURIComponent(text)}` +
    `&sentAtMs=${Date.now()}&conferenceSid=${encodeURIComponent(conferenceSid)}`;
  await client.conferences(conferenceSid).participants(yourCallSid).update({
    announceUrl,
    announceMethod: 'POST',
  });
}

app.post('/whisper/send', async (req, res) => {
  const { conferenceSid, yourCallSid, text } = req.body;
  if (!conferenceSid || !yourCallSid || !text) {
    return res.status(400).json({ error: 'conferenceSid, yourCallSid, and text are required' });
  }
  try {
    await sendWhisper(conferenceSid, yourCallSid, text);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---- Attach an inbound-only Media Stream to a single in-progress Call leg
// (T1.1) — tagged with speaker/conferenceSid/yourCallSid custom parameters
// so the WebSocket handler knows who it's hearing and where to Announce a
// whisper without a second lookup. Twilio's Streams resource is a
// subresource of Calls, not Conferences — there is no
// /Conferences/{sid}/Streams.json endpoint (confirmed against Twilio's own
// docs; matches the Python stack's fix after it originally 404'd there). ----
async function attachCallStream(callSid, streamUrl, speakerLabel, conferenceSid, yourCallSid) {
  const body = new URLSearchParams({
    Url: streamUrl,
    Track: 'inbound_track',
    'Parameter1.Name': 'speaker',
    'Parameter1.Value': speakerLabel,
    'Parameter2.Name': 'conference_sid',
    'Parameter2.Value': conferenceSid,
    'Parameter3.Name': 'your_call_sid',
    'Parameter3.Value': yourCallSid,
  });
  const auth = Buffer.from(`${TWILIO_ACCOUNT_SID}:${TWILIO_AUTH_TOKEN}`).toString('base64');
  const res = await fetch(
    `https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/Calls/${callSid}/Streams.json`,
    {
      method: 'POST',
      headers: {
        Authorization: `Basic ${auth}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body,
    }
  );
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Twilio rejected the Streams request for ${speakerLabel} (${res.status}): ${text}`);
  }
  return res.json();
}

// ---- Orchestration helpers (poll-based, mirrors conference_session.py) ----

async function waitForConferenceSid(timeoutMs = CONFERENCE_READY_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const conferences = await client.conferences.list({
      friendlyName: CONFERENCE_NAME,
      status: 'in-progress',
      limit: 1,
    });
    if (conferences.length) return conferences[0].sid;
    await sleep(POLL_INTERVAL_MS);
  }
  throw new Error(`Conference '${CONFERENCE_NAME}' never reached in-progress — did 'you' answer?`);
}

async function waitForParticipantCallSid(conferenceSid, label, timeoutMs = PARTICIPANT_CONNECTED_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const participants = await client.conferences(conferenceSid).participants.list();
    const match = participants.find((p) => p.label === label);
    if (match) return match.callSid;
    await sleep(POLL_INTERVAL_MS);
  }
  throw new Error(`No participant labeled '${label}' joined in time.`);
}

async function waitForCallInProgress(callSid, timeoutMs = PARTICIPANT_CONNECTED_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const call = await client.calls(callSid).fetch();
    if (call.status === 'in-progress') return;
    await sleep(POLL_INTERVAL_MS);
  }
  throw new Error(`Call ${callSid} never reached in-progress.`);
}

// ---- Kick off the whole session: dial you, attach your stream, dial the
// counterparty, attach their stream. Mirrors conference_session.py's
// start_session() — a single call does the entire topology instead of the
// old multi-curl dance. Can take up to ~90s if either leg is slow to
// answer; if you're behind a proxy with a shorter request timeout (some
// ngrok/tunnel configs), raise it or poll /conferences/current separately. ----
app.get('/domains', (req, res) => {
  res.json({ domains: listDomains(), default: DEFAULT_DOMAIN });
});

// ---- Live transcript feed (Server-Sent Events) for the web UI ----
app.get('/events', (req, res) => addClient(res));

const callStartWallMsByConference = {}; // conferenceSid -> Date.now() at /calls/start
function elapsedLabel(conferenceSid) {
  const startedAt = callStartWallMsByConference[conferenceSid];
  return formatElapsed(startedAt ? Date.now() - startedAt : 0);
}

app.post('/calls/start', async (req, res) => {
  const { you, counterparty, domain = DEFAULT_DOMAIN } = req.body;
  if (!you || !counterparty) {
    return res.status(400).json({ error: 'you and counterparty (E.164) are required' });
  }
  if (!listDomains().includes(domain)) {
    return res.status(400).json({ error: `Unknown domain "${domain}" — must be one of: ${listDomains().join(', ')}` });
  }
  try {
    await dialIntoConference(you, 'you', { endConferenceOnExit: true });

    const conferenceSid = await waitForConferenceSid();
    const yourCallSid = await waitForParticipantCallSid(conferenceSid, 'you');
    domainByConference[conferenceSid] = domain;
    callStartWallMsByConference[conferenceSid] = Date.now();
    broadcast({ type: 'call_started', conferenceSid, domain });

    const streamUrl = `${PUBLIC_BASE_URL.replace('https://', 'wss://').replace('http://', 'ws://')}/media-stream`;
    await attachCallStream(yourCallSid, streamUrl, 'you', conferenceSid, yourCallSid);

    const counterpartyParticipant = await dialIntoConference(counterparty, 'counterparty');
    const counterpartyCallSid = counterpartyParticipant.callSid;
    await waitForCallInProgress(counterpartyCallSid);
    await attachCallStream(counterpartyCallSid, streamUrl, 'counterparty', conferenceSid, yourCallSid);

    res.json({
      conferenceSid,
      yourCallSid,
      counterpartyCallSid,
      domain,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---- Helper: look up the in-progress conference + its participants ----
app.get('/conferences/current', async (req, res) => {
  try {
    const conferences = await client.conferences.list({
      friendlyName: CONFERENCE_NAME,
      status: 'in-progress',
      limit: 1,
    });
    if (!conferences.length) return res.json({ conference: null, participants: [] });
    const conference = conferences[0];
    const participants = await client.conferences(conference.sid).participants.list();
    res.json({ conference, participants });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---- T1.1-T1.2 + T3.1-T3.3 — Media Stream WebSocket handler ----
// Shared, per-conference state so the counterparty's connection can check
// whether "you" are currently speaking before triggering a whisper. Node is
// single-threaded (no real concurrency the way Python's threads have), so
// no lock is needed — but message handlers ARE async, and `ws` fires
// 'message' events without waiting for a previous async handler to finish,
// so frame processing per connection is still explicitly serialized below
// (a promise chain) to avoid interleaving calls into the same VAD instance.
const callState = {};
// speaker -> { isSpeaking, speakingStartedAtWallMs, conferenceSid, yourCallSid, speechMsSinceLastTrigger, lastTriggerAtMs }

const transcriptBuffers = {}; // conferenceSid -> TranscriptBuffer
const domainByConference = {}; // conferenceSid -> domain (set in /calls/start)
const lastCueByConference = {}; // conferenceSid -> last cue text actually triggered

async function maybeTriggerWhisper(speaker, atMs) {
  if (speaker !== 'counterparty') return;
  const youState = callState.you;
  const counterpartyState = callState.counterparty;
  if (!youState || !counterpartyState) return;

  const conferenceSid = counterpartyState.conferenceSid;

  if (youState.isSpeaking) {
    const speakingForMs = youState.speakingStartedAtWallMs !== null
      ? Date.now() - youState.speakingStartedAtWallMs
      : Infinity;
    if (speakingForMs > WHISPER_YOU_TALKING_GRACE_MS) {
      console.log("[whisper] safe window seen, but you're talking — skipped");
      logEvent(conferenceSid, { kind: 'whisper_skipped_you_talking', speaker, atMs, speakingForMs });
      return;
    }
    console.log(`[whisper] you started talking ${speakingForMs}ms ago (within ${WHISPER_YOU_TALKING_GRACE_MS}ms grace) — proceeding anyway`);
    logEvent(conferenceSid, { kind: 'whisper_you_talking_grace_allowed', speaker, atMs, speakingForMs });
  }

  const speechMs = counterpartyState.speechMsSinceLastTrigger;
  if (speechMs < MIN_SPEECH_MS_BEFORE_TRIGGER) {
    console.log(`[whisper] safe window seen, but only ${speechMs}ms of speech since last cue — skipped`);
    logEvent(conferenceSid, {
      kind: 'whisper_skipped_insufficient_speech',
      speaker,
      atMs,
      speechMsSinceLastTrigger: speechMs,
    });
    return;
  }

  // Cooldown gates DELIVERY, not evaluation (checked again below, after the
  // LLM call) — a live call showed three consecutive, increasingly explicit
  // buying signals arrive within one cooldown window ("should be fine" →
  // "two CR is fine" → "I am good with the range"), and gating the LLM call
  // itself on cooldown meant the system never even looked at the strongest
  // of the three. Always asking means we at least know what it would have
  // said, and the moment cooldown lifts, whatever the actual latest turn is
  // gets a fresh, current evaluation instead of the system having sat idle.

  const transcriptText = transcriptBuffers[conferenceSid] ? transcriptBuffers[conferenceSid].render() : '';
  const domain = domainByConference[conferenceSid] || DEFAULT_DOMAIN;
  const lastCue = lastCueByConference[conferenceSid] || null;
  let text;
  try {
    text = await generateCue(transcriptText, { domain, lastCue });
  } catch (err) {
    console.error('[llm] generateCue failed:', err.message);
    logEvent(conferenceSid, { kind: 'llm_call_failed', speaker, atMs, error: err.message });
    return;
  }
  if (!text) {
    console.log('[whisper] LLM decided to stay silent for this window');
    logEvent(conferenceSid, { kind: 'llm_silent', speaker, atMs, transcriptChars: transcriptText.length });
    broadcast({ type: 'hold', atLabel: elapsedLabel(conferenceSid) });
    return;
  }

  lastCueByConference[conferenceSid] = text; // remember even if suppressed below — it's still real reasoning about the current moment

  const lastTriggerAtMs = counterpartyState.lastTriggerAtMs;
  if (lastTriggerAtMs !== null && atMs - lastTriggerAtMs < WHISPER_COOLDOWN_MS) {
    console.log(`[whisper] LLM had a cue ("${text}") but still in cooldown (${atMs - lastTriggerAtMs}ms since last) — not delivered`);
    logEvent(conferenceSid, {
      kind: 'whisper_evaluated_but_cooldown_suppressed',
      speaker,
      atMs,
      text,
      msSinceLastTrigger: atMs - lastTriggerAtMs,
    });
    // Same visible outcome as an LLM-silent window (nothing spoken) —
    // shown the same way in the live feed; the distinction (evaluated vs.
    // truly silent) only matters for server-side debugging via the log.
    broadcast({ type: 'hold', atLabel: elapsedLabel(conferenceSid) });
    return;
  }

  console.log(`[whisper] TRIGGERED (VAD-detected pause): ${JSON.stringify(text)}`);
  logEvent(conferenceSid, { kind: 'whisper_triggered', speaker, atMs, text });
  broadcast({ type: 'cue', text, atLabel: elapsedLabel(conferenceSid) });
  counterpartyState.speechMsSinceLastTrigger = 0;
  counterpartyState.lastTriggerAtMs = atMs;
  try {
    await sendWhisper(conferenceSid, counterpartyState.yourCallSid, text);
  } catch (err) {
    // A failed Announce (bad SID, Twilio API hiccup, etc.) must not break
    // the caller's frame-processing chain — log it and keep listening.
    console.error('[whisper] sendWhisper failed:', err.message);
    logEvent(conferenceSid, { kind: 'whisper_send_failed', speaker, atMs, error: err.message });
  }
}

const wss = new WebSocketServer({ noServer: true });

wss.on('connection', (ws) => {
  let speaker = 'unknown';
  let conferenceSid = null;
  let frameCount = 0;
  const detector = new StreamingPauseDetector();
  let pcmBuffer = Buffer.alloc(0);
  let speechStartedAtMs = null;
  let sttSession = null;

  // Serializes frame handling per connection — see the comment above
  // `callState` for why this is necessary in Node.
  let processingChain = Promise.resolve();

  async function handleFrame(frameBytes) {
    const events = await detector.processFrame(frameBytes);
    for (const vadEvent of events) {
      console.log(`[vad] speaker=${speaker}`, vadEvent);
      logEvent(conferenceSid, { kind: 'vad_event', speaker, ...vadEvent });

      if (vadEvent.type === 'speech_started') {
        speechStartedAtMs = vadEvent.atMs;
      } else if (vadEvent.type === 'went_silent' && speechStartedAtMs !== null) {
        const chunkMs = vadEvent.atMs - speechStartedAtMs;
        speechStartedAtMs = null;
        if (callState[speaker]) {
          callState[speaker].speechMsSinceLastTrigger += chunkMs;
        }
      }

      if (callState[speaker]) {
        callState[speaker].isSpeaking = vadEvent.type === 'speech_started';
        if (vadEvent.type === 'speech_started') {
          // Wall-clock, not vadEvent.atMs — atMs is relative to this
          // connection's own detector (starts at 0 per WebSocket), so it's
          // not comparable across the you/counterparty legs, which connect
          // at different real times. Date.now() is, which is what the
          // cross-leg grace-window check in maybeTriggerWhisper needs.
          callState[speaker].speakingStartedAtWallMs = Date.now();
        }
      }
      if (vadEvent.type === 'safe_window_open') {
        await maybeTriggerWhisper(speaker, vadEvent.atMs);
      }
    }
  }

  ws.on('message', (raw) => {
    // .catch() here (not just inside) — a rejection must not permanently
    // wedge `processingChain`, or every later frame on this connection
    // would silently no-op forever once anything throws.
    processingChain = processingChain
      .then(() => processMessage(raw))
      .catch((err) => console.error('[media-stream] frame processing error:', err));
  });

  async function processMessage(raw) {
      let event;
      try {
        event = JSON.parse(raw.toString());
      } catch {
        return;
      }

      if (event.event === 'start') {
        const customParams = event.start.customParameters || {};
        speaker = customParams.speaker || 'unknown';
        conferenceSid = customParams.conference_sid || null;
        console.log(`[media-stream] started, speaker=${speaker}, tracks=${JSON.stringify(event.start.tracks)}`);
        callState[speaker] = {
          isSpeaking: false,
          speakingStartedAtWallMs: null,
          conferenceSid,
          yourCallSid: customParams.your_call_sid || null,
          speechMsSinceLastTrigger: 0,
          lastTriggerAtMs: null,
        };
        if (!transcriptBuffers[conferenceSid]) {
          transcriptBuffers[conferenceSid] = new TranscriptBuffer();
        }
        const createSession = createSttProvider();
        sttSession = createSession({
          onTranscript: ({ text, isFinal, atMs: transcriptAtMs }) => {
            if (!isFinal) return; // only accumulate final results into the buffer
            transcriptBuffers[conferenceSid].addFinal(speaker, text, transcriptAtMs);
            console.log(`[stt] speaker=${speaker} final="${text}"`);
            if (text) {
              broadcast({ type: 'transcript', speaker, text, atLabel: elapsedLabel(conferenceSid) });
            }
          },
        });
      } else if (event.event === 'media') {
        frameCount += 1;
        const mulawBytes = Buffer.from(event.media.payload, 'base64');
        const decoded = mulawDecode(mulawBytes);
        pcmBuffer = Buffer.concat([pcmBuffer, decoded]);
        while (pcmBuffer.length >= FRAME_BYTES) {
          const frameBytes = pcmBuffer.subarray(0, FRAME_BYTES);
          pcmBuffer = pcmBuffer.subarray(FRAME_BYTES);
          await handleFrame(frameBytes);
        }
        // STT gets the raw mu-law bytes (not `decoded`) — see stt/index.js's
        // interface comment for why. Only forwarded while local VAD
        // considers this leg actively speaking (checked AFTER the frame
        // loop above so it reflects this chunk's own processing) —
        // continuously streaming near-silence to a Whisper-family
        // transcription model is exactly when it hallucinates random text,
        // confirmed repeatedly across live calls (garbled non-English
        // fragments during quiet stretches).
        if (sttSession && detector.isSpeaking) sttSession.sendAudio(mulawBytes);
        if (frameCount % 50 === 0) {
          console.log(`[media-stream] speaker=${speaker} frames=${frameCount}`);
        }
      } else if (event.event === 'stop') {
        console.log(`[media-stream] stopped, speaker=${speaker}, frame_count=${frameCount}`);
        if (sttSession) sttSession.close();
        delete callState[speaker];
        // Coaching is meaningless once either leg is gone (maybeTriggerWhisper
        // already bails out if either callState entry is missing) — tell the
        // UI the call is over as soon as the FIRST leg disconnects, not only
        // once both have. Otherwise a call that ends because "you" hung up
        // (which also ends the conference for the counterparty, per
        // endConferenceOnExit) can leave the live feed looking "in call"
        // forever, since nothing else ever tells it the call ended.
        broadcast({ type: 'call_ended', atLabel: elapsedLabel(conferenceSid) });
      }
  }
});

const server = app.listen(PORT, () => console.log(`Cyrano Line server listening on :${PORT}`));
server.on('upgrade', (request, socket, head) => {
  if (request.url === '/media-stream') {
    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, request);
    });
  } else {
    socket.destroy();
  }
});
