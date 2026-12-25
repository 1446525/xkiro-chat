'use strict';

const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const dns = require('node:dns').promises;
const net = require('node:net');

const PORT = Number(process.env.PORT) || 8080;
const HOST = '0.0.0.0';
const ROOT = __dirname;
const UPSTREAM_HOST = 'api.xkiro.com';

const STATIC_FILES = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/styles.css': { file: 'styles.css', type: 'text/css; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/manifest.webmanifest': { file: 'manifest.webmanifest', type: 'application/manifest+json; charset=utf-8' },
  '/assets/claude-app-icon.png': { file: 'assets/claude-app-icon.png', type: 'image/png' },
  '/assets/claude-logo.svg': { file: 'assets/claude-logo.svg', type: 'image/svg+xml; charset=utf-8' },
};

function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Method not allowed');
    return;
  }
  const entry = STATIC_FILES[pathname];
  if (!entry) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }
  const file = path.join(ROOT, entry.file);
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Could not read file');
      return;
    }
    res.writeHead(200, {
      'content-type': entry.type,
      'content-length': data.length,
      'cache-control': 'no-cache',
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  });
}

function proxy(req, res, url) {
  // /api/models -> the upstream /v1/models endpoint
  const upstreamPath = '/v1' + url.pathname.slice('/api'.length) + url.search;

  const headers = Object.assign({}, req.headers);
  delete headers.host;
  delete headers.connection;
  delete headers['content-length'];
  delete headers['accept-encoding'];
  headers.host = UPSTREAM_HOST;

  const upstream = https.request(
    { host: UPSTREAM_HOST, port: 443, path: upstreamPath, method: req.method, headers },
    (upRes) => {
      res.writeHead(upRes.statusCode || 502, upRes.headers);
      if (typeof res.flushHeaders === 'function') res.flushHeaders();
      upRes.pipe(res);
      upRes.on('error', () => {
        try { res.end(); } catch { /* already closed */ }
      });
    }
  );

  upstream.on('error', (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { message: 'Could not reach the model service: ' + err.message, type: 'proxy_error' } }));
    } else {
      try { res.end(); } catch { /* already closed */ }
    }
  });

  // Client hung up (Stop button): abort the upstream request too.
  res.on('close', () => {
    if (!res.writableEnded) upstream.destroy();
  });
  req.on('aborted', () => upstream.destroy());

  req.pipe(upstream);
}

function sendJson(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
}

function isPublicAddress(address) {
  const family = net.isIP(address);
  if (family === 4) {
    const [a, b, c] = address.split('.').map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      (a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 192 && b === 88 && c === 99) ||
      (a === 198 && (b === 18 || b === 19 || b === 51 && c === 100)) ||
      (a === 203 && b === 0 && c === 113));
  }
  if (family === 6) {
    const ip = address.toLowerCase().split('%')[0];
    const first = parseInt(ip.split(':')[0] || '0', 16);
    return first >= 0x2000 && first <= 0x3fff && !ip.startsWith('2001:db8:') && !ip.startsWith('2001:10:');
  }
  return false;
}

function readRequest(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) { tooLarge = true; chunks.length = 0; }
      else if (!tooLarge) chunks.push(chunk);
    });
    req.on('end', () => tooLarge
      ? reject(Object.assign(new Error('MCP request is too large.'), { statusCode: 413 }))
      : resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function parseMcpBody(text, contentType, requestId) {
  if (!text) return null;
  const messages = [];
  if (!/text\/event-stream/i.test(contentType || '')) {
    const parsed = JSON.parse(text);
    messages.push(...(Array.isArray(parsed) ? parsed : [parsed]));
  } else {
    for (const event of text.split(/\r?\n\r?\n/)) {
      const data = event.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).join('\n');
      if (!data || data === '[DONE]') continue;
      try {
        const parsed = JSON.parse(data);
        if (Array.isArray(parsed)) messages.push(...parsed);
        else messages.push(parsed);
      } catch { /* ignore non-JSON SSE events */ }
    }
  }
  if (requestId == null) return null;
  return messages.find((message) => message && Object.hasOwn(message, 'id') && message.id === requestId) || null;
}

async function requestMcp(target, request, incoming, body) {
  const host = target.hostname.toLowerCase();
  if (target.protocol !== 'https:' || (target.port && target.port !== '443') || target.username || target.password ||
      host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw Object.assign(new Error('Use a public HTTPS MCP URL on port 443.'), { statusCode: 400 });
  }
  if (request.token && (request.token.length > 4096 || /[\r\n]/.test(request.token))) {
    throw Object.assign(new Error('The bearer token is invalid.'), { statusCode: 400 });
  }
  const addresses = await dns.lookup(host, { all: true, verbatim: true });
  if (!addresses.length || addresses.some((item) => !isPublicAddress(item.address))) {
    throw Object.assign(new Error('The MCP host must resolve only to public IP addresses.'), { statusCode: 400 });
  }
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'content-length': Buffer.byteLength(body),
  };
  if (request.token) headers.authorization = 'Bearer ' + request.token;
  if (request.sessionId) headers['mcp-session-id'] = request.sessionId;
  if (request.protocolVersion) headers['mcp-protocol-version'] = request.protocolVersion;
  const origin = incoming.headers.origin;
  if (origin && /^https:\/\//i.test(origin)) headers.origin = origin;

  const requestId = request.message && request.message.id;
  const upstream = await new Promise((resolve, reject) => {
    let settled = false;
    let timer;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const out = https.request({
      hostname: host,
      servername: host,
      port: 443,
      path: target.pathname + target.search,
      method: 'POST',
      headers,
      lookup(_hostname, options, callback) {
        if (options && options.all) callback(null, addresses);
        else callback(null, addresses[0].address, addresses[0].family);
      },
    }, (response) => {
      const chunks = [];
      const contentType = response.headers['content-type'] || '';
      const eventStream = /text\/event-stream/i.test(contentType);
      const decoder = new TextDecoder();
      let pendingEvent = '';
      let size = 0;
      const responseInfo = {
        status: response.statusCode || 502,
        sessionId: response.headers['mcp-session-id'] || '',
        protocolVersion: response.headers['mcp-protocol-version'] || '',
        contentType,
      };
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > 2 * 1024 * 1024) { response.destroy(new Error('MCP response is too large.')); return; }
        chunks.push(chunk);
        if (!eventStream || requestId == null) return;
        pendingEvent += decoder.decode(chunk, { stream: true });
        const events = pendingEvent.split(/\r?\n\r?\n/);
        pendingEvent = events.pop() || '';
        for (const event of events) {
          let parsed;
          try { parsed = parseMcpBody(event, contentType, requestId); }
          catch { continue; }
          if (parsed) {
            finish(resolve, Object.assign({}, responseInfo, { text: '', body: parsed }));
            response.destroy();
            return;
          }
        }
      });
      response.on('end', () => finish(resolve, Object.assign({}, responseInfo, {
        text: Buffer.concat(chunks).toString('utf8'), body: null,
      })));
      response.on('error', (err) => finish(reject, err));
    });
    timer = setTimeout(() => out.destroy(new Error('MCP server timed out.')), 30000);
    out.on('error', (err) => finish(reject, err));
    if (incoming.aborted) out.destroy(new Error('Request was cancelled.'));
    incoming.on('aborted', () => out.destroy(new Error('Request was cancelled.')));
    out.end(body);
  });
  let parsed = upstream.body;
  if (!parsed) {
    try { parsed = parseMcpBody(upstream.text, upstream.contentType, requestId); }
    catch { throw new Error('MCP server returned invalid JSON.'); }
  }
  return { status: upstream.status, sessionId: upstream.sessionId, protocolVersion: upstream.protocolVersion, body: parsed };
}

async function mcpProxy(req, res) {
  if (req.method !== 'POST') { sendJson(res, 405, { error: 'Method not allowed.' }); return; }
  let origin;
  try { origin = new URL(req.headers.origin || ''); } catch { origin = null; }
  const fetchSite = req.headers['sec-fetch-site'];
  if (!origin || origin.host !== req.headers.host || (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'same-site')) {
    sendJson(res, 403, { error: 'MCP requests must come from this app.' });
    return;
  }
  try {
    const raw = await readRequest(req, 256 * 1024);
    const request = JSON.parse(raw);
    if (!request || typeof request.url !== 'string' || !request.message || typeof request.message !== 'object') {
      sendJson(res, 400, { error: 'Provide an MCP URL and JSON-RPC message.' });
      return;
    }
    let target;
    try { target = new URL(request.url); }
    catch { sendJson(res, 400, { error: 'MCP URL is invalid.' }); return; }
    const payload = JSON.stringify(request.message);
    if (Buffer.byteLength(payload) > 128 * 1024) { sendJson(res, 413, { error: 'MCP message is too large.' }); return; }
    const result = await requestMcp(target, request, req, payload);
    sendJson(res, 200, result);
  } catch (err) {
    if (!res.destroyed) sendJson(res, err.statusCode || 502, { error: err.message || 'MCP request failed.' });
  }
}

const server = http.createServer((req, res) => {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Bad request');
    return;
  }

  if (url.pathname === '/api/mcp') {
    mcpProxy(req, res);
    return;
  }
  if (url.pathname.startsWith('/api/')) {
    proxy(req, res, url);
    return;
  }
  serveStatic(req, res, url.pathname);
});

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log('Listening on http://' + HOST + ':' + PORT);
  });
}

module.exports = { parseMcpBody };
