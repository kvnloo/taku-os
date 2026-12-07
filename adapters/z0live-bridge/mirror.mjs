// SPDX-License-Identifier: Apache-2.0
// Read-only client for a VirtualDisplayHost `taku-mirror[-<screenKey>]` socket.
// Wire format (system/display VirtualDisplayHost.serve): one command line in, then a 4-byte
// big-endian length and that many bytes out; failures are the text `error: <reason>`.
// The host accepts UID 0/1000/2000 only, so the host side reaches it through
// `adb forward tcp:0 localfilesystem:<socket>` (adbd runs as shell, UID 2000).
// Only `status` and `frame` are ever sent: this bridge never taps, types or stops a screen.
import net from 'node:net';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {TakuError} from '../../core/protocol.mjs';

const execute = promisify(execFile);
export const SOCKET_DIR = '/data/local/agentos/runtime/sockets';
const KEY = /^[a-z][a-z0-9-]{0,31}$/;
const READ_ONLY = new Set(['status', 'frame']);
const MAX_PAYLOAD = 16 * 1024 * 1024;

export function socketName(screenKey = 'default') {
  if (screenKey === 'default') return 'taku-mirror';
  if (typeof screenKey !== 'string' || !KEY.test(screenKey)) throw new TakuError('INVALID_SCREEN_KEY', 'Expected default or [a-z][a-z0-9-]{0,31}');
  return `taku-mirror-${screenKey}`;
}

export function socketPath(screenKey = 'default') {
  return `${SOCKET_DIR}/${socketName(screenKey)}`;
}

/** adb forward targets, in order: hardened builds use the filesystem socket, emulator 1.4.x the abstract one. */
export function forwardTargets(screenKey = 'default') {
  return [`localfilesystem:${socketPath(screenKey)}`, `localabstract:${socketName(screenKey)}`];
}

/** Display 0 is the person's screen; a mirror that reports it (or no id) is refused. */
export function requireAgentDisplay(status) {
  const id = status?.displayId;
  if (id === 0) throw new TakuError('DISPLAY_0_REFUSED', 'Mirror reports display 0; the bridge only streams agent displays');
  if (!Number.isInteger(id) || id < 1) throw new TakuError('DISPLAY_UNKNOWN', 'Mirror status has no agent displayId');
  return id;
}

function hostError(text) {
  const reason = text.replace(/^error:\s*/, '');
  const stopping = /stopping/i.test(reason);
  return new TakuError(stopping ? 'SCREEN_STOPPING' : 'MIRROR_ERROR', reason.slice(0, 200), false);
}

export class MirrorClient {
  constructor({screenKey = 'default', serial = process.env.TAKU_OS_SERIAL, adb = process.env.ADB ?? 'adb', endpoint, run, timeoutMs = 6000} = {}) {
    this.screenKey = screenKey; this.path = socketPath(screenKey);
    this.targets = forwardTargets(screenKey); this.target = 0; this.pinned = false;
    this.serial = serial; this.adb = adb; this.endpoint = endpoint; this.timeoutMs = timeoutMs;
    this.run = run ?? ((command, args) => execute(command, args, {timeout: 10000, encoding: 'utf8'}));
    this.queue = Promise.resolve(); this.socket = null; this.forwarded = null; this.displayId = null;
  }
  async open() {
    if (this.endpoint) return this.endpoint;
    if (!this.serial || !/^[A-Za-z0-9._:-]+$/.test(this.serial)) throw new TakuError('DEVICE_REQUIRED', 'Explicit --serial / TAKU_OS_SERIAL required');
    if (!this.forwarded) {
      let stdout;
      const target = this.targets[this.target];
      try { ({stdout} = await this.run(this.adb, ['-s', this.serial, 'forward', 'tcp:0', target])); }
      catch { throw new TakuError('MIRROR_UNAVAILABLE', `adb could not forward ${target}`, true); }
      const port = Number.parseInt(String(stdout).trim(), 10);
      if (!Number.isInteger(port) || port < 1) throw new TakuError('MIRROR_UNAVAILABLE', 'adb forward returned no port', true);
      this.forwarded = {host: '127.0.0.1', port};
    }
    return this.forwarded;
  }
  async close() {
    this.socket?.destroy(); this.socket = null;
    if (this.forwarded && !this.endpoint) {
      const {port} = this.forwarded; this.forwarded = null;
      await this.run(this.adb, ['-s', this.serial, 'forward', '--remove', `tcp:${port}`]).catch(() => {});
    }
  }
  async connect() {
    if (this.socket && !this.socket.destroyed) return this.socket;
    const {host, port} = await this.open();
    const socket = await new Promise((resolve, reject) => {
      const s = net.connect({host, port}, () => resolve(s));
      s.once('error', () => reject(new TakuError('MIRROR_UNAVAILABLE', 'Mirror socket refused the connection', true)));
    });
    socket.on('error', () => socket.destroy());
    this.socket = socket; this.buffer = Buffer.alloc(0); this.received = false;
    socket.on('data', chunk => { this.received = true; this.buffer = Buffer.concat([this.buffer, chunk]); this.pump?.(); });
    // The host closes idle connections after 10 s; the next request reconnects.
    socket.on('close', () => { if (this.socket === socket) this.socket = null; this.pump?.(true); });
    return socket;
  }
  request(command) {
    if (!READ_ONLY.has(command)) return Promise.reject(new TakuError('MIRROR_COMMAND_REFUSED', 'Bridge mirror is read-only'));
    const next = this.queue.then(() => this.exchange(command));
    this.queue = next.catch(() => {});
    return next;
  }
  async exchange(command) {
    try {
      const payload = await this.exchangeOnce(command);
      this.pinned = true;
      return payload;
    } catch (error) {
      // adbd accepts the forward even when it cannot reach the target; the device then closes the
      // connection before sending a byte. Until a target has answered once, try the next one.
      const unreached = error?.code === 'MIRROR_UNAVAILABLE' && error.unreached;
      if (this.endpoint || this.pinned || !unreached || this.target >= this.targets.length - 1) throw error;
      await this.close();
      this.target += 1;
      return this.exchange(command);
    }
  }
  async exchangeOnce(command) {
    const socket = await this.connect();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pump = null; socket.destroy(); reject(new TakuError('TIMEOUT', 'Mirror did not answer', true)); }, this.timeoutMs);
      this.pump = closed => {
        if (this.buffer.length >= 4) {
          const length = this.buffer.readUInt32BE(0);
          if (length > MAX_PAYLOAD) { clearTimeout(timer); this.pump = null; socket.destroy(); return reject(new TakuError('INVALID_RESPONSE', 'Mirror payload too large')); }
          if (this.buffer.length >= 4 + length) {
            const payload = this.buffer.subarray(4, 4 + length); this.buffer = this.buffer.subarray(4 + length);
            clearTimeout(timer); this.pump = null; return resolve(payload);
          }
        }
        if (closed) {
          clearTimeout(timer); this.pump = null; this.socket = null;
          const error = new TakuError('MIRROR_UNAVAILABLE', 'Mirror closed the connection', true);
          error.unreached = !this.received;
          reject(error);
        }
      };
      socket.write(command + '\n');
      this.pump();
    });
  }
  async status() {
    const payload = (await this.request('status')).toString('utf8');
    if (payload.startsWith('error:')) throw hostError(payload);
    let status;
    try { status = JSON.parse(payload); } catch { throw new TakuError('INVALID_RESPONSE', 'Mirror status is not JSON'); }
    this.displayId = requireAgentDisplay(status);
    return status;
  }
  /** One JPEG; the display identity is verified before the first frame and on every status read. */
  async frame() {
    if (this.displayId === null) await this.status();
    const payload = await this.request('frame');
    if (payload.length >= 2 && payload[0] === 0xff && payload[1] === 0xd8) return payload;
    const text = payload.toString('utf8');
    if (text.startsWith('error:')) throw hostError(text);
    if (!payload.length) throw new TakuError('NO_FRAME_YET', 'Screen has not rendered a frame yet', true);
    throw new TakuError('INVALID_RESPONSE', 'Mirror frame is not a JPEG');
  }
}
