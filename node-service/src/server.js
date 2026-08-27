'use strict';

require('dotenv').config();

const http = require('http');
const express = require('express');
const { WebSocketServer } = require('ws');
const { createSttProvider } = require('./providers');

const PORT = process.env.PORT || 8081;

const app = express();
app.get('/healthz', (_req, res) => res.json({ status: 'ok' }));

const server = http.createServer(app);

// Two separate WS servers instead of the Go service's single fan-out
// endpoint: /media takes Twilio-shaped audio in, /transcripts is where
// subscribers connect to receive transcript events. Kept apart deliberately
// so each side of the pipeline can be swapped/tested independently.
const mediaWss = new WebSocketServer({ noServer: true });
const transcriptsWss = new WebSocketServer({ noServer: true });

const subscribers = new Set();

function broadcastTranscript(event) {
  const payload = JSON.stringify(event);
  for (const ws of subscribers) {
    if (ws.readyState === ws.OPEN) ws.send(payload);
  }
}

transcriptsWss.on('connection', (ws) => {
  subscribers.add(ws);
  ws.on('close', () => subscribers.delete(ws));
});

mediaWss.on('connection', (ws) => {
  const createSession = createSttProvider();
  const session = createSession({
    onTranscript: (event) => broadcastTranscript(event),
  });

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (msg.event === 'media' && msg.media?.payload) {
      session.sendAudio(Buffer.from(msg.media.payload, 'base64'));
    } else if (msg.event === 'stop') {
      session.close();
    }
  });

  ws.on('close', () => session.close());
});

server.on('upgrade', (req, socket, head) => {
  if (req.url === '/media') {
    mediaWss.handleUpgrade(req, socket, head, (ws) => mediaWss.emit('connection', ws, req));
  } else if (req.url === '/transcripts') {
    transcriptsWss.handleUpgrade(req, socket, head, (ws) => transcriptsWss.emit('connection', ws, req));
  } else {
    socket.destroy();
  }
});

server.listen(PORT, () => {
  console.log(`cyrano-stt-node listening on :${PORT}`);
  console.log(`  ws://localhost:${PORT}/media       (Twilio-shaped audio in)`);
  console.log(`  ws://localhost:${PORT}/transcripts (subscribe to transcript events)`);
});
