# Cyrano STT Service

Streaming Speech-to-Text service for the Cyrano AI coaching project. This service receives real-time audio from Twilio Media Streams, transcribes it using Deepgram, and fans out transcript events to multiple subscribers.

## Overview

This implements **Initiative 2 (Streaming Speech-to-Text)** from the Cyrano proposal. It sits between Twilio's telephony layer and the LLM coaching engine.

```
Twilio Media Streams ──► STT Service ──► Transcript Events
     (audio)              (this repo)      ├── VAD subscriber
                                           ├── LLM subscriber
                                           └── Dashboard subscriber
```

## Features

- **Dual-track transcription**: Separate Deepgram streams for inbound (counterparty) and outbound (user) audio
- **Real-time streaming**: Processes 20ms audio chunks as they arrive
- **Speaker labeling**: Transcripts tagged with speaker identity
- **Partial & final events**: Interim results for VAD, finals for LLM
- **Keyword boosting**: Configurable vocabulary boost for domain terms
- **Configurable endpointing**: Adjustable silence detection threshold
- **Finalize on close**: Flushes remaining audio buffer on stream end
- **End-to-end timing**: Logs first-audio-to-first-transcript latency

## Requirements

- Go 1.21+
- Deepgram API key
- Twilio account (for production use)

## Installation

```bash
git clone <repo-url>
cd cyrano-stt
go mod download
go build ./cmd/stt-service
go build -o bin/simulator ./cmd/simulator
```

## Usage

### Running the service

```bash
export DEEPGRAM_API_KEY=your-api-key
go run ./cmd/stt-service
```

The service starts on port 8080 by default.

### Endpoints

| Endpoint | Description |
|----------|-------------|
| `ws://localhost:8080/stream` | Twilio Media Streams WebSocket |
| `GET /health` | Health check |

### Testing with the simulator

The simulator sends mock Twilio Media Stream messages for testing without a real phone call.

```bash
# Generate test audio (macOS)
say -o test.aiff "Hello, this is a test of the speech to text system."
ffmpeg -i test.aiff -ar 8000 -ac 1 -f mulaw test.raw

# Run simulator
./bin/simulator -audio test.raw -track inbound
```

Simulator flags:
- `-url`: WebSocket URL (default: `ws://localhost:8080/stream`)
- `-audio`: Path to raw mulaw audio file
- `-track`: Track to send on: `inbound`, `outbound`, or `both`
- `-duration`: Duration for silence generation (default: 10s)

## Configuration

Default configuration in `config/config.go`:

| Setting | Default | Description |
|---------|---------|-------------|
| `Server.Port` | 8080 | HTTP server port |
| `STT.Provider` | deepgram | STT provider |
| `STT.Model` | nova-2 | Deepgram model |
| `STT.Language` | en-US | Recognition language |
| `STT.EnableInterims` | true | Send partial results |
| `STT.EndpointingMs` | 500 | Silence before finalizing (ms) |
| `STT.Keywords` | cyrano, twilio, VAD... | Boosted vocabulary |

Environment variables:
- `DEEPGRAM_API_KEY` (required): Your Deepgram API key
- `PORT`: Override server port

## Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│                        STT Service                              │
├─────────────────────────────────────────────────────────────────┤
│                                                                 │
│   Twilio WebSocket ──► Track Demuxer ──┬──► Deepgram (inbound)  │
│                                        │                        │
│                                        └──► Deepgram (outbound) │
│                                                    │            │
│                                                    ▼            │
│                                              Result Merger      │
│                                                    │            │
│                                                    ▼            │
│                                             Event Stream        │
│                                              (pub/sub)          │
│                                           ┌────┼────┐           │
│                                           ▼    ▼    ▼           │
│                                         VAD  LLM  Dashboard     │
└─────────────────────────────────────────────────────────────────┘
```

### Components

| Package | Description |
|---------|-------------|
| `cmd/stt-service` | Main entry point, wires components |
| `cmd/simulator` | Test tool for simulating Twilio streams |
| `internal/twilio` | Media Streams WebSocket handler and message parsing |
| `internal/stt` | STT provider interface and Deepgram implementation |
| `internal/transcript` | Event stream merging and subscriber fanout |
| `pkg/api` | Public `TranscriptEvent` type |
| `config` | Service configuration |

### Transcript Event

```go
type TranscriptEvent struct {
    SessionID  string    // Twilio stream SID
    Speaker    Speaker   // "inbound" or "outbound"
    Text       string    // Transcribed text
    IsFinal    bool      // false = partial, true = final
    Confidence float64   // Recognition confidence
    Timestamp  time.Time // When speech occurred
    ReceivedAt time.Time // When transcript received
    LatencyMs  int64     // Processing latency
}
```

## Latency

Target latency budget: **300-400ms** (leaving room for LLM + TTS in the 1.5s total budget)

Typical observed latency:
- First transcript: ~800-1200ms (includes Deepgram connection setup)
- Subsequent transcripts: ~200-400ms

## Limitations

- **8kHz mulaw audio**: Telephone-quality audio limits transcription accuracy
- **Domain vocabulary**: Technical terms may be misrecognized despite keyword boosting
- **No reconnection**: Deepgram disconnections require session restart (TODO)

## Development

```bash
# Run tests
go test ./... -v

# Format code
go fmt ./...

# Build all
go build ./...
```

## Related

This service is part of the Cyrano AI coaching system:

1. **Telephony & Call Setup** - Twilio call bridging and Media Streams
2. **Streaming STT** - This repo
3. **VAD/Turn-Taking** - Detect safe injection points
4. **LLM Coaching Engine** - Generate coaching cues
5. **TTS & Audio Delivery** - Whisper cues to user's ear
6. **Orchestration** - Wire components together
7. **Dashboard** - Real-time monitoring UI

## License

MIT
