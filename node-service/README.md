# cyrano-stt-node

A full port of the working Node.js implementation (originally `node-server`
in the main Cyrano project) into this repo, kept completely separate from
the Go implementation (`cmd/`, `internal/`, `pkg/`) for side-by-side
comparison — no shared code or config between the two.

Unlike the Go service (which only receives an already-established Twilio
Media Stream and transcribes it), this is the full end-to-end stack: it
originates the call itself, bridges you + a counterparty into a Twilio
Conference, taps each leg's audio, runs local VAD to detect turn boundaries,
transcribes each leg via a pluggable STT provider, generates coaching cues
via an LLM, and whispers them privately into your ear via Twilio's
Conference Participant Announce API. The counterparty never hears it.

## What's built

- **Topology**: `dialIntoConference()` + `POST /calls/start` — dials you,
  waits for you to join, attaches a Media Stream to your leg, dials the
  counterparty, waits for them to answer, attaches their stream too.
- **Audio tap**: each leg's Media Stream connects to `/media-stream`
  (WebSocket); `vad/mulaw.js` decodes Twilio's 8-bit mu-law to 16-bit PCM.
- **VAD / turn-taking**: `vad/detector.js` — pause detection with hangover
  smoothing (`PAUSE_THRESHOLD_MS`).
- **STT**: `stt/index.js` — pluggable provider (`stub` for no-network
  testing, `openai` for OpenAI's Realtime API in transcription-only mode).
- **Cue generation**: `llm/cueGenerator.js` — turns the running transcript
  into a coaching cue (or silence) via an LLM.
- **Auto-whisper**: the moment the counterparty's track reports a real pause
  (and you're not talking), a whisper fires — gated by a minimum-speech
  requirement and a cooldown so it doesn't fire on every breath.
- **Whisper delivery**: `sendWhisper()` — Conference Participant Announce
  onto your own leg, `<Say>` via an Amazon Polly voice with SSML
  `<prosody volume="soft">`.
- **Web UI**: `public/index.html` — a form to enter both phone numbers and
  kick off `/calls/start`, plus a live transcript/cue feed over SSE
  (`GET /events`).
- **Logging**: every VAD event and whisper decision is appended to
  `logs/vad_{conferenceSid}.jsonl`.

## Setup

```bash
cd node-service
npm install
cp .env.example .env
```

Fill in `.env` (gitignored — never commit real values):

- `TWILIO_ACCOUNT_SID` / `TWILIO_AUTH_TOKEN` — Twilio Console > Account Info
- `TWILIO_NUMBER` — the Twilio number placing all outbound legs
- `PUBLIC_BASE_URL` — filled in once you start a tunnel (next section)
- `CONFERENCE_NAME` / `PORT` — defaults are fine to leave as-is
- `STT_PROVIDER` — `stub` (no account needed) or `openai` (needs
  `OPENAI_API_KEY`, `OPENAI_STT_MODEL`)
- `OPENAI_API_KEY` / `OPENAI_LLM_MODEL` / `OPENAI_TTS_MODEL` /
  `OPENAI_TTS_VOICE` — used by cue generation (and future TTS delivery)

## Running it

```bash
npm start
# separate terminal — tunnel it publicly (Twilio needs to reach this):
ngrok http 3000
# copy the https URL into .env as PUBLIC_BASE_URL, then restart `npm start`
```

Open `<PUBLIC_BASE_URL>/` in a browser — enter your phone number and the
counterparty's (both E.164), hit "Start call". Your phone rings first; once
you answer, the counterparty's phone rings. Once both are in, whispers fire
automatically whenever the counterparty pauses long enough while you're
quiet.

Prefer curl over the UI:
```bash
curl -X POST $PUBLIC_BASE_URL/calls/start \
  -H "Content-Type: application/json" \
  -d '{"you": "+91...", "counterparty": "+91..."}'
```

## Manually triggering a whisper (no VAD needed)

```bash
curl -X POST $PUBLIC_BASE_URL/whisper/send \
  -H "Content-Type: application/json" \
  -d '{"conferenceSid": "CFxxxx", "yourCallSid": "CAxxxx", "text": "Ask about their timeline"}'
```
(Get `conferenceSid`/`yourCallSid` from `/calls/start`'s response or
`GET /conferences/current`.)

## Tuning

- `vad/detector.js`: `PAUSE_THRESHOLD_MS`
- `server.js`: `WHISPER_COOLDOWN_MS`, `MIN_SPEECH_MS_BEFORE_TRIGGER`,
  `WHISPER_VOLUME`

## Tests

```bash
node --test
```
