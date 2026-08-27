# cyrano-stt-node

Alternate Node.js implementation of the Cyrano STT service, kept intentionally
separate from the Go implementation (`cmd/`, `internal/`, `pkg/`) for
side-by-side comparison. It shares no code or config with the Go service and
is not meant as a drop-in replacement — the interface is deliberately
different.

## Interface

Unlike the Go service's single `/stream` endpoint, this implementation splits
inbound audio and outbound transcripts into two WebSocket endpoints:

| Endpoint | Description |
|----------|--------------|
| `ws://localhost:8081/media` | Twilio Media Streams-shaped audio in |
| `ws://localhost:8081/transcripts` | Subscribe to receive `{ text, isFinal, atMs }` transcript events |
| `GET /healthz` | Health check |

## Running

```bash
cd node-service
npm install
cp .env.example .env
npm start
```

Defaults to a deterministic `stub` STT provider (no external API key needed)
so the service runs out of the box. Set `STT_PROVIDER=openai` in `.env` (plus
`OPENAI_API_KEY`) to stream audio to OpenAI's Realtime API instead — see
`src/providers/index.js` for the plugin contract.
