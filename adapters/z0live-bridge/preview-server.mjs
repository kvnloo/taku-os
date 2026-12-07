// SPDX-License-Identifier: Apache-2.0
// Glanceable preview of background screens for Ripple Desk and Elements.
//   GET /v1/mirror/<key>/status      mirror status (displayId > 0 enforced)
//   GET /v1/mirror/<key>/frame.jpg   latest JPEG
//   GET /v1/mirror/<key>/stream      multipart/x-mixed-replace MJPEG (works in <img>)
//   GET /v1/mirror/<key>/ws          WebSocket: binary JPEG per new frame, text JSON on errors
// Read-only: the server never sends tap/swipe/key/stop to a screen.
// Loopback binds may run without a token; any other bind requires one (Authorization: Bearer,
// or WebSocket subprotocol `bearer.<token>` because browsers cannot set WS headers).
import http from 'node:http';
import {createHash, timingSafeEqual} from 'node:crypto';
import {MirrorClient} from './mirror.mjs';
import {TakuError} from '../../core/protocol.mjs';

const KEY = /^(default|[a-z][a-z0-9-]{0,31})$/;
const ROUTE = /^\/v1\/mirror\/([^/]+)\/(status|frame\.jpg|stream|ws)$/;
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);
const BOUNDARY = 'taku-mirror-frame';

export function wsFrame(payload, opcode) {
  const length = payload.length;
  const header = length < 126 ? Buffer.from([0x80 | opcode, length])
    : length < 65536 ? Buffer.from([0x80 | opcode, 126, length >> 8, length & 255])
    : (() => { const h = Buffer.alloc(10); h[0] = 0x80 | opcode; h[1] = 127; h.writeBigUInt64BE(BigInt(length), 2); return h; })();
  return Buffer.concat([header, payload]);
}
export const wsAccept = key => createHash('sha1').update(key + WS_GUID).digest('base64');

const same = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };
const errorBody = error => JSON.stringify({ok: false, error: {code: error.code ?? 'INTERNAL_ERROR', message: error instanceof TakuError ? error.message : 'Unexpected preview failure', retryable: error.retryable === true}});
const statusFor = code => ({INVALID_SCREEN_KEY: 400, UNAUTHORIZED: 401, NOT_FOUND: 404, DISPLAY_0_REFUSED: 403, NO_FRAME_YET: 503, MIRROR_UNAVAILABLE: 503, SCREEN_STOPPING: 410}[code] ?? 502);

/** Shared poller per screen: one mirror connection, any number of viewers. */
class Channel {
  constructor(client, fps, onIdle) { this.client = client; this.interval = Math.round(1000 / fps); this.viewers = new Set(); this.onIdle = onIdle; this.last = null; this.sequence = null; this.timer = null; this.polls = 0; }
  add(viewer) { this.viewers.add(viewer); if (!this.timer) this.tick(); if (this.last) viewer.frame(this.last); }
  remove(viewer) { this.viewers.delete(viewer); if (!this.viewers.size) { clearTimeout(this.timer); this.timer = null; this.onIdle(); } }
  async tick() {
    this.timer = setTimeout(() => this.tick(), this.interval);
    if (this.busy) return; this.busy = true;
    try {
      // Re-verify the display identity every ~5 s so a reassigned slot cannot leak display 0.
      if (this.polls++ % Math.max(1, Math.round(5000 / this.interval)) === 0) {
        const status = await this.client.status();
        if (status.frameSequence === this.sequence && this.last) return;
        this.sequence = status.frameSequence;
      }
      const jpeg = await this.client.frame();
      if (this.last && jpeg.equals(this.last)) return;
      this.last = jpeg;
      for (const viewer of this.viewers) viewer.frame(jpeg);
    } catch (error) {
      for (const viewer of this.viewers) viewer.error(error);
      if (['DISPLAY_0_REFUSED', 'DISPLAY_UNKNOWN', 'SCREEN_STOPPING'].includes(error.code)) for (const viewer of [...this.viewers]) viewer.end();
    } finally { this.busy = false; }
  }
}

export function createPreviewServer({serial, adb, host = '127.0.0.1', token = process.env.TAKU_MIRROR_TOKEN, fps = 4, clientFactory, tools} = {}) {
  if (!LOOPBACK.has(host) && !token) throw new TakuError('TOKEN_REQUIRED', 'A non-loopback preview bind needs TAKU_MIRROR_TOKEN');
  const makeClient = clientFactory ?? (screenKey => new MirrorClient({screenKey, serial, adb}));
  const channels = new Map(); const clients = new Map(); const upgraded = new Set();
  const clientFor = key => { if (!clients.has(key)) clients.set(key, makeClient(key)); return clients.get(key); };
  const channelFor = key => {
    if (!channels.has(key)) channels.set(key, new Channel(clientFor(key), Math.min(15, Math.max(1, fps)), () => channels.delete(key)));
    return channels.get(key);
  };
  const authorized = request => {
    if (!token) return true;
    const header = request.headers.authorization ?? '';
    if (header.startsWith('Bearer ') && same(header.slice(7), token)) return true;
    const protocols = String(request.headers['sec-websocket-protocol'] ?? '').split(',').map(p => p.trim());
    return protocols.some(p => p.startsWith('bearer.') && same(p.slice(7), token));
  };
  const route = request => {
    const url = new URL(request.url, 'http://preview.invalid');
    const found = ROUTE.exec(url.pathname);
    if (!found) throw new TakuError('NOT_FOUND', 'Unknown preview route');
    if (!KEY.test(found[1])) throw new TakuError('INVALID_SCREEN_KEY', 'Expected default or [a-z][a-z0-9-]{0,31}');
    return {key: found[1], kind: found[2]};
  };
  const reply = (response, error) => { if (!response.headersSent) response.writeHead(statusFor(error.code), {'content-type': 'application/json', 'cache-control': 'no-store'}); response.end(errorBody(error)); };

  const json = (response, status, body) => { response.writeHead(status, {'content-type': 'application/json', 'cache-control': 'no-store'}); response.end(JSON.stringify(body)); };
  const readBody = request => new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    request.on('data', chunk => { size += chunk.length; if (size > 64 * 1024) { reject(new TakuError('REQUEST_TOO_LARGE', 'Body over 64 KiB')); request.destroy(); } else chunks.push(chunk); });
    request.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(new TakuError('INVALID_PARAMS', 'Body is not JSON')); } });
  });

  const server = http.createServer(async (request, response) => {
    try {
      const path = new URL(request.url, 'http://preview.invalid').pathname;
      if (path === '/healthz' && request.method === 'GET') return json(response, 200, {ok: true});
      // Tool surface for the Python adapter / z0live desktop: same auth as previews.
      if (tools && (path === '/v1/tools' || path.startsWith('/v1/tools/'))) {
        if (!authorized(request)) throw new TakuError('UNAUTHORIZED', 'Missing or wrong bearer token');
        if (path === '/v1/tools' && request.method === 'GET') return json(response, 200, {ok: true, result: tools.declarations()});
        const name = decodeURIComponent(path.slice('/v1/tools/'.length));
        if (request.method !== 'POST' || !/^[a-z][a-z0-9_]{0,63}$/.test(name)) throw new TakuError('NOT_FOUND', 'POST /v1/tools/<name>');
        // Tool calls can act on the phone, so they always need a token, even on loopback.
        if (!token) throw new TakuError('UNAUTHORIZED', 'Tool calls need TAKU_MIRROR_TOKEN on the bridge');
        if (!String(request.headers['content-type'] ?? '').startsWith('application/json')) throw new TakuError('INVALID_PARAMS', 'Content-Type must be application/json');
        const outcome = await tools.call(name, await readBody(request));
        return json(response, outcome.ok ? 200 : outcome.error.code === 'TOOL_NOT_FOUND' ? 404 : 200, outcome);
      }
      if (request.method !== 'GET') throw new TakuError('NOT_FOUND', 'GET only');
      const {key, kind} = route(request);
      if (!authorized(request)) throw new TakuError('UNAUTHORIZED', 'Missing or wrong bearer token');
      if (kind === 'status') { const status = await clientFor(key).status(); response.writeHead(200, {'content-type': 'application/json', 'cache-control': 'no-store'}); return response.end(JSON.stringify({ok: true, result: status})); }
      if (kind === 'frame.jpg') { const client = clientFor(key); await client.status(); const jpeg = await client.frame(); response.writeHead(200, {'content-type': 'image/jpeg', 'cache-control': 'no-store', 'content-length': jpeg.length}); return response.end(jpeg); }
      if (kind === 'ws') throw new TakuError('UPGRADE_REQUIRED', 'Use a WebSocket upgrade');
      response.writeHead(200, {'content-type': `multipart/x-mixed-replace; boundary=${BOUNDARY}`, 'cache-control': 'no-store', connection: 'close'});
      const channel = channelFor(key);
      const viewer = {
        frame: jpeg => response.write(Buffer.concat([Buffer.from(`--${BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`), jpeg, Buffer.from('\r\n')])),
        error: () => {}, end: () => response.end(),
      };
      channel.add(viewer);
      request.on('close', () => channel.remove(viewer));
    } catch (error) { reply(response, error); }
  });

  server.on('upgrade', (request, socket) => {
    const refuse = error => { socket.end(`HTTP/1.1 ${statusFor(error.code)} Refused\r\ncontent-type: application/json\r\nconnection: close\r\n\r\n${errorBody(error)}`); };
    let key;
    try {
      const target = route(request);
      if (target.kind !== 'ws') throw new TakuError('NOT_FOUND', 'WebSocket lives at /ws');
      if (!authorized(request)) throw new TakuError('UNAUTHORIZED', 'Missing or wrong bearer token');
      if (String(request.headers.upgrade).toLowerCase() !== 'websocket' || !request.headers['sec-websocket-key']) throw new TakuError('NOT_FOUND', 'Not a WebSocket upgrade');
      key = target.key;
    } catch (error) { return refuse(error); }
    const offered = String(request.headers['sec-websocket-protocol'] ?? '').split(',').map(p => p.trim()).find(p => p.startsWith('bearer.'));
    socket.write(['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Accept: ${wsAccept(request.headers['sec-websocket-key'])}`, ...(offered ? [`Sec-WebSocket-Protocol: ${offered}`] : []), '', ''].join('\r\n'));
    upgraded.add(socket); socket.on('close', () => upgraded.delete(socket));
    const channel = channelFor(key);
    const viewer = {
      frame: jpeg => { if (socket.writableLength < 4 * 1024 * 1024) socket.write(wsFrame(jpeg, 0x2)); },
      error: error => socket.write(wsFrame(Buffer.from(errorBody(error)), 0x1)),
      end: () => { socket.end(wsFrame(Buffer.alloc(0), 0x8)); },
    };
    channel.add(viewer);
    socket.on('data', data => { if (data.length && (data[0] & 0x0f) === 0x8) socket.end(wsFrame(Buffer.alloc(0), 0x8)); });
    socket.on('close', () => channel.remove(viewer));
    socket.on('error', () => socket.destroy());
  });

  return {
    server,
    urls(base, key) { return {snapshot: `${base}/v1/mirror/${key}/frame.jpg`, stream: `${base}/v1/mirror/${key}/stream`, websocket: `${base.replace(/^http/, 'ws')}/v1/mirror/${key}/ws`, status: `${base}/v1/mirror/${key}/status`}; },
    async close() { for (const s of upgraded) s.destroy(); for (const c of channels.values()) clearTimeout(c.timer); channels.clear(); await Promise.all([...clients.values()].map(c => c.close?.())); clients.clear(); const closed = new Promise(resolve => server.close(resolve)); server.closeAllConnections?.(); await closed; },
  };
}
