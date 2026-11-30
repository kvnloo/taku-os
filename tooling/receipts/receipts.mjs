// SPDX-License-Identifier: Apache-2.0
// Capability receipts: a statement says what must be observed; this checker runs it against a
// live adb serial and writes a receipt; `verify` re-judges a receipt from its raw outputs.
// The capability code never decides. Lines tagged `// defense:<name>` are the guards that
// tests/receipts.test.mjs proves necessary (tooling/receipts/prove-can-fail.mjs deletes each one).
import {createHash} from 'node:crypto';
import {readFileSync, writeFileSync, mkdirSync, existsSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

export const SCHEMA = 'taku-receipt/1';
export const STATEMENT_SCHEMA = 'taku-receipt-statement/1';
const SELF = fileURLToPath(import.meta.url);
const DEFAULT_ROOT = resolve(dirname(SELF), '../..');
const sha256 = data => createHash('sha256').update(data).digest('hex');
export const fileShaOfText = text => sha256(text);
export const CHECKER_SHA256 = sha256(readFileSync(SELF));
const PROPS = ['ro.product.model', 'ro.build.version.release', 'ro.build.version.sdk', 'ro.product.cpu.abi',
  'ro.build.type', 'ro.build.fingerprint', 'ro.kernel.qemu', 'ro.boot.qemu', 'ro.hardware'];
const IDENTITY_CMD = `for p in ${PROPS.join(' ')}; do echo "$p=$(getprop $p)"; done`;

// ---- device identity and tier (read by the checker, never by the capability) ----
export function parseIdentity(stdout) {
  const props = {};
  for (const line of stdout.split('\n')) { const i = line.indexOf('='); if (i > 0) props[line.slice(0, i)] = line.slice(i + 1).trim(); }
  return props;
}
export const deviceSummary = props => ({
  model: props['ro.product.model'] ?? '', release: props['ro.build.version.release'] ?? '', sdk: props['ro.build.version.sdk'] ?? '',
  abi: props['ro.product.cpu.abi'] ?? '', build_type: props['ro.build.type'] ?? '', fingerprint: props['ro.build.fingerprint'] ?? '',
  qemu: props['ro.kernel.qemu'] ?? '', boot_qemu: props['ro.boot.qemu'] ?? '', hardware: props['ro.hardware'] ?? ''
});
export function emulatorReason(d) {
  if (d.qemu === '1' || d.boot_qemu === '1') return 'ro.kernel.qemu/ro.boot.qemu is 1';
  if (/^(ranchu|goldfish)$/i.test(d.hardware)) return `ro.hardware is ${d.hardware}`;
  if (/(^|\/)(generic|sdk_|emu)|emulator|ranchu|goldfish|vbox/i.test(d.fingerprint)) return 'fingerprint names an emulator build';
  if (/^sdk_|emulator|android sdk built/i.test(d.model)) return 'model names an emulator';
  return null;
}
export const tierOf = d => (emulatorReason(d) ? 'emulator' : 'device');

// ---- the statement is judged here, on raw output only ----
const norm = v => (v === undefined || v === null || typeof v === 'object' && !Array.isArray(v) ? undefined : Array.isArray(v) ? v.join(' ') : String(v));
function observe(ref, outputs) {
  const o = outputs[ref.command];
  if (!o || o.exit_code !== 0) return undefined;
  const text = o.stdout.trim();
  if (ref.json === undefined) return text;
  try { let v = JSON.parse(text); for (const k of ref.json.split('.')) v = v == null ? undefined : v[k]; return norm(v); } catch { return undefined; }
}
export function evaluate(statement, outputs) {
  const results = (statement.assert ?? []).map((a, n) => {
    const id = a.id ?? `a${n}`;
    const l = observe(a.left, outputs);
    const r = a.right ? observe(a.right, outputs) : a.value;
    if (l === undefined || l === '' || r === undefined || r === '') return {id, pass: false, left: l ?? null, right: r ?? null, why: 'empty observation'}; // defense:empty-output
    const pass = a.op === 'equals' ? l === r : a.op === 'matches' ? new RegExp(r).test(l) : a.op === 'contains' ? l.split(/\s+/).includes(r) : false;
    return {id, pass, left: l, right: r, why: pass ? 'ok' : `${a.op} failed`};
  });
  const exits = Object.values(outputs).every(o => o.exit_code === 0);
  const pass = results.length > 0 && results.every(x => x.pass) && exits;
  return {verdict: pass ? 'pass' : 'fail', results};
}

// ---- running ----
const fill = (s, vars) => s.replaceAll('{serial}', vars.serial).replaceAll('{adb}', vars.adb);
function exec(spec, vars, root) {
  const [bin, args] = spec.host ? [fill(spec.host[0], vars), spec.host.slice(1).map(a => fill(a, vars))]
    : [vars.adb, ['-s', vars.serial, 'shell', fill(spec.shell, vars)]];
  const r = spawnSync(bin, args, {cwd: root, encoding: 'utf8', timeout: 60000});
  return {exit_code: r.status ?? -1, stdout: r.stdout ?? ''};
}
const git = (root, ...a) => spawnSync('git', a, {cwd: root, encoding: 'utf8'});
export const fileSha = (root, f) => { const p = join(root, f); return existsSync(p) ? sha256(readFileSync(p)) : null; };
export function loadStatement(root, nameOrPath) {
  const path = existsSync(nameOrPath) ? nameOrPath : join(root, 'tooling/receipts/statements', `${nameOrPath}.json`);
  const bytes = readFileSync(path);
  const statement = JSON.parse(bytes.toString('utf8'));
  if (statement.schema !== STATEMENT_SCHEMA) throw new Error(`not a ${STATEMENT_SCHEMA} file: ${path}`);
  return {path, bytes, statement};
}
export function trustBase({statementSha, adb, root}) {
  const v = spawnSync(adb, ['version'], {encoding: 'utf8'});
  return [
    'trust base (this verdict depends on exactly these):',
    `  trusted   checker tooling/receipts/receipts.mjs sha256=${CHECKER_SHA256}`,
    `  trusted   statement sha256=${statementSha}`,
    `  trusted   adb ${(v.stdout ?? '').split('\n')[0] || adb} and the device's own answers to the statement's commands`,
    `  trusted   node ${process.version}`,
    '  untrusted the capability code and its status label; the receipt\'s own `verdict` field (recomputed from raw output)',
    '  rule      tier "device" is refused when ro.kernel.qemu=1, ro.boot.qemu=1, ro.hardware ranchu/goldfish or an emulator fingerprint',
    '  limit     a receipt is not signed: it proves consistency with the statement, not that nobody forged it; re-run on your own device'
  ].join('\n');
}
export function runReceipt({root = DEFAULT_ROOT, statementPath, serial, adb = 'adb', claimTier, allowDirty = false}) {
  const {bytes, statement} = loadStatement(root, statementPath);
  const vars = {serial, adb};
  const idRun = exec({shell: IDENTITY_CMD}, vars, root);
  if (idRun.exit_code !== 0 || !idRun.stdout.trim()) return {refused: 'cannot read device identity; no receipt'};
  const device = deviceSummary(parseIdentity(idRun.stdout));
  if (!device.fingerprint || !device.model || !device.sdk) return {refused: 'refused: the device did not identify itself (blank fingerprint/model/sdk); no receipt'};
  const tier = tierOf(device);
  if (claimTier && claimTier !== tier) return {refused: `refused: claimed tier "${claimTier}" but the device is "${tier}" (${emulatorReason(device) ?? 'no emulator marker'})`};
  const paths = [...statement.sources, 'tooling/receipts/receipts.mjs'];
  const dirty = git(root, 'status', '--porcelain', '--', ...paths).stdout.trim() !== '';
  if (dirty && !allowDirty) return {refused: 'refused: source files have uncommitted changes (use --allow-dirty to record that)'};
  const outputs = {}; const commands = [];
  for (const spec of statement.commands) {
    const o = exec(spec, vars, root);
    if (o.stdout.includes(serial)) return {refused: `refused: output of "${spec.id}" contains the device serial; not recorded`};
    outputs[spec.id] = o;
    commands.push({id: spec.id, spec, exit_code: o.exit_code, stdout: o.stdout, stdout_sha256: sha256(o.stdout)});
  }
  const {verdict, results} = evaluate(statement, outputs);
  const files = Object.fromEntries(statement.sources.map(f => [f, fileSha(root, f)]));
  const receipt = {
    schema: SCHEMA, capability: statement.capability, statement_sha256: sha256(bytes), checker_sha256: CHECKER_SHA256,
    source: {commit: git(root, 'rev-parse', 'HEAD').stdout.trim(), dirty, files},
    observed_at: new Date().toISOString(), device, tier,
    identity: {shell: IDENTITY_CMD, stdout: idRun.stdout, stdout_sha256: sha256(idRun.stdout)},
    commands, assertions: results, verdict
  };
  return {receipt, trust: trustBase({statementSha: sha256(bytes), adb, root})};
}

// ---- verifying: re-judge from raw output; nothing in the receipt is believed ----
export function verifyReceipt(receipt, {root = DEFAULT_ROOT, statementPath, commit, allowDirty = false} = {}) {
  const reasons = [];
  const bad = (name, msg) => reasons.push(`${name}: ${msg}`);
  if (receipt?.schema !== SCHEMA) return {ok: false, reasons: ['schema: not a taku-receipt/1 file']};
  let loaded;
  try { loaded = loadStatement(root, statementPath ?? receipt.capability); } catch (e) { return {ok: false, reasons: [`statement: ${e.message}`]}; }
  const {bytes, statement} = loaded;
  if (sha256(bytes) !== receipt.statement_sha256) bad('statement-changed', 'the statement is not the one this receipt was produced against'); // defense:statement-changed
  if (statement.capability !== receipt.capability) bad('capability', 'receipt and statement name different capabilities');
  const stale = statement.sources.filter(f => fileSha(root, f) !== receipt.source?.files?.[f]);
  if (stale.length) bad('stale-source', `changed since the receipt: ${stale.join(', ')}`); // defense:stale-source
  if (commit && receipt.source?.commit !== commit) bad('stale-commit', `receipt is for ${receipt.source?.commit}, not ${commit}`); // defense:stale-commit
  if (receipt.source?.dirty && !allowDirty) bad('dirty-source', 'receipt was taken with uncommitted source changes'); // defense:dirty-source
  if (receipt.checker_sha256 !== CHECKER_SHA256) bad('checker-changed', 'receipt was produced by a different checker version'); // defense:checker-changed
  const raw = [receipt.identity, ...(receipt.commands ?? [])];
  for (const c of raw) if (sha256(c?.stdout ?? '') !== c?.stdout_sha256) bad('raw-hash', `raw output of ${c?.id ?? 'identity'} does not match its recorded sha256`); // defense:raw-hash
  const specs = JSON.stringify(statement.commands), recorded = JSON.stringify((receipt.commands ?? []).map(c => c.spec));
  if (specs !== recorded) bad('commands-mismatch', 'commands run are not the statement\'s commands'); // defense:commands-mismatch
  const device = deviceSummary(parseIdentity(receipt.identity?.stdout ?? ''));
  if (JSON.stringify(device) !== JSON.stringify(receipt.device)) bad('device-mismatch', 'device block is not what the raw identity output says'); // defense:device-mismatch
  if (!device.fingerprint || !device.model || !device.sdk) bad('identity-empty', 'the device did not identify itself; blank properties are not a physical device'); // defense:identity-empty
  if (receipt.tier !== tierOf(device)) bad('tier', `receipt claims "${receipt.tier}" but the device is "${tierOf(device)}" (${emulatorReason(device) ?? 'no emulator marker'})`); // defense:tier
  const outputs = Object.fromEntries((receipt.commands ?? []).map(c => [c.id, c]));
  const again = evaluate(statement, outputs);
  if (again.verdict !== 'pass') bad('assertions', `statement not satisfied by the raw output: ${again.results.filter(r => !r.pass).map(r => `${r.id} (${r.why})`).join('; ') || 'a command exited non-zero'}`); // defense:assertions
  if (receipt.verdict !== again.verdict) bad('verdict-forged', `receipt says ${receipt.verdict}, raw output says ${again.verdict}`); // defense:verdict-forged
  return {ok: reasons.length === 0, reasons, tier: tierOf(device), verdict: again.verdict, trust: trustBase({statementSha: sha256(bytes), adb: 'adb', root})};
}

// ---- ledger: a status label is only as good as the receipt behind it ----
export function ledger(root = DEFAULT_ROOT) {
  const spec = JSON.parse(readFileSync(join(root, 'spec/capabilities.json'), 'utf8'));
  const rows = [];
  for (const c of spec.capabilities) {
    const stPath = join(root, 'tooling/receipts/statements', `${c.id}.json`);
    if (!existsSync(stPath)) { rows.push({id: c.id, label: c.status, receipt: 'no statement'}); continue; }
    const rPath = join(root, 'evidence/receipts', 'emulator', `${c.id}.json`);
    if (!existsSync(rPath)) { rows.push({id: c.id, label: c.status, receipt: 'statement, no receipt'}); continue; }
    const v = verifyReceipt(JSON.parse(readFileSync(rPath, 'utf8')), {root});
    const honestFail = !v.ok && v.verdict === 'fail' && v.reasons.every(r => r.startsWith('assertions:'));
    rows.push({id: c.id, label: c.status, receipt: v.ok ? `valid ${v.verdict}, tier ${v.tier}` : honestFail ? `valid fail, tier ${v.tier} (statement not satisfied)` : `REJECTED (${v.reasons.map(r => r.split(':')[0]).join(', ')})`});
  }
  return rows;
}

// ---- CLI ----
function main(argv) {
  const [cmd, arg, ...rest] = argv; const opt = {};
  for (let i = 0; i < rest.length; i++) { const k = rest[i]; if (k === '--allow-dirty') opt.allowDirty = true; else if (k === '--gate') opt.gate = true; else opt[k.replace(/^--/, '')] = rest[++i]; }
  const root = opt.root ? resolve(opt.root) : DEFAULT_ROOT;
  if (cmd === 'run' && arg && opt.serial) {
    const r = runReceipt({root, statementPath: arg, serial: opt.serial, adb: opt.adb ?? 'adb', claimTier: opt.tier, allowDirty: opt.allowDirty});
    if (r.refused) { console.error(r.refused); return 2; }
    const out = opt.out ?? join(root, 'evidence/receipts', r.receipt.tier, `${r.receipt.capability}.json`);
    mkdirSync(dirname(out), {recursive: true});
    writeFileSync(out, JSON.stringify(r.receipt, null, 2) + '\n');
    console.log(`${r.trust}\n\n${r.receipt.capability}: ${r.receipt.verdict} on ${r.receipt.tier}`);
    for (const a of r.receipt.assertions) console.log(`  ${a.pass ? 'ok  ' : 'FAIL'} ${a.id}: ${a.left} ${a.pass ? '' : `vs ${a.right} (${a.why})`}`);
    console.log(`receipt: ${out}`);
    return r.receipt.verdict === 'pass' ? 0 : 1;
  }
  if (cmd === 'verify' && arg) {
    const v = verifyReceipt(JSON.parse(readFileSync(arg, 'utf8')), {root, statementPath: opt.statement, commit: opt.commit, allowDirty: opt.allowDirty});
    if (v.trust) console.log(v.trust);
    if (v.ok) { console.log(`\nACCEPTED ${arg}: ${v.verdict} on ${v.tier}`); return 0; }
    console.log(`\nREJECTED ${arg}`); for (const m of v.reasons) console.log(`  - ${m}`); return 1;
  }
  if (cmd === 'ledger') {
    const rows = ledger(root);
    for (const r of rows) console.log(`${r.id.padEnd(24)} ${r.label.padEnd(18)} ${r.receipt}`);
    const bad = rows.filter(r => r.label !== 'research' && r.receipt !== 'no statement' && !r.receipt.startsWith('valid pass'));
    console.log(`\n${rows.length} capabilities; ${rows.filter(r => r.receipt.startsWith('valid pass')).length} with a valid passing receipt; ${bad.length} labelled above research whose statement has no passing receipt`);
    return opt.gate && bad.length ? 1 : 0;
  }
  console.error('usage: receipts.mjs run <capability|file> --serial S [--adb PATH] [--tier emulator|device] [--out FILE] [--allow-dirty]\n       receipts.mjs verify <receipt.json> [--statement FILE] [--commit SHA] [--allow-dirty]\n       receipts.mjs ledger [--gate]');
  return 64;
}
if (process.argv[1] && resolve(process.argv[1]) === SELF) process.exitCode = main(process.argv.slice(2));
