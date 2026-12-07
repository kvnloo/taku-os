// SPDX-License-Identifier: Apache-2.0
// z0live broker side: follow GET /v1/inbox and execute only actions this bridge declares,
// then report each outcome (success or failure) as a `tool_result` via POST /v1/events.
// Contract (z0live docs/API.md): ids are monotonic; silent/historical rows advance the cursor
// but never execute; unsupported actions must not execute; results are observability records.
import {readFile, writeFile, rename} from 'node:fs/promises';

export class InboxBridge {
  /**
   * @param {{baseUrl:string, token:string, tools:{call(name,args):Promise<object>, tools:Map},
   *          cursorFile?:string, fetchImpl?:typeof fetch, log?:(line:string)=>void}} options
   */
  constructor({baseUrl, token, tools, cursorFile, fetchImpl = globalThis.fetch, log = () => {}}) {
    if (!baseUrl || !/^https?:\/\/[^/]+/.test(baseUrl)) throw new Error('Z0LIVE_BASE_URL must be an http(s) URL');
    if (!token) throw new Error('Z0LIVE_TOKEN is required (paired device token; never logged)');
    this.base = baseUrl.replace(/\/+$/, ''); this.token = token; this.tools = tools;
    this.cursorFile = cursorFile; this.fetch = fetchImpl; this.log = log; this.after = 0; this.stopped = false;
  }
  headers(json) { return {authorization: `Bearer ${this.token}`, ...(json ? {'content-type': 'application/json'} : {})}; }
  async loadCursor() {
    if (!this.cursorFile) return this.after;
    try { const n = Number.parseInt(await readFile(this.cursorFile, 'utf8'), 10); if (Number.isInteger(n) && n >= 0) this.after = n; } catch {}
    return this.after;
  }
  async saveCursor() {
    if (!this.cursorFile) return;
    await writeFile(this.cursorFile + '.tmp', String(this.after), {mode: 0o600}); await rename(this.cursorFile + '.tmp', this.cursorFile);
  }
  /** One page. Returns the number of executed actions. */
  async poll() {
    const response = await this.fetch(`${this.base}/v1/inbox?after=${this.after}`, {headers: this.headers(false)});
    if (!response.ok) throw new Error(`inbox HTTP ${response.status}`);
    const page = await response.json();
    if (!page || !Array.isArray(page.messages) || !Number.isInteger(page.after)) throw new Error('inbox returned an unexpected shape');
    let executed = 0;
    for (const message of page.messages) {
      if (!Number.isInteger(message?.id) || message.id <= this.after) continue;
      if (this.shouldExecute(message)) { await this.execute(message); executed++; }
      this.after = message.id; await this.saveCursor();
    }
    if (page.after > this.after) { this.after = page.after; await this.saveCursor(); }
    return {executed, hasMore: page.has_more === true};
  }
  shouldExecute(message) {
    if (typeof message.action !== 'string' || !message.action) return false; // speech only
    const params = message.params && typeof message.params === 'object' ? message.params : {};
    if (params.silent === true || params.suppressed) return false;            // historical/superseded
    if (typeof message.session_id !== 'string' || !message.session_id) return false; // broadcasts never act
    return this.tools.tools.has(message.action);                              // undeclared: never run
  }
  async execute(message) {
    const params = {...message.params}; delete params.turn_id; delete params.call_id; delete params.source;
    const callId = typeof message.params.call_id === 'string' ? message.params.call_id : `inbox-${message.id}`;
    const outcome = await this.tools.call(message.action, params);
    this.log(`inbox #${message.id} ${message.action} -> ${outcome.ok ? 'ok' : outcome.error.code}`);
    await this.report(message.session_id, message.action, callId, outcome, message.id);
    return outcome;
  }
  async report(sessionId, name, callId, outcome, id) {
    const event = {session_id: sessionId, ts: Date.now() / 1000, type: 'tool_result', text: '',
      data: {event_id: `taku-bridge-${id}`, name, call_id: callId, success: outcome.ok, result: outcome.ok ? outcome.result : {error: outcome.error}}};
    const response = await this.fetch(`${this.base}/v1/events`, {method: 'POST', headers: this.headers(true), body: JSON.stringify([event])});
    if (!response.ok) throw new Error(`events HTTP ${response.status}`);
  }
  async run({intervalMs = 1500} = {}) {
    await this.loadCursor();
    while (!this.stopped) {
      try { const {hasMore} = await this.poll(); if (hasMore) continue; }
      catch (error) { this.log(`inbox: ${error.message}`); }
      await new Promise(resolve => setTimeout(resolve, intervalMs));
    }
  }
  stop() { this.stopped = true; }
}
