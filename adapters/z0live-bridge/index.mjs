#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// z0live <-> Taku OS bridge.
//   node adapters/z0live-bridge/index.mjs tools
//   node adapters/z0live-bridge/index.mjs call <tool> ['{"json":"args"}'] --serial SERIAL
//   node adapters/z0live-bridge/index.mjs serve --serial SERIAL [--port 8797] [--host 127.0.0.1] [--fps 4] [--inbox]
// Secrets come only from the environment (TAKU_MIRROR_TOKEN, Z0LIVE_TOKEN) and are never printed.
import {parseArgs} from 'node:util';
import {fileURLToPath} from 'node:url';
import {TakuFacade} from '../../core/facade.mjs';
import {AndroidShell} from '../android-shell.mjs';
import {OpenAccessTransport} from './open-access.mjs';
import {createTools} from './tools.mjs';
import {createPreviewServer} from './preview-server.mjs';
import {InboxBridge} from './inbox.mjs';

export function buildBridge({serial, adb, previewBase = null, previewUrls = null} = {}) {
  let shell = null, openAccess = null;
  // Device transports are created lazily so metadata tools work without a phone.
  const lazyShell = {call: (method, params) => (shell ??= new AndroidShell({serial, adb})).call(method, params)};
  const lazyOpen = {call: (method, args) => (openAccess ??= new OpenAccessTransport({serial, adb})).call(method, args)};
  const facade = new TakuFacade(serial ? lazyShell : undefined);
  const tools = createTools({facade, openAccess: lazyOpen, mirrorUrl: key => (previewBase && previewUrls ? previewUrls(previewBase, key) : null)});
  return {tools, close: () => shell?.close()};
}

async function main(argv) {
  const {values, positionals} = parseArgs({args: argv, allowPositionals: true, options: {
    serial: {type: 'string', default: process.env.TAKU_OS_SERIAL}, port: {type: 'string', default: '8797'},
    host: {type: 'string', default: '127.0.0.1'}, fps: {type: 'string', default: '4'}, inbox: {type: 'boolean', default: false},
    'public-url': {type: 'string'}, 'cursor-file': {type: 'string'},
  }});
  const [command = 'tools', ...rest] = positionals;
  if (command === 'tools') {
    const {tools} = buildBridge({});
    process.stdout.write(JSON.stringify(tools.declarations(), null, 2) + '\n');
    return 0;
  }
  if (command === 'call') {
    const [name, raw = '{}'] = rest;
    let args; try { args = JSON.parse(raw); } catch { process.stdout.write(JSON.stringify({ok: false, error: {code: 'INVALID_PARAMS', message: 'Arguments are not JSON', retryable: false}}) + '\n'); return 2; }
    const bridge = buildBridge({serial: values.serial});
    const outcome = await bridge.tools.call(name, args);
    bridge.close();
    process.stdout.write(JSON.stringify(outcome, null, 2) + '\n');
    return outcome.ok ? 0 : 1;
  }
  if (command === 'serve') {
    const port = Number.parseInt(values.port, 10);
    const base = values['public-url'] ?? `http://${values.host.includes(':') ? `[${values.host}]` : values.host}:${port}`;
    let preview;
    const bridge = buildBridge({serial: values.serial, previewBase: base, previewUrls: (b, k) => preview.urls(b, k)});
    preview = createPreviewServer({serial: values.serial, host: values.host, fps: Number(values.fps), tools: bridge.tools});
    await new Promise((resolve, reject) => { preview.server.once('error', reject); preview.server.listen(port, values.host, resolve); });
    const log = line => process.stderr.write(`[z0live-bridge] ${line}\n`);
    log(`preview + tools on ${base} (serial ${values.serial ?? 'none'})`);
    let inbox = null;
    if (values.inbox) {
      inbox = new InboxBridge({baseUrl: process.env.Z0LIVE_BASE_URL, token: process.env.Z0LIVE_TOKEN, tools: bridge.tools, cursorFile: values['cursor-file'], log});
      inbox.run().catch(error => log(`inbox stopped: ${error.message}`));
      log('following z0live /v1/inbox');
    }
    const stop = async () => { inbox?.stop(); await preview.close(); bridge.close(); process.exit(0); };
    process.once('SIGINT', stop); process.once('SIGTERM', stop);
    return null;
  }
  process.stderr.write('usage: index.mjs tools | call <tool> [json] --serial S | serve --serial S [--port N] [--inbox]\n');
  return 2;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).then(code => { if (code !== null) process.exitCode = code; }, error => { process.stderr.write(`z0live-bridge: ${error.message}\n`); process.exitCode = 1; });
}
