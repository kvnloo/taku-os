// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import http from 'node:http';
import {readFile, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {randomBytes} from 'node:crypto';
import {TakuFacade} from '../core/facade.mjs';
import {TakuError} from '../core/protocol.mjs';
import {parseContentCall, unwrap, OpenAccessTransport, OPEN_ACCESS_URI} from '../adapters/z0live-bridge/open-access.mjs';
import {MirrorClient, socketPath, requireAgentDisplay} from '../adapters/z0live-bridge/mirror.mjs';
import {backgroundGuard} from '../adapters/z0live-bridge/guard.mjs';
import {createTools, facadeToolName} from '../adapters/z0live-bridge/tools.mjs';
import {createPreviewServer, wsAccept} from '../adapters/z0live-bridge/preview-server.mjs';
import {InboxBridge} from '../adapters/z0live-bridge/inbox.mjs';

const run = promisify(execFile);
const root = new URL('../', import.meta.url);
const methods = JSON.parse(await readFile(new URL('core/methods.json', root), 'utf8'));
const THREAD = '11111111-2222-4333-8444-555555555555';
const GEN = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);
const withAgent = {displayIds: [0, 11], background: {displayId: 11, active: true}};
const only0 = {displayIds: [0], background: null};
const policy = (allowBackground = true) => ({schema: 'taku.workspaces/1', policy: {allowBackground, maxActiveScreens: 10}, screens: []});

/** Fake device: displays.status via the facade transport, open-access via a scripted table. */
function fakeDevice({displays = withAgent, displaysError, workspaces = policy(), handlers = {}} = {}) {
  const calls = [];
  const shell = {call: async method => { calls.push(method); if (displaysError) throw displaysError; if (method === 'displays.status') return displays; throw new TakuError('METHOD_NOT_FOUND', 'x'); }};
  const openAccess = {call: async (method, args) => {
    calls.push(method);
    if (handlers[method]) return handlers[method](args);
    if (method === 'workspaces/list') { if (workspaces instanceof Error) throw workspaces; return workspaces; }
    throw new TakuError('UNEXPECTED', method);
  }};
  return {calls, tools: createTools({facade: new TakuFacade(shell), openAccess, mirrorUrl: key => ({stream: `http://127.0.0.1:1/v1/mirror/${key}/stream`})})};
}

// ---------- open-access transport ----------
test('parseContentCall reads the result Bundle, including nested JSON', () => {
  const out = `Result: Bundle[{result={"ok":true,"result":{"screens":[{"displayId":11,"apps":{"a":"}"}}]}}}]`;
  assert.deepEqual(parseContentCall(out), {ok: true, result: {screens: [{displayId: 11, apps: {a: '}'}}]}});
});
test('parseContentCall reports a missing provider instead of empty data', () => {
  assert.throws(() => parseContentCall('Error while accessing provider:org.agentos.assistant.open-access'), {code: 'PROVIDER_UNAVAILABLE'});
  assert.throws(() => parseContentCall('java.lang.SecurityException: Permission Denial'), {code: 'PERMISSION_DENIED'});
  assert.throws(() => parseContentCall('Result: null'), {code: 'INVALID_RESPONSE'});
});
test('unwrap keeps native refusal codes (sensitive apps are reported, not faked)', () => {
  assert.deepEqual(unwrap({ok: true, result: {a: 1}}), {a: 1});
  assert.throws(() => unwrap({ok: false, code: 'APP_NOT_ALLOWED', message: 'Blocked by policy'}), {code: 'APP_NOT_ALLOWED', message: 'Blocked by policy'});
  assert.throws(() => unwrap({ok: false, error: {code: 'SENSITIVE_APP_REJECTED'}}), {code: 'SENSITIVE_APP_REJECTED'});
  assert.throws(() => unwrap({ok: false}), {code: 'PROVIDER_ERROR'});
});
test('OpenAccessTransport: stock Android prints the missing provider on stderr (canary regression)', async () => {
  const stderr = 'Error while accessing provider:org.agentos.assistant.open-access\njava.lang.IllegalStateException: Could not find provider: org.agentos.assistant.open-access\n';
  const exitZero = new OpenAccessTransport({serial: 'RFCTA1RZAQY', run: async () => ({stdout: '', stderr})});
  await assert.rejects(exitZero.call('workspaces/list', {}), {code: 'PROVIDER_UNAVAILABLE'});
  const exitOne = new OpenAccessTransport({serial: 'RFCTA1RZAQY', run: async () => { throw Object.assign(new Error('exit 1'), {code: 1, stdout: '', stderr}); }});
  await assert.rejects(exitOne.call('workspaces/list', {}), {code: 'PROVIDER_UNAVAILABLE'});
});
test('OpenAccessTransport: explicit serial, closed allowlist, quoted JSON arg', async () => {
  assert.throws(() => new OpenAccessTransport({serial: ''}), {code: 'DEVICE_REQUIRED'});
  const seen = [];
  const transport = new OpenAccessTransport({serial: 'emulator-5554', run: async (command, args) => { seen.push([command, args]); return {stdout: 'Result: Bundle[{result={"ok":true,"result":{"threadId":"t"}}}]'}; }});
  assert.deepEqual(await transport.call('composer/write', {text: "it's on"}), {threadId: 't'});
  const [command, args] = seen[0];
  assert.equal(command, 'adb');
  assert.deepEqual(args.slice(0, 3), ['-s', 'emulator-5554', 'shell']);
  assert.ok(args[3].startsWith(`content call --uri ${OPEN_ACCESS_URI} --method 'composer/write' --arg '`));
  assert.ok(args[3].includes(`it'\\''s on`), 'single quotes are shell-escaped');
  // Control verbs that would act on a screen directly are not reachable through the bridge.
  for (const method of ['workspaces/input', 'workspaces/takeControl', 'workspaces/configure', 'accounts/saveKey']) {
    await assert.rejects(transport.call(method, {}), {code: 'METHOD_NOT_ALLOWED'});
  }
  assert.equal(seen.length, 1);
});

// ---------- guard ----------
test('guard: background policy on + agent display -> act on that display, never 0', () => {
  const g = backgroundGuard(withAgent, policy(true));
  assert.deepEqual([g.verdict, g.displayId], ['act', 11]);
});
test('guard: no agent display yet -> act with broker allocation, display 0 untouched', () => {
  const g = backgroundGuard(only0, policy(true));
  assert.equal(g.verdict, 'act'); assert.equal(g.displayId, null);
});
test('guard: background disabled -> wait; unreadable state -> unknown', () => {
  assert.equal(backgroundGuard(withAgent, policy(false)).verdict, 'wait');
  assert.equal(backgroundGuard(undefined, policy(), {displaysError: {code: 'TRANSPORT_ERROR'}}).verdict, 'unknown');
  assert.equal(backgroundGuard(withAgent, undefined, {workspacesError: {code: 'PROVIDER_UNAVAILABLE'}}).verdict, 'unknown');
  assert.equal(backgroundGuard(withAgent, {screens: []}).verdict, 'unknown');
});
test('guard: no agent display and no free background slot -> wait', () => {
  const full = {policy: {allowBackground: true, maxActiveScreens: 1}, screens: [{displayId: 14, screenKey: 'w1'}]};
  assert.equal(backgroundGuard(only0, full).verdict, 'wait');
});
test('guard: app already in front of the person on display 0 -> wait', () => {
  const g = backgroundGuard(withAgent, policy(), {package: 'com.whatsapp', personApp: 'com.whatsapp'});
  assert.deepEqual([g.verdict, g.displayId], ['wait', 0]);
});

// ---------- tools: capability facade ----------
test('every core/methods.json method is a z0live tool', () => {
  const {tools} = fakeDevice();
  const names = tools.declarations().map(t => t.name);
  assert.equal(methods.length, 12);
  for (const method of methods) assert.ok(names.includes(facadeToolName(method.id)), method.id);
  for (const decl of tools.declarations()) assert.equal(typeof decl.mutates, 'boolean');
});
test('metadata tools answer offline; device probes without a device say so', async () => {
  const tools = createTools({facade: new TakuFacade(undefined), openAccess: {call: async () => { throw new TakuError('DEVICE_REQUIRED', 'none'); }}});
  const listed = await tools.call('taku_methods_list', {});
  assert.equal(listed.ok, true); assert.equal(listed.result.length, 12);
  for (const name of ['taku_system_info', 'taku_displays_status', 'taku_tasks_status', 'taku_audio_capabilities']) {
    const r = await tools.call(name, {});
    assert.deepEqual([r.ok, r.error.code], [false, 'DEVICE_REQUIRED'], name);
  }
  assert.equal((await tools.call('taku_system_info', {extra: 1})).error.code, 'INVALID_PARAMS');
  assert.equal((await tools.call('rm_rf', {})).error.code, 'TOOL_NOT_FOUND');
});

// ---------- tools: task queue ----------
test('task submit: guard first, then createThread -> write -> submit with a UUID requestId', async () => {
  const device = fakeDevice({handlers: {
    'composer/createThread': () => ({threadId: THREAD, revision: ''}),
    'composer/write': args => { assert.equal(args.text, 'Reply to Mom on WhatsApp: on my way'); return {threadId: THREAD, revision: 'r1'}; },
    'composer/submit': args => { assert.equal(args.revision, 'r1'); assert.equal(args.action, 'sendMessage'); assert.match(args.requestId, /^[0-9a-f-]{36}$/); return {status: 'queued', taskId: 'task-1'}; },
  }});
  const r = await device.tools.call('taku_task_submit', {text: 'Reply to Mom on WhatsApp: on my way'});
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.result.threadId, THREAD); assert.equal(r.result.submitted.status, 'queued');
  assert.deepEqual(device.calls, ['displays.status', 'workspaces/list', 'composer/createThread', 'composer/write', 'composer/submit']);
});
test('task submit reads the Codex createThread shape {thread:{id}} (emulator 1.4.4 regression)', async () => {
  // Captured from content call composer/createThread on Taku OS 1.4.4 (UUIDv7 id, no top-level threadId).
  const v7 = '01a2512c-35e9-7693-a538-5f401d9cd96c';
  const device = fakeDevice({handlers: {
    'composer/createThread': () => ({thread: {id: v7, name: null, preview: '', status: {type: 'idle'}, turns: []}, model: 'gpt-6.1-sol', cwd: '/data/local/agentos/work'}),
    'composer/write': args => { assert.equal(args.threadId, v7); assert.equal(args.revision, ''); return {threadId: v7, revision: '2cc3ac8a-301b-41c1-969b-d762a14b92e3', text: args.text}; },
    'composer/submit': args => { assert.equal(args.threadId, v7); return {status: 'queued'}; },
  }});
  const r = await device.tools.call('taku_task_submit', {text: 'Show the stopwatch'});
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.result.threadId, v7);
});
test('task submit refuses when background work is off (would need display 0)', async () => {
  const device = fakeDevice({workspaces: policy(false)});
  const r = await device.tools.call('taku_task_submit', {text: 'check my Chase balance'});
  assert.deepEqual([r.ok, r.error.code], [false, 'DISPLAY_0_GUARDED']);
  assert.ok(!device.calls.some(c => c.startsWith('composer/')), 'no draft is written');
});
test('task submit refuses when display state is unknown', async () => {
  const device = fakeDevice({displaysError: new TakuError('TRANSPORT_ERROR', 'adb gone', true)});
  const r = await device.tools.call('taku_task_submit', {text: 'book that table in Resy'});
  assert.deepEqual([r.ok, r.error.code, r.error.retryable], [false, 'BACKGROUND_UNPROVEN', true]);
});
test('task submit with a lost reply reads the receipt instead of retrying', async () => {
  const device = fakeDevice({handlers: {
    'composer/createThread': () => ({threadId: THREAD, revision: ''}),
    'composer/write': () => ({revision: 'r1'}),
    'composer/submit': () => { throw new TakuError('TIMEOUT', 'lost', true); },
    'composer/receipt': () => ({status: 'deliveryUnknown'}),
  }});
  const r = await device.tools.call('taku_task_submit', {text: 'x'});
  assert.equal(r.result.delivery, 'receipt'); assert.equal(r.result.receipt.status, 'deliveryUnknown');
  assert.equal(device.calls.filter(c => c === 'composer/submit').length, 1);
});
test('task submit validates input before touching the device', async () => {
  const device = fakeDevice();
  assert.equal((await device.tools.call('taku_task_submit', {text: '  '})).error.code, 'INVALID_PARAMS');
  assert.equal((await device.tools.call('taku_task_submit', {text: 'x'.repeat(16001)})).error.code, 'REQUEST_TOO_LARGE');
  assert.equal((await device.tools.call('taku_task_submit', {text: 'x', requestId: 'nope'})).error.code, 'INVALID_PARAMS');
  assert.deepEqual(device.calls, []);
});
test('task cancel routes queued vs active', async () => {
  const device = fakeDevice({handlers: {cancelQueued: a => ({cancellationRequested: true, a}), interrupt: a => ({interrupted: true, a})}});
  assert.equal((await device.tools.call('taku_task_cancel', {threadId: THREAD, taskId: 'q1'})).result.cancellationRequested, true);
  assert.equal((await device.tools.call('taku_task_cancel', {threadId: THREAD, turnId: 't1'})).result.interrupted, true);
  assert.equal((await device.tools.call('taku_task_cancel', {threadId: THREAD})).error.code, 'INVALID_PARAMS');
});

// ---------- tools: workspaces ----------
test('workspace launch: background screen gets a preview URL', async () => {
  const device = fakeDevice({handlers: {'workspaces/launch': ({appId}) => ({launched: true, appId, threadId: THREAD, screen: {screenKey: 'w1', generation: GEN, displayId: 12}})}});
  const r = await device.tools.call('taku_workspace_launch', {appId: 'com.resy.android/.MainActivity'});
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.result.screen.preview.stream, 'http://127.0.0.1:1/v1/mirror/w1/stream');
});
test('workspace launch that reports display 0 is surfaced as a failure', async () => {
  const device = fakeDevice({handlers: {'workspaces/launch': () => ({launched: true, screen: {screenKey: 'w1', displayId: 0}})}});
  assert.equal((await device.tools.call('taku_workspace_launch', {appId: 'com.android.deskclock/.DeskClock'})).error.code, 'OPEN_LANDED_ON_MAIN');
});
test('workspace launch passes Taku policy refusals through verbatim', async () => {
  const device = fakeDevice({handlers: {'workspaces/launch': () => { throw new TakuError('APP_NOT_ALLOWED', 'Sensitive app'); }}});
  const r = await device.tools.call('taku_workspace_launch', {appId: 'com.chase.sig.android/.activity.HomeActivity'});
  assert.deepEqual([r.ok, r.error.code], [false, 'APP_NOT_ALLOWED']);
  assert.equal((await device.tools.call('taku_workspace_launch', {appId: 'com.x; rm -rf'})).error.code, 'INVALID_PARAMS');
});
test('workspaces list adds preview URLs only for agent displays', async () => {
  const device = fakeDevice({workspaces: {...policy(), screens: [{screenKey: 'w1', displayId: 12}, {screenKey: 'bad', displayId: 0}]}});
  const r = await device.tools.call('taku_workspaces_list', {});
  assert.ok(r.result.screens[0].preview); assert.equal(r.result.screens[1].preview, null);
});

// ---------- taku-mirror client ----------
function fakeMirror({displayId = 12, frames = [JPEG]} = {}) {
  const received = [];
  const server = net.createServer(socket => {
    let buffer = '';
    socket.on('data', chunk => {
      buffer += chunk;
      let line;
      while ((line = buffer.indexOf('\n')) >= 0) {
        const command = buffer.slice(0, line); buffer = buffer.slice(line + 1); received.push(command);
        const payload = command === 'status' ? Buffer.from(JSON.stringify({displayId, frameSequence: received.length, mirrorSocket: 'taku-mirror-w1'}))
          : command === 'frame' ? (frames.length > 1 ? frames.shift() : frames[0]) : Buffer.from('error: unsupported');
        const header = Buffer.alloc(4); header.writeUInt32BE(payload.length);
        socket.write(Buffer.concat([header, payload]));
      }
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({server, received, endpoint: {host: '127.0.0.1', port: server.address().port}})));
}
test('mirror socket path matches VirtualDisplayHost slots', () => {
  assert.equal(socketPath(), '/data/local/agentos/runtime/sockets/taku-mirror');
  assert.equal(socketPath('w1'), '/data/local/agentos/runtime/sockets/taku-mirror-w1');
  assert.throws(() => socketPath('../x'), {code: 'INVALID_SCREEN_KEY'});
  assert.throws(() => requireAgentDisplay({displayId: 0}), {code: 'DISPLAY_0_REFUSED'});
});
test('mirror client: status then JPEG frame, read-only commands only', async t => {
  const mirror = await fakeMirror();
  t.after(() => mirror.server.close());
  const client = new MirrorClient({screenKey: 'w1', endpoint: mirror.endpoint});
  assert.deepEqual(await client.frame(), JPEG);
  assert.equal(client.displayId, 12);
  await assert.rejects(client.request('tap 10 10'), {code: 'MIRROR_COMMAND_REFUSED'});
  await assert.rejects(client.request('stop ' + GEN), {code: 'MIRROR_COMMAND_REFUSED'});
  await client.close();
  assert.deepEqual(mirror.received, ['status', 'frame']);
});
test('mirror client falls back to the abstract socket when the filesystem one is closed (emulator 1.4.4 regression)', async t => {
  // Taku OS 1.4.4 emulator builds expose @taku-mirror-<key>; hardened builds use the filesystem path.
  // adb forward always succeeds; a missing or forbidden target shows up as a connection closed with no bytes.
  const mirror = await fakeMirror();
  const dead = net.createServer(socket => socket.destroy());
  await new Promise(resolve => dead.listen(0, '127.0.0.1', resolve));
  t.after(() => { mirror.server.close(); dead.close(); });
  const ports = {'localfilesystem:/data/local/agentos/runtime/sockets/taku-mirror-w1': dead.address().port, 'localabstract:taku-mirror-w1': mirror.endpoint.port};
  const forwards = [];
  const run = async (command, args) => {
    if (args.includes('--remove')) return {stdout: ''};
    forwards.push(args.at(-1));
    return {stdout: String(ports[args.at(-1)]) + '\n'};
  };
  const client = new MirrorClient({screenKey: 'w1', serial: 'emulator-5582', run});
  assert.deepEqual(await client.frame(), JPEG);
  assert.deepEqual(forwards, ['localfilesystem:/data/local/agentos/runtime/sockets/taku-mirror-w1', 'localabstract:taku-mirror-w1']);
  assert.deepEqual(await client.frame(), JPEG);
  assert.equal(forwards.length, 2, 'a working target is pinned, not re-probed');
  await client.close();
  assert.deepEqual(mirror.received, ['status', 'frame', 'frame']);
});
test('mirror client reports MIRROR_UNAVAILABLE when neither socket answers', async t => {
  const dead = net.createServer(socket => socket.destroy());
  await new Promise(resolve => dead.listen(0, '127.0.0.1', resolve));
  t.after(() => dead.close());
  const run = async (command, args) => ({stdout: args.includes('--remove') ? '' : String(dead.address().port)});
  const client = new MirrorClient({screenKey: 'w1', serial: 'emulator-5582', run});
  await assert.rejects(client.status(), {code: 'MIRROR_UNAVAILABLE'});
  await client.close();
});
test('mirror client refuses a slot that reports display 0', async t => {
  const mirror = await fakeMirror({displayId: 0});
  t.after(() => mirror.server.close());
  const client = new MirrorClient({screenKey: 'w1', endpoint: mirror.endpoint});
  await assert.rejects(client.frame(), {code: 'DISPLAY_0_REFUSED'});
  await client.close();
  assert.deepEqual(mirror.received, ['status']);
});
test('mirror client reports an empty frame as not ready, not a blank image', async t => {
  const mirror = await fakeMirror({frames: [Buffer.alloc(0)]});
  t.after(() => mirror.server.close());
  const client = new MirrorClient({screenKey: 'w1', endpoint: mirror.endpoint});
  await assert.rejects(client.frame(), {code: 'NO_FRAME_YET'});
  await client.close();
});
test('mirror client forwards through adb with an explicit serial', async () => {
  const seen = [];
  const client = new MirrorClient({screenKey: 'w1', serial: 'emulator-5554', run: async (cmd, args) => { seen.push(args); return {stdout: '41234\n'}; }});
  assert.deepEqual(await client.open(), {host: '127.0.0.1', port: 41234});
  await client.close();
  assert.deepEqual(seen, [['-s', 'emulator-5554', 'forward', 'tcp:0', 'localfilesystem:/data/local/agentos/runtime/sockets/taku-mirror-w1'], ['-s', 'emulator-5554', 'forward', '--remove', 'tcp:41234']]);
  await assert.rejects(new MirrorClient({serial: ''}).open(), {code: 'DEVICE_REQUIRED'});
});

// ---------- preview server ----------
async function startPreview(t, options = {}) {
  const mirror = await fakeMirror();
  // Explicit token so an exported TAKU_MIRROR_TOKEN in the caller's shell cannot change the result.
  const preview = createPreviewServer({clientFactory: key => new MirrorClient({screenKey: key, endpoint: mirror.endpoint}), fps: 10, token: '', ...options});
  await new Promise(resolve => preview.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await preview.close(); mirror.server.close(); });
  return {preview, mirror, base: `http://127.0.0.1:${preview.server.address().port}`};
}
test('preview: snapshot, status and MJPEG stream', async t => {
  const {base} = await startPreview(t);
  const snap = await fetch(`${base}/v1/mirror/w1/frame.jpg`);
  assert.equal(snap.headers.get('content-type'), 'image/jpeg');
  assert.deepEqual(Buffer.from(await snap.arrayBuffer()), JPEG);
  assert.equal((await (await fetch(`${base}/v1/mirror/w1/status`)).json()).result.displayId, 12);
  const part = await new Promise((resolve, reject) => {
    http.get(`${base}/v1/mirror/w1/stream`, response => {
      assert.match(response.headers['content-type'], /^multipart\/x-mixed-replace; boundary=/);
      let data = Buffer.alloc(0);
      response.on('data', chunk => { data = Buffer.concat([data, chunk]); if (data.includes(Buffer.from([0xff, 0xd9]))) { response.destroy(); resolve(data); } });
    }).on('error', reject);
  });
  assert.ok(part.includes(JPEG)); assert.match(part.toString('latin1'), /Content-Type: image\/jpeg/);
  assert.equal((await fetch(`${base}/v1/mirror/..%2Fx/frame.jpg`)).status, 400);
  assert.equal((await fetch(`${base}/v1/mirror/w1/input`)).status, 404);
  assert.equal((await fetch(`${base}/v1/mirror/BAD/frame.jpg`)).status, 400);
});
test('preview: WebSocket sends binary JPEG frames', async t => {
  const {base} = await startPreview(t);
  const port = new URL(base).port;
  const key = randomBytes(16).toString('base64');
  const frame = await new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => socket.write(`GET /v1/mirror/w1/ws HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`));
    let data = Buffer.alloc(0);
    socket.on('data', chunk => {
      data = Buffer.concat([data, chunk]);
      const end = data.indexOf('\r\n\r\n');
      if (end < 0) return;
      const head = data.subarray(0, end).toString();
      assert.match(head, /^HTTP\/1\.1 101/); assert.ok(head.includes(`Sec-WebSocket-Accept: ${wsAccept(key)}`));
      const body = data.subarray(end + 4);
      if (body.length >= 2 && body.length >= 2 + (body[1] & 0x7f)) { socket.destroy(); resolve(body); }
    });
    socket.on('error', reject);
  });
  assert.equal(frame[0], 0x82, 'FIN + binary opcode');
  assert.deepEqual(frame.subarray(2, 2 + frame[1]), JPEG);
});
test('preview: non-loopback needs a token; tool calls always need one', async t => {
  assert.throws(() => createPreviewServer({host: '0.0.0.0', token: ''}), {code: 'TOKEN_REQUIRED'});
  const device = fakeDevice();
  const open = await startPreview(t, {tools: device.tools, token: ''});
  const anon = await fetch(`${open.base}/v1/tools/taku_methods_list`, {method: 'POST', headers: {'content-type': 'application/json'}, body: '{}'});
  assert.equal(anon.status, 401);
  const token = randomBytes(12).toString('hex');
  const locked = await startPreview(t, {tools: device.tools, token});
  assert.equal((await fetch(`${locked.base}/v1/mirror/w1/frame.jpg`)).status, 401);
  const listed = await (await fetch(`${locked.base}/v1/tools`, {headers: {authorization: `Bearer ${token}`}})).json();
  assert.ok(listed.result.some(t => t.name === 'taku_task_submit'));
  const called = await (await fetch(`${locked.base}/v1/tools/taku_methods_list`, {method: 'POST', headers: {authorization: `Bearer ${token}`, 'content-type': 'application/json'}, body: '{}'})).json();
  assert.equal(called.result.length, 12);
});

// ---------- z0live inbox ----------
test('inbox: executes only live, declared actions and reports every result', async () => {
  const device = fakeDevice();
  const posted = []; const dir = await mkdtemp(join(tmpdir(), 'z0bridge-'));
  const pages = [{messages: [
    {id: 1, say: 'hi', action: null, params: {}, session_id: 's1'},
    {id: 2, say: '', action: 'taku_methods_list', params: {silent: true, suppressed: 'historical'}, session_id: 's1'},
    {id: 3, say: '', action: 'shell_exec', params: {}, session_id: 's1'},
    {id: 4, say: '', action: 'taku_methods_list', params: {}, session_id: null},
    {id: 5, say: '', action: 'taku_methods_list', params: {call_id: 'c5'}, session_id: 's1'},
    {id: 6, say: '', action: 'taku_task_submit', params: {text: ' '}, session_id: 's1'},
  ], after: 6, has_more: false}];
  const fetchImpl = async (url, init = {}) => {
    assert.equal(init.headers.authorization, 'Bearer test-token');
    if (url.includes('/v1/inbox')) return {ok: true, json: async () => pages.shift() ?? {messages: [], after: 6, has_more: false}};
    posted.push(...JSON.parse(init.body)); return {ok: true, json: async () => ({ok: true})};
  };
  const inbox = new InboxBridge({baseUrl: 'https://broker.example.invalid:8791', token: 'test-token', tools: device.tools, cursorFile: join(dir, 'cursor'), fetchImpl});
  assert.deepEqual(await inbox.poll(), {executed: 2, hasMore: false});
  assert.equal(inbox.after, 6);
  assert.equal(await readFile(join(dir, 'cursor'), 'utf8'), '6');
  assert.deepEqual(posted.map(e => [e.type, e.data.name, e.data.call_id, e.data.success]), [['tool_result', 'taku_methods_list', 'c5', true], ['tool_result', 'taku_task_submit', 'inbox-6', false]]);
  assert.equal(posted[1].data.result.error.code, 'INVALID_PARAMS');
  assert.ok(posted.every(e => e.session_id === 's1' && e.data.event_id.startsWith('taku-bridge-')));
  await rm(dir, {recursive: true});
  assert.throws(() => new InboxBridge({baseUrl: 'https://x', token: '', tools: device.tools}), /Z0LIVE_TOKEN/);
});

// ---------- CLI + Python adapter ----------
test('CLI lists tools without a device', async () => {
  const {stdout} = await run(process.execPath, [new URL('adapters/z0live-bridge/index.mjs', root).pathname, 'tools']);
  const names = JSON.parse(stdout).map(t => t.name);
  assert.ok(names.includes('taku_audio_session_open') && names.includes('taku_mirror_url'));
});
test('Python adapter suite', async () => {
  const {stdout, stderr} = await run('python3', ['-B', new URL('tests/z0live-bridge-python.test.py', root).pathname]);
  assert.match(stdout + stderr, /OK/);
});
