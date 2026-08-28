'use strict';

// Server-Sent Events broadcast to the web UI's live transcript view — one
// global channel, since this app only ever drives one active call at a
// time (started from the same page that then displays it). Every connected
// browser tab gets every event; there's no per-conference filtering because
// there's only ever one conference to show.
const clients = new Set();

const HEARTBEAT_MS = 15000; // keeps the connection alive through the ngrok tunnel's idle timeout

function addClient(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  res.write('\n');
  clients.add(res);

  const heartbeat = setInterval(() => {
    res.write(': heartbeat\n\n'); // SSE comment line — ignored by EventSource, just keeps the socket active
  }, HEARTBEAT_MS);

  res.on('close', () => {
    clearInterval(heartbeat);
    clients.delete(res);
  });
}

function broadcast(event) {
  const payload = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of clients) {
    res.write(payload);
  }
}

// mm:ss.d, matching the reference UI's timestamp style (e.g. "01:19.1").
function formatElapsed(elapsedMs) {
  const totalTenths = Math.max(0, Math.round(elapsedMs / 100));
  const minutes = Math.floor(totalTenths / 600);
  const seconds = Math.floor((totalTenths % 600) / 10);
  const tenths = totalTenths % 10;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${tenths}`;
}

module.exports = { addClient, broadcast, formatElapsed };
