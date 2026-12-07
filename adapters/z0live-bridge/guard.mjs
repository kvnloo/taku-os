// SPDX-License-Identifier: Apache-2.0
// Background-execution guard. Reuses the screen-owner extension's verdict so the bridge and
// any other caller agree on who owns display 0, then adds the workspace policy check that
// decides whether the Taku broker can place work on a VirtualDisplayHost screen at all.
import {decide} from '../../examples/extensions/screen-owner/index.mjs';

/**
 * @param {object} displays  displays.status result (or undefined on error)
 * @param {object} workspaces workspaces/list result (or undefined on error)
 * @param {{displaysError?:object, workspacesError?:object, personApp?:string, package?:string}} context
 * @returns {{verdict:'act'|'wait'|'unknown', displayId:number|null, why:string, screenOwner:object}}
 */
export function backgroundGuard(displays, workspaces, context = {}) {
  const owner = decide(displays, {personApp: context.personApp, package: context.package}, context.displaysError);
  const result = (verdict, why, displayId = null) => ({verdict, displayId, why, screenOwner: owner});
  // Unknown display state is never treated as permission.
  if (owner.verdict === 'unknown') return result('unknown', owner.why);
  if (context.workspacesError) return result('unknown', `Cannot read background workspaces: ${context.workspacesError.code ?? 'ERROR'}`);
  const policy = workspaces?.policy;
  if (!policy || typeof policy !== 'object') return result('unknown', 'workspaces/list returned no policy; background placement is unproven.');
  if (policy.allowBackground === false) return result('wait', 'Background work is switched off in Taku BScreen; the task would need display 0.');
  // screen-owner's hard wait: the app is already in front of the person on display 0.
  if (owner.verdict === 'wait' && context.package && context.personApp === context.package) return result('wait', owner.why, 0);
  if (owner.verdict === 'act') return result('act', owner.why, owner.displayId);
  // screen-owner's soft wait ("create an agent display first") is exactly what the Taku broker
  // does on request, as long as the background policy has room for another screen.
  const screens = Array.isArray(workspaces?.screens) ? workspaces.screens : [];
  const active = screens.filter(screen => Number.isInteger(screen?.displayId) && screen.displayId > 0 && !screen.stopping);
  if (Number.isInteger(policy.maxActiveScreens) && active.length >= policy.maxActiveScreens) {
    return result('wait', `All ${policy.maxActiveScreens} background screens are busy; release one first.`);
  }
  // No agent display yet: the Taku broker allocates one per request (request_apps). Display 0 stays untouched.
  return result('act', `Display 0 stays with the person; Taku allocates a background screen on request (${active.length} active).`, null);
}

/** A display the bridge may observe or report: positive integer only. */
export function isAgentDisplay(id) { return Number.isInteger(id) && id > 0; }
