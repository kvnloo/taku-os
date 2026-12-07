// SPDX-License-Identifier: Apache-2.0
// Closed allowlist of Taku open-access provider methods the z0live bridge may call.
// Each call is one `content call` over an explicit adb serial; results are returned as the
// provider produced them (never synthesized) and failures keep their native code.
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {TakuError} from '../../core/protocol.mjs';

const execute = promisify(execFile);
export const OPEN_ACCESS_URI = 'content://org.agentos.assistant.open-access';
export const OPEN_ACCESS_METHODS = Object.freeze([
  'workspaces/list', 'workspaces/launch', 'workspaces/release',
  'composer/createThread', 'composer/write', 'composer/submit', 'composer/receipt',
  'thread/step', 'cancelQueued', 'interrupt',
]);
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";

/** Parse `content call` stdout: `Result: Bundle[{result=<json>}]` (other Bundle keys tolerated). */
export function parseContentCall(stdout) {
  const text = String(stdout ?? '').trim();
  if (/^Error while accessing provider/m.test(text) || /Could not find provider/.test(text)) {
    throw new TakuError('PROVIDER_UNAVAILABLE', 'Taku open-access provider is not installed on this device');
  }
  if (/SecurityException|Permission Denial/.test(text)) throw new TakuError('PERMISSION_DENIED', 'Provider refused this caller');
  const start = text.indexOf('result=');
  if (!text.startsWith('Result: Bundle[') || start < 0) throw new TakuError('INVALID_RESPONSE', 'Provider did not return a result Bundle');
  const body = text.slice(start + 'result='.length);
  // The JSON value is the longest prefix that parses; Bundle may close with `}]` or carry more keys.
  for (let end = body.length; end > 0; end--) {
    const ch = body[end - 1];
    if (ch !== '}' && ch !== ']') continue;
    try { return JSON.parse(body.slice(0, end)); } catch {}
  }
  throw new TakuError('INVALID_RESPONSE', 'Provider result is not JSON');
}

export class OpenAccessTransport {
  constructor({adb = process.env.ADB ?? 'adb', serial = process.env.TAKU_OS_SERIAL, timeoutMs = 15000, run} = {}) {
    if (!serial || !/^[A-Za-z0-9._:-]+$/.test(serial)) throw new TakuError('DEVICE_REQUIRED', 'Explicit --serial / TAKU_OS_SERIAL required');
    this.adb = adb; this.serial = serial; this.timeoutMs = timeoutMs;
    this.run = run ?? ((command, args) => execute(command, args, {timeout: this.timeoutMs, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8'}));
  }
  async call(method, args = {}) {
    if (!OPEN_ACCESS_METHODS.includes(method)) throw new TakuError('METHOD_NOT_ALLOWED', `Bridge does not expose ${method}`);
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new TakuError('INVALID_PARAMS', 'Arguments must be an object');
    const remote = `content call --uri ${OPEN_ACCESS_URI} --method ${quote(method)} --arg ${quote(JSON.stringify(args))}`;
    // `content` prints provider failures on stderr and may still exit 0, so both streams are parsed.
    const output = ({stdout = '', stderr = ''}) => `${stdout}`.trim() || `${stderr}`.trim();
    let reply;
    try { reply = await this.run(this.adb, ['-s', this.serial, 'shell', remote]); }
    catch (error) {
      if (error?.killed) throw new TakuError('TIMEOUT', 'Open-access call timed out', true);
      const text = output(error ?? {});
      if (text.startsWith('Result: Bundle[') || /accessing provider|Could not find provider|SecurityException|Permission Denial/.test(text)) return unwrap(parseContentCall(text));
      throw new TakuError('TRANSPORT_ERROR', 'adb transport failed; verify explicit device and authorization', true);
    }
    return unwrap(parseContentCall(output(reply)));
  }
}

/** Provider envelope {ok,result} | {ok:false,code|error}. Failures become TakuErrors with the native code. */
export function unwrap(envelope) {
  if (!envelope || typeof envelope !== 'object') throw new TakuError('INVALID_RESPONSE', 'Provider envelope is not an object');
  if (envelope.ok === true) return envelope.result ?? envelope;
  const error = envelope.error && typeof envelope.error === 'object' ? envelope.error : envelope;
  const code = typeof error.code === 'string' && error.code ? error.code : 'PROVIDER_ERROR';
  const message = typeof error.message === 'string' && error.message ? error.message : code;
  throw new TakuError(code, message, error.retryable === true);
}
