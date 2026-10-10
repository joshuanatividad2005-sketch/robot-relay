// Camera relay server (no npm packages needed, Node 18+)
//
//   Robot  --POST /upload (JPEG, header x-key)-->  this server  --GET /stream (MJPEG)-->  Unity / browser
//
// Run:   UPLOAD_KEY=robot-secret VIEW_KEY=viewer-secret node server.js
// Watch: https://your-host/?key=viewer-secret       (browser)
//        https://your-host/stream?key=viewer-secret (Unity "Relay Stream Url")

const http = require('http');

const PORT       = process.env.PORT || 3000;
const UPLOAD_KEY = process.env.UPLOAD_KEY || 'change-me-upload';   // the robot must send this
const VIEW_KEY   = process.env.VIEW_KEY   || '';                   // empty = anyone can watch
const BOUNDARY   = 'frame';
const MAX_FRAME  = 1000000;                                        // 1 MB safety limit

let latest = null;       // newest JPEG (Buffer)
let lastAt = 0;          // when it arrived
let frames = 0, fps = 0;
const viewers = new Set();

setInterval(() => { fps = frames; frames = 0; }, 1000);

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

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');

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

  if (url.pathname === '/snapshot.jpg') {
    if (!latest) { res.writeHead(404); return res.end('No frame yet'); }
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-cache' });
    return res.end(latest);
  }

  if (url.pathname === '/status') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      viewers: viewers.size,
      fps,
      lastFrameAgeMs: lastAt ? Date.now() - lastAt : null,
    }));
  }

  if (url.pathname === '/') {
    const k = VIEW_KEY ? '?key=' + encodeURIComponent(url.searchParams.get('key') || '') : '';
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end(
      '<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head>' +
      '<body style="background:#111;color:#eee;text-align:center;font-family:sans-serif">' +
      '<h3>Robot camera</h3><img src="/stream' + k + '" style="max-width:100%"></body></html>'
    );
  }

  res.writeHead(404);
  res.end();
});

server.keepAliveTimeout = 65000;   // keep the robot's upload connection open between frames
server.headersTimeout = 70000;

server.listen(PORT, () => console.log('Relay listening on port ' + PORT));
