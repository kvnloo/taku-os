// SPDX-License-Identifier: Apache-2.0
// z0live broker tools backed by the Taku Capability Facade, the system/assistant task queue,
// background workspaces (VirtualDisplayHost) and taku-mirror previews.
// Every tool returns {ok:true,result} or {ok:false,error:{code,message,retryable}}; nothing is
// synthesized when Taku cannot answer (agent-open-access: missing is not zero).
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {TakuError} from '../../core/protocol.mjs';
import {backgroundGuard, isAgentDisplay} from './guard.mjs';

const METHODS = JSON.parse(readFileSync(new URL('../../core/methods.json', import.meta.url), 'utf8'));
export const facadeToolName = method => 'taku_' + method.replaceAll('.', '_');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const APP_ID = /^[A-Za-z][A-Za-z0-9_.]*\/[A-Za-z0-9_.$]+$/;
const SCREEN_KEY = /^[a-z][a-z0-9-]{0,31}$/;
const MAX_TASK_TEXT = 16000;

const fail = error => ({ok: false, error: {code: error?.code ?? 'INTERNAL_ERROR', message: error instanceof TakuError ? error.message : 'Unexpected bridge failure', retryable: error?.retryable === true}});
const object = (value, name = 'arguments') => {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TakuError('INVALID_PARAMS', `${name} must be an object`);
  return value;
};
const text = (value, name, max) => {
  if (typeof value !== 'string' || !value.trim()) throw new TakuError('INVALID_PARAMS', `${name} must be non-empty text`);
  if (value.length > max) throw new TakuError('REQUEST_TOO_LARGE', `${name} exceeds ${max} characters`);
  return value;
};
const match = (value, pattern, name) => {
  if (typeof value !== 'string' || !pattern.test(value)) throw new TakuError('INVALID_PARAMS', `${name} is malformed`);
  return value;
};

/**
 * @param {{facade: {handle(request): Promise<object>}, openAccess: {call(method,args): Promise<any>},
 *          mirrorUrl?: (screenKey: string) => string|null}} deps
 */
export function createTools({facade, openAccess, mirrorUrl = () => null}) {
  const tools = new Map();
  const define = (name, description, mutates, parameters, run) => tools.set(name, {name, description, mutates, parameters, run});
  let sequence = 0;

  // 1. Capability Facade: one tool per registered method, forwarded verbatim through TakuFacade.
  for (const method of METHODS) {
    const audio = method.id.startsWith('audio.');
    define(facadeToolName(method.id), `Taku ${method.id} (${method.implementation}; ${method.status}).`, method.mutates === true,
      audio ? {type: 'object', additionalProperties: true} : {type: 'object', properties: {}, additionalProperties: false},
      async args => {
        const response = await facade.handle({protocol: 'taku/0.1', type: 'request', id: `z0live-${++sequence}`, method: method.id, params: object(args)});
        if (!response.ok) throw Object.assign(new TakuError(response.error.code, response.error.message, response.error.retryable), {});
        return response.result;
      });
  }

  // 2. Guard: screen-owner verdict + workspace policy. Read-only; never touches display 0.
  const guard = async ({personApp, package: pkg} = {}) => {
    let displays, displaysError, workspaces, workspacesError;
    const status = await facade.handle({protocol: 'taku/0.1', type: 'request', id: `z0live-${++sequence}`, method: 'displays.status', params: {}});
    if (status.ok) displays = status.result; else displaysError = status.error;
    try { workspaces = await openAccess.call('workspaces/list', {}); } catch (error) { workspacesError = {code: error.code ?? 'ERROR'}; }
    return backgroundGuard(displays, workspaces, {displaysError, workspacesError, personApp, package: pkg});
  };
  define('taku_background_guard', 'Would background work leave display 0 alone? Returns act|wait|unknown with the reason.', false,
    {type: 'object', properties: {personApp: {type: 'string'}, package: {type: 'string'}}, additionalProperties: false},
    async args => guard(object(args)));

  // 3. Task queue (system/assistant composer): one voiced request -> one Taku task on a fresh thread.
  define('taku_task_submit', 'Queue a voiced phone task for the Taku agent. Apps run on background screens; display 0 is never used.', true,
    {type: 'object', required: ['text'], properties: {text: {type: 'string', maxLength: MAX_TASK_TEXT}, requestId: {type: 'string'}}, additionalProperties: false},
    async args => {
      const {text: raw, requestId = randomUUID()} = object(args);
      const body = text(raw, 'text', MAX_TASK_TEXT); match(requestId, UUID, 'requestId');
      const verdict = await guard({});
      if (verdict.verdict !== 'act') throw new TakuError(verdict.verdict === 'wait' ? 'DISPLAY_0_GUARDED' : 'BACKGROUND_UNPROVEN', verdict.why, verdict.verdict === 'unknown');
      const thread = await openAccess.call('composer/createThread', {});
      // Taku 1.4.x returns the Codex app-server shape {thread:{id}}; older builds returned {threadId}.
      const threadId = match(thread?.threadId ?? thread?.thread?.id, UUID, 'createThread.threadId');
      const draft = await openAccess.call('composer/write', {threadId, revision: typeof thread.revision === 'string' ? thread.revision : '', text: body});
      const revision = typeof draft?.revision === 'string' ? draft.revision : null;
      if (revision === null) throw new TakuError('INVALID_RESPONSE', 'composer/write returned no revision');
      let submitted;
      try { submitted = await openAccess.call('composer/submit', {threadId, revision, requestId, action: 'sendMessage', attachmentIds: [], pluginIds: []}); }
      catch (error) {
        // A lost reply is not a failure we may paper over: read the receipt and report it as-is.
        if (error.code !== 'TIMEOUT' && error.code !== 'TRANSPORT_ERROR') throw error;
        const receipt = await openAccess.call('composer/receipt', {threadId, requestId});
        return {threadId, requestId, receipt, guard: verdict.why, delivery: 'receipt'};
      }
      return {threadId, requestId, submitted, guard: verdict.why, delivery: 'reply'};
    });
  define('taku_task_receipt', 'Read the durable receipt for a submitted task.', false,
    {type: 'object', required: ['threadId', 'requestId'], properties: {threadId: {type: 'string'}, requestId: {type: 'string'}}, additionalProperties: false},
    async args => { const a = object(args); return openAccess.call('composer/receipt', {threadId: match(a.threadId, UUID, 'threadId'), requestId: match(a.requestId, UUID, 'requestId')}); });
  define('taku_task_step', 'Current step of a Taku task thread.', false,
    {type: 'object', required: ['threadId'], properties: {threadId: {type: 'string'}}, additionalProperties: false},
    async args => openAccess.call('thread/step', {threadId: match(object(args).threadId, UUID, 'threadId')}));
  define('taku_task_cancel', 'Cancel a queued task, or interrupt the active turn when turnId is given.', true,
    {type: 'object', required: ['threadId'], properties: {threadId: {type: 'string'}, taskId: {type: 'string'}, turnId: {type: 'string'}}, additionalProperties: false},
    async args => {
      const a = object(args); const threadId = match(a.threadId, UUID, 'threadId');
      if (typeof a.turnId === 'string' && a.turnId) return openAccess.call('interrupt', {threadId, turnId: a.turnId.slice(0, 200)});
      if (typeof a.taskId === 'string' && a.taskId) return openAccess.call('cancelQueued', {threadId, taskId: a.taskId.slice(0, 200)});
      throw new TakuError('INVALID_PARAMS', 'Provide taskId (queued) or turnId (active)');
    });

  // 4. Background workspaces (VirtualDisplayHost screens) + taku-mirror preview URLs.
  const withPreview = screen => {
    if (!screen || typeof screen !== 'object') return screen;
    const key = typeof screen.screenKey === 'string' && SCREEN_KEY.test(screen.screenKey) ? screen.screenKey : null;
    return {...screen, preview: key && isAgentDisplay(screen.displayId) ? mirrorUrl(key) : null};
  };
  define('taku_workspaces_list', 'Background screens, their apps and live preview URLs.', false,
    {type: 'object', properties: {threadId: {type: 'string'}}, additionalProperties: false},
    async args => {
      const a = object(args); const params = a.threadId ? {threadId: match(a.threadId, UUID, 'threadId')} : {};
      const listed = await openAccess.call('workspaces/list', params);
      return {...listed, screens: Array.isArray(listed?.screens) ? listed.screens.map(withPreview) : listed?.screens};
    });
  define('taku_workspace_launch', 'Open an app on a new background screen (never display 0).', true,
    {type: 'object', required: ['appId'], properties: {appId: {type: 'string'}}, additionalProperties: false},
    async args => {
      const appId = match(object(args).appId, APP_ID, 'appId');
      const verdict = await guard({package: appId.split('/')[0]});
      if (verdict.verdict !== 'act') throw new TakuError(verdict.verdict === 'wait' ? 'DISPLAY_0_GUARDED' : 'BACKGROUND_UNPROVEN', verdict.why, verdict.verdict === 'unknown');
      const launched = await openAccess.call('workspaces/launch', {appId});
      const screen = launched?.screen;
      if (screen && screen.displayId === 0) throw new TakuError('OPEN_LANDED_ON_MAIN', 'Taku reported display 0 for a background launch');
      return {...launched, screen: withPreview(screen)};
    });
  define('taku_workspace_release', 'Release one exact background screen lease.', true,
    {type: 'object', required: ['threadId', 'screenKey', 'generation'], properties: {threadId: {type: 'string'}, screenKey: {type: 'string'}, generation: {type: 'string'}, allocationId: {type: 'string'}}, additionalProperties: false},
    async args => {
      const a = object(args);
      const lease = {threadId: match(a.threadId, UUID, 'threadId'), screenKey: match(a.screenKey, SCREEN_KEY, 'screenKey'), generation: match(a.generation, UUID, 'generation')};
      if (a.allocationId !== undefined) lease.allocationId = match(a.allocationId, /^[A-Za-z0-9-]{1,64}$/, 'allocationId');
      return openAccess.call('workspaces/release', lease);
    });
  define('taku_mirror_url', 'Preview stream URLs for one background screen (MJPEG, WebSocket, snapshot).', false,
    {type: 'object', required: ['screenKey'], properties: {screenKey: {type: 'string'}}, additionalProperties: false},
    async args => {
      const key = object(args).screenKey;
      if (key !== 'default') match(key, SCREEN_KEY, 'screenKey');
      const url = mirrorUrl(key);
      if (!url) throw new TakuError('MIRROR_SERVER_OFF', 'Start the bridge with --mirror-port to serve previews');
      return url;
    });

  return {
    tools,
    /** JSON tool declarations for a z0live client. */
    declarations: () => [...tools.values()].map(({name, description, mutates, parameters}) => ({type: 'function', name, description, parameters, mutates})),
    async call(name, args) {
      const tool = tools.get(name);
      if (!tool) return fail(new TakuError('TOOL_NOT_FOUND', `Unknown tool ${String(name).slice(0, 80)}`));
      try { return {ok: true, result: await tool.run(args)}; } catch (error) { return fail(error); }
    },
  };
}
