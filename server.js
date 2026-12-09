// Camera + voice relay server (no npm packages needed, Node 18+)
//
//   VIDEO (unchanged)
//   Robot  --POST /upload (JPEG, header x-key)-->  this server  --GET /stream (MJPEG)-->  app / Unity / browser
//
//   [ADDED] VOICE, robot -> phone (the robot's microphone)
//   Robot  --POST /audio (PCM, header x-key)-->  this server  --GET /listen.pcm or /listen (WAV)-->  app / browser
//
//   [ADDED] VOICE, phone -> robot (talk through the robot's speaker, or play a recorded clip)
//   App  --POST /talk?key=VIEW_KEY (PCM)-->         this server  <--GET /inbox (header x-key)--  Robot
//   App  --POST /say?key=VIEW_KEY&clip=hello-->     this server  <--GET /inbox (header x-key)--  Robot
//
//   [ADDED] CLIP LIST: the robot tells the server which clips it has, the app shows them as buttons
//   Robot  --POST /clips (JSON array of names, header x-key)-->  this server  <--GET /clips?key=VIEW_KEY--  App
//
//   Audio format everywhere: raw PCM, 16-bit signed little-endian, mono, AUDIO_RATE Hz (8000 by default = 16 KB per second)
//
// Run:   UPLOAD_KEY=robot-secret VIEW_KEY=viewer-secret node server.js
// Watch: https://your-host/?key=viewer-secret       (browser: video + robot's sound)
//        https://your-host/stream?key=viewer-secret (app "Relay viewer URL")

const http = require('http');

const PORT       = process.env.PORT || 3000;
const UPLOAD_KEY = process.env.UPLOAD_KEY || 'change-me-upload';   // the robot must send this
const VIEW_KEY   = process.env.VIEW_KEY   || '';                   // empty = anyone can watch (and talk!)
const BOUNDARY   = 'frame';
const MAX_FRAME  = 1000000;                                        // 1 MB safety limit

// [ADDED] voice settings
const AUDIO_RATE      = parseInt(process.env.AUDIO_RATE || '8000', 10);   // must match the camera board
const MAX_AUDIO_CHUNK = 64 * 1024;          // one robot mic upload (8 kHz: 64 KB = 4 s; the robot sends ~0.2 s at a time)
const MAX_TALK        = 1024 * 1024;        // one "talk" message from the app (8 kHz: 1 MB = about 65 s)
const INBOX_MAX       = 6;                  // messages waiting for the robot
const INBOX_TTL_MS    = 30000;              // a message the robot did not collect within 30 s is dropped
const INBOX_WAIT_MAX  = 25;                 // longest the robot's GET /inbox waits for a message (seconds)

let latest = null;       // newest JPEG (Buffer)
let lastAt = 0;          // when it arrived
let frames = 0, fps = 0;
const viewers = new Set();

// [ADDED] voice state
const listeners = new Set();       // { res, wav } people listening to the robot's microphone
let audioAt = 0, audioBytes = 0, audioBps = 0;
const inbox = [];                  // { type: 'audio' | 'clip', buf, clip, at } waiting for the robot
const inboxWaiters = new Set();    // robot requests waiting for the next message
let clipList = [];                 // [ADDED] names of the clips the robot can play (it posts them when it connects)

setInterval(() => { fps = frames; frames = 0; audioBps = audioBytes; audioBytes = 0; }, 1000);

function viewAllowed(url) {
  return !VIEW_KEY || url.searchParams.get('key') === VIEW_KEY;
}

function partHeader(len) {
  return `--${BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: ${len}\r\n\r\n`;
}

function publish(buf) {
  latest = buf;
  lastAt = Date.now();
  frames++;
  const head = partHeader(buf.length);
  for (const v of viewers) {
    if (v.writableLength > 300000) continue;   // slow viewer: skip this frame instead of lagging
    v.write(head);
    v.write(buf);
    v.write('\r\n');
  }
}

// ---------- [ADDED] voice helpers ----------
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, x-key',
  'Access-Control-Max-Age': '600',
};

// reads a request body up to max bytes; calls done(buffer) or done(null) if too big / broken
function readBody(req, max, done) {
  const chunks = [];
  let size = 0, failed = false;
  req.on('data', (c) => {
    if (failed) return;
    size += c.length;
    if (size > max) { failed = true; done(null); req.destroy(); return; }
    chunks.push(c);
  });
  req.on('end', () => { if (!failed) done(Buffer.concat(chunks)); });
  req.on('error', () => { if (!failed) { failed = true; done(null); } });
}

// WAV header with an "endless" length, so a browser <audio> tag can play the live sound
function wavHeader() {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(0xFFFFFFFF - 8, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(AUDIO_RATE, 24); h.writeUInt32LE(AUDIO_RATE * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(0xFFFFFFFF - 44, 40);
  return h;
}

function publishAudio(buf) {
  audioAt = Date.now();
  audioBytes += buf.length;
  for (const l of listeners) {
    if (l.res.writableLength > 64000) continue;   // slow listener: skip instead of building up delay
    l.res.write(buf);
  }
}

function inboxPrune() {
  const now = Date.now();
  while (inbox.length && now - inbox[0].at > INBOX_TTL_MS) inbox.shift();
}

function inboxPush(item) {
  inboxPrune();
  item.at = Date.now();
  if (inbox.length >= INBOX_MAX) inbox.shift();          // full: drop the oldest message
  inbox.push(item);
  for (const w of inboxWaiters) { inboxWaiters.delete(w); w(); break; }   // wake one waiting robot request
}

function sendInboxItem(res) {
  const item = inbox.shift();
  if (item.type === 'clip') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'x-type': 'clip' });
    res.end(JSON.stringify({ clip: item.clip }));
  } else {
    res.writeHead(200, { 'Content-Type': 'audio/pcm', 'x-type': 'audio', 'x-rate': String(AUDIO_RATE), 'Content-Length': item.buf.length });
    res.end(item.buf);
  }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');

  // [ADDED] the app's browser engine asks permission before POSTing audio (CORS preflight)
  if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }

  // ---- robot uploads a frame ----
  if (req.method === 'POST' && url.pathname === '/upload') {
    if (req.headers['x-key'] !== UPLOAD_KEY) { res.writeHead(401); return res.end(); }
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_FRAME) { req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const buf = Buffer.concat(chunks);
      if (buf.length < 4 || buf[0] !== 0xFF || buf[1] !== 0xD8) { res.writeHead(400); return res.end(); }
      publish(buf);
      res.writeHead(204);
      res.end();
    });
    return;
  }

  // ---- [ADDED] robot uploads a piece of microphone sound ----
  if (req.method === 'POST' && url.pathname === '/audio') {
    if (req.headers['x-key'] !== UPLOAD_KEY) { res.writeHead(401); return res.end(); }
    return readBody(req, MAX_AUDIO_CHUNK, (buf) => {
      if (!buf || buf.length < 2 || buf.length % 2) { res.writeHead(400); return res.end(); }   // 16-bit samples
      publishAudio(buf);
      res.writeHead(204);
      res.end();
    });
  }

  // ---- [ADDED] robot collects the next message for its speaker (waits up to ?wait= seconds) ----
  if (req.method === 'GET' && url.pathname === '/inbox') {
    if (req.headers['x-key'] !== UPLOAD_KEY) { res.writeHead(401); return res.end(); }
    inboxPrune();
    if (inbox.length) return sendInboxItem(res);
    const wait = Math.max(0, Math.min(INBOX_WAIT_MAX, parseInt(url.searchParams.get('wait') || '0', 10) || 0));
    if (wait === 0) { res.writeHead(204); return res.end(); }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      inboxWaiters.delete(finish);
      if (res.writableEnded || res.destroyed) return;
      inboxPrune();
      if (inbox.length) sendInboxItem(res);
      else { res.writeHead(204); res.end(); }
    };
    const timer = setTimeout(finish, wait * 1000);
    inboxWaiters.add(finish);
    req.on('close', () => { done = true; clearTimeout(timer); inboxWaiters.delete(finish); });
    return;
  }

  // ---- [ADDED] robot tells us which clips it has ----
  if (req.method === 'POST' && url.pathname === '/clips') {
    if (req.headers['x-key'] !== UPLOAD_KEY) { res.writeHead(401); return res.end(); }
    return readBody(req, 8192, (buf) => {
      let list = null;
      try { list = JSON.parse(buf ? buf.toString('utf8') : ''); } catch (e) { list = null; }
      if (!Array.isArray(list)) { res.writeHead(400); return res.end(); }
      clipList = list.filter((n) => typeof n === 'string' && /^[a-z0-9_-]{1,32}$/.test(n)).slice(0, 100);
      res.writeHead(204);
      res.end();
    });
  }

  // ---- [ADDED] app sends voice to play on the robot's speaker ----
  if (req.method === 'POST' && url.pathname === '/talk') {
    if (!viewAllowed(url)) { res.writeHead(401, CORS); return res.end('Wrong or missing key'); }
    return readBody(req, MAX_TALK, (buf) => {
      if (!buf || buf.length < 2 || buf.length % 2) { res.writeHead(400, CORS); return res.end(); }
      inboxPush({ type: 'audio', buf });
      res.writeHead(204, CORS);
      res.end();
    });
  }

  // ---- [ADDED] app asks the robot to play one of its recorded clips (e.g. /say?key=...&clip=hello) ----
  if (req.method === 'POST' && url.pathname === '/say') {
    if (!viewAllowed(url)) { res.writeHead(401, CORS); return res.end('Wrong or missing key'); }
    const clip = url.searchParams.get('clip') || '';
    if (!/^[a-z0-9_-]{1,32}$/.test(clip)) { res.writeHead(400, CORS); return res.end('clip: 1-32 of a-z 0-9 _ -'); }
    req.resume();                                         // ignore any body
    inboxPush({ type: 'clip', clip });
    res.writeHead(204, CORS);
    return res.end();
  }

  // ---- everything below is for viewers ----
  if (req.method !== 'GET') { res.writeHead(405); return res.end(); }
  if (!viewAllowed(url)) { res.writeHead(401); return res.end('Wrong or missing key'); }

  if (url.pathname === '/stream') {
    res.writeHead(200, {
      'Content-Type': `multipart/x-mixed-replace; boundary=${BOUNDARY}`,
      'Cache-Control': 'no-cache, no-store',
      'Connection': 'keep-alive',
      'Access-Control-Allow-Origin': '*',
    });
    viewers.add(res);
    if (latest) { res.write(partHeader(latest.length)); res.write(latest); res.write('\r\n'); }
    req.on('close', () => viewers.delete(res));
    return;
  }

  // ---- [ADDED] listen to the robot's microphone: /listen = WAV for a browser, /listen.pcm = raw PCM for the app ----
  if (url.pathname === '/listen' || url.pathname === '/listen.pcm') {
    const wav = url.pathname === '/listen';
    res.writeHead(200, Object.assign({
      'Content-Type': wav ? 'audio/wav' : 'audio/pcm',
      'Cache-Control': 'no-cache, no-store',
      'Connection': 'keep-alive',
      'x-rate': String(AUDIO_RATE),
    }, CORS));
    if (wav) res.write(wavHeader());
    const l = { res, wav };
    listeners.add(l);
    req.on('close', () => listeners.delete(l));
    return;
  }

  // ---- [ADDED] the app asks which clips the robot has ----
  if (url.pathname === '/clips') {
    const body = JSON.stringify(clipList);
    res.writeHead(200, Object.assign({ 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' }, CORS));
    return res.end(body);
  }

  if (url.pathname === '/snapshot.jpg') {
    if (!latest) { res.writeHead(404); return res.end('No frame yet'); }
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-cache' });
    return res.end(latest);
  }

  if (url.pathname === '/status') {
    inboxPrune();
    res.writeHead(200, Object.assign({ 'Content-Type': 'application/json' }, CORS));   // [MODIFIED] CORS + voice numbers
    return res.end(JSON.stringify({
      viewers: viewers.size,
      fps,
      lastFrameAgeMs: lastAt ? Date.now() - lastAt : null,
      listeners: listeners.size,                                      // [ADDED]
      audioBytesPerSec: audioBps,                                     // [ADDED]
      lastAudioAgeMs: audioAt ? Date.now() - audioAt : null,          // [ADDED]
      audioRate: AUDIO_RATE,                                          // [ADDED]
      inboxWaiting: inbox.length,                                     // [ADDED]
      robotWaitingForInbox: inboxWaiters.size > 0,                    // [ADDED]
    }));
  }

  if (url.pathname === '/') {
    const k = VIEW_KEY ? '?key=' + encodeURIComponent(url.searchParams.get('key') || '') : '';
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end(
      '<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head>' +
      '<body style="background:#111;color:#eee;text-align:center;font-family:sans-serif">' +
      '<h3>Robot camera</h3><img src="/stream' + k + '" style="max-width:100%">' +
      // [ADDED] robot's microphone (press play; browsers do not start sound by themselves)
      '<p>Robot microphone:</p><audio controls preload="none" src="/listen' + k + '"></audio></body></html>'
    );
  }

  res.writeHead(404);
  res.end();
});

server.keepAliveTimeout = 65000;   // keep the robot's upload connection open between frames
server.headersTimeout = 70000;
server.requestTimeout = 0;         // [ADDED] never cut the long-lived /stream, /listen and /inbox requests

server.listen(PORT, () => console.log('Relay listening on port ' + PORT));
