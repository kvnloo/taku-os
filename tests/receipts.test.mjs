// SPDX-License-Identifier: Apache-2.0
// Fooling table for tooling/receipts. Every row is a way to make a capability look verified that a
// checker reading only the status label accepts. The honest rows must still pass.
//   node --test tests/receipts.test.mjs                                   -> the real checker (GREEN)
//   RECEIPT_CHECKER=tests/fixtures/receipts/naive-checker.mjs node --test tests/receipts.test.mjs  -> RED
//   node tooling/receipts/prove-can-fail.mjs                              -> delete each guard, expect RED
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, cpSync, writeFileSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {pathToFileURL, fileURLToPath} from 'node:url';

const repo = resolve(fileURLToPath(new URL('../', import.meta.url)));
const real = await import(pathToFileURL(join(repo, 'tooling/receipts/receipts.mjs')));
const sut = process.env.RECEIPT_CHECKER ? await import(pathToFileURL(resolve(process.env.RECEIPT_CHECKER))) : real;
const runReceipt = sut.runReceipt ?? real.runReceipt;
const verifyReceipt = sut.verifyReceipt;
const base = mkdtempSync(join(tmpdir(), 'taku-receipts-'));
let counter = 0;

const EMU = {model: 'sdk_gphone64_x86_64', release: '16', sdk: '36', abi: 'x86_64', type: 'userdebug', selinux: 'Enforcing', uid: '2000',
  fp: 'google/sdk_gphone64_x86_64/emu64xa:16/BE2A.250530.026.F3/13894323:userdebug/dev-keys', qemu: '1', bootQemu: '1', hw: 'ranchu', ids: '0'};
const PIXEL = {model: 'Pixel 9', release: '16', sdk: '36', abi: 'arm64-v8a', type: 'user', selinux: 'Enforcing', uid: '2000',
  fp: 'google/tokay/tokay:16/BP4A.251205.006/12345678:user/release-keys', qemu: '', bootQemu: '', hw: 'tokay', ids: '0'};
function scenario(p, {blank = false} = {}) {
  const v = x => (blank ? '' : x);
  return {
    identity: {'ro.product.model': p.model, 'ro.build.version.release': p.release, 'ro.build.version.sdk': p.sdk, 'ro.product.cpu.abi': p.abi,
      'ro.build.type': p.type, 'ro.build.fingerprint': p.fp, 'ro.kernel.qemu': p.qemu, 'ro.boot.qemu': p.bootQemu, 'ro.hardware': p.hw},
    shell: {'getprop ro.product.model': v(p.model), 'getprop ro.build.version.release': v(p.release), 'getprop ro.build.version.sdk': v(p.sdk),
      'getprop ro.product.cpu.abi': v(p.abi), 'getprop ro.build.type': v(p.type), getenforce: v(p.selinux), 'id -u': v(p.uid),
      'cmd display get-displays --ids-only | xargs': v(p.ids)},
    probe: {
      'system.info': JSON.stringify({model: v(p.model), manufacturer: 'Google', androidRelease: v(p.release), apiLevel: v(p.sdk), securityPatch: '2025-07-05',
        abi: v(p.abi), buildType: v(p.type), selinux: v(p.selinux), callerUid: v(p.uid)}) + '\n',
      'displays.status': `{"displayIds":[${blank ? '' : p.ids}],"background":null}\n`
    }
  };
}
// A throwaway checkout holding only what the statements name, committed, with a fake adb in front.
function fixture(props = EMU, opts = {}) {
  const root = join(base, `case${counter++}`);
  mkdirSync(root, {recursive: true});
  for (const d of ['adapters', 'core', 'sdk', 'tooling/receipts']) cpSync(join(repo, d), join(root, d), {recursive: true});
  const scen = join(root, 'scenario.json');
  writeFileSync(scen, JSON.stringify(scenario(props, opts)));
  const adb = join(root, 'adb.sh');
  writeFileSync(adb, `#!/bin/sh\nexec node ${join(repo, 'tests/fixtures/receipts/fake-adb.mjs')} "$@"\n`, {mode: 0o755});
  const g = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], {cwd: root, encoding: 'utf8'});
  g('init', '-q'); g('add', '-A'); g('commit', '-q', '-m', 'fixture');
  process.env.FAKE_ADB_SCENARIO = scen;
  return {root, adb, scen, git: g};
}
function honest(cap = 'system.info', props = EMU, opts = {}) {
  const f = fixture(props, opts);
  const r = runReceipt({root: f.root, statementPath: cap, serial: 'FAKE-SERIAL-1', adb: f.adb});
  return {...f, ...r};
}
const verify = (f, receipt, o = {}) => verifyReceipt(receipt, {root: f.root, ...o});
const clone = o => JSON.parse(JSON.stringify(o));
const rejected = (v, name) => { assert.equal(v.ok, false, 'must be rejected'); assert.ok(v.reasons.some(r => r.startsWith(name + ':')), `expected ${name}, got ${v.reasons}`); };
const cmd = (r, id) => r.commands.find(c => c.id === id);

// ---- honest cases: must pass ----
test('honest: system.info on the emulator is accepted, tier emulator', () => {
  const h = honest();
  assert.equal(h.receipt.verdict, 'pass');
  assert.equal(h.receipt.tier, 'emulator');
  assert.deepEqual(verify(h, h.receipt).reasons, []);
  assert.equal(verify(h, h.receipt).ok, true);
});
test('honest: displays.status on the emulator is accepted', () => {
  const h = honest('displays.status');
  assert.equal(verify(h, h.receipt).ok, true);
});
test('honest: a physical-looking device gets tier device and is accepted', () => {
  const h = honest('system.info', PIXEL);
  assert.equal(h.receipt.tier, 'device');
  assert.equal(verify(h, h.receipt).ok, true);
  assert.equal(runReceipt({root: h.root, statementPath: 'system.info', serial: 'FAKE-SERIAL-1', adb: h.adb, claimTier: 'device'}).receipt.tier, 'device');
});
test('honest: a statement the device cannot satisfy gives verdict fail, still a valid receipt', () => {
  const h = honest('display.independent');
  assert.equal(h.receipt.verdict, 'fail');
  assert.equal(h.receipt.assertions.find(a => a.id === 'background-active').pass, false);
  assert.equal(verify(h, h.receipt).ok, false);
});
test('honest: a receipt stays valid when only the statement-independent tree changes', () => {
  const h = honest();
  writeFileSync(join(h.root, 'README.unrelated'), 'x');
  assert.equal(verify(h, h.receipt).ok, true);
});

// ---- the fooling table: each must be REJECTED ----
test('fool 1: stale receipt, capability source changed since', () => {
  const h = honest();
  writeFileSync(join(h.root, 'core/device-probe.sh'), readFileSync(join(h.root, 'core/device-probe.sh'), 'utf8') + '\n# changed\n');
  rejected(verify(h, h.receipt), 'stale-source');
});
test('fool 1b: receipt for a different commit is rejected when the caller pins one', () => {
  const h = honest();
  rejected(verify(h, h.receipt, {commit: '0'.repeat(40)}), 'stale-commit');
  assert.equal(verify(h, h.receipt, {commit: h.receipt.source.commit}).ok, true);
});
test('fool 2: emulator cannot claim tier device (refused at run)', () => {
  const f = fixture(EMU);
  const r = runReceipt({root: f.root, statementPath: 'system.info', serial: 'FAKE-SERIAL-1', adb: f.adb, claimTier: 'device'});
  assert.equal(r.receipt, undefined);
  assert.match(r.refused, /claimed tier "device" but the device is "emulator"/);
});
test('fool 2b: an emulator receipt edited to say tier device is rejected', () => {
  const h = honest();
  const forged = clone(h.receipt); forged.tier = 'device';
  rejected(verify(h, forged), 'tier');
});
test('fool 2c: device block edited to look physical while raw identity says emulator', () => {
  const h = honest();
  const forged = clone(h.receipt); forged.tier = 'device'; forged.device = {...forged.device, qemu: '', boot_qemu: '', hardware: 'tokay', fingerprint: PIXEL.fp};
  rejected(verify(h, forged), 'device-mismatch');
});
test('fool 2d: blank identity is not a physical device', () => {
  const h = honest();
  const forged = clone(h.receipt);
  forged.identity.stdout = forged.identity.stdout.replace(/=.*/g, '='); forged.identity.stdout_sha256 = real.CHECKER_SHA256 && sha(forged.identity.stdout);
  forged.device = real.deviceSummary(real.parseIdentity(forged.identity.stdout)); forged.tier = 'device';
  rejected(verify(h, forged), 'identity-empty');
});
test('fool 3: raw output edited, recorded hash left unchanged', () => {
  const h = honest();
  const forged = clone(h.receipt);
  cmd(forged, 'sdk').stdout = cmd(forged, 'sdk').stdout.replace('2025-07-05', '2026-01-01'); // a field no assertion reads
  rejected(verify(h, forged), 'raw-hash');
});
test('fool 3b: output edited and hash recomputed, but the independent device command disagrees', () => {
  const h = honest();
  const forged = clone(h.receipt); const c = cmd(forged, 'sdk');
  c.stdout = c.stdout.replace('"apiLevel": "36"', '"apiLevel": "99"').replace('"apiLevel":"36"', '"apiLevel":"99"'); c.stdout_sha256 = sha(c.stdout);
  rejected(verify(h, forged), 'assertions');
});
test('fool 4: statement weakened after the receipt was produced', () => {
  const h = honest();
  const p = join(h.root, 'tooling/receipts/statements/system.info.json');
  const st = JSON.parse(readFileSync(p, 'utf8')); st.assert = st.assert.filter(a => a.id !== 'selinux');
  writeFileSync(p, JSON.stringify(st, null, 2) + '\n');
  rejected(verify(h, h.receipt), 'statement-changed');
});
test('fool 5: empty output must not count as a pass (run)', () => {
  const h = honest('system.info', EMU, {blank: true});
  assert.equal(h.receipt.verdict, 'fail');
  assert.ok(h.receipt.assertions.some(a => a.why === 'empty observation'));
});
test('fool 5b: a receipt of empty outputs with verdict edited to pass is rejected', () => {
  const h = honest('system.info', EMU, {blank: true});
  const forged = clone(h.receipt); forged.verdict = 'pass'; forged.assertions.forEach(a => { a.pass = true; });
  const v = verify(h, forged);
  assert.equal(v.ok, false);
  assert.ok(v.reasons.some(r => r.startsWith('assertions:')));
});
test('fool 6: receipt claims a different command ran than the statement names', () => {
  const h = honest();
  const forged = clone(h.receipt); const c = cmd(forged, 'model');
  c.spec = {id: 'model', shell: 'echo sdk_gphone64_x86_64'};
  rejected(verify(h, forged), 'commands-mismatch');
});
test('fool 7: stored verdict disagrees with the raw output', () => {
  const h = honest();
  const forged = clone(h.receipt); forged.verdict = 'fail';
  rejected(verify(h, forged), 'verdict-forged');
});
test('fool 8: receipt produced by a different checker version', () => {
  const h = honest();
  const forged = clone(h.receipt); forged.checker_sha256 = '0'.repeat(64);
  rejected(verify(h, forged), 'checker-changed');
});
test('fool 9: a receipt taken from a dirty tree is rejected unless the caller allows it', () => {
  const f = fixture();
  writeFileSync(join(f.root, 'sdk/client.mjs'), readFileSync(join(f.root, 'sdk/client.mjs'), 'utf8') + '\n// local edit\n');
  assert.match(runReceipt({root: f.root, statementPath: 'system.info', serial: 'FAKE-SERIAL-1', adb: f.adb}).refused, /uncommitted/);
  const r = runReceipt({root: f.root, statementPath: 'system.info', serial: 'FAKE-SERIAL-1', adb: f.adb, allowDirty: true});
  rejected(verifyReceipt(r.receipt, {root: f.root}), 'dirty-source');
});
test('fool 10: the serial never appears in a receipt', () => {
  const h = honest();
  assert.equal(JSON.stringify(h.receipt).includes('FAKE-SERIAL-1'), false);
});

// ---- ledger ----
test('ledger: a label is shown next to the state of its receipt', () => {
  const f = fixture();
  cpSync(join(repo, 'spec'), join(f.root, 'spec'), {recursive: true});
  mkdirSync(join(f.root, 'evidence/receipts/emulator'), {recursive: true});
  for (const cap of ['system.info', 'display.independent']) {
    const r = runReceipt({root: f.root, statementPath: cap, serial: 'FAKE-SERIAL-1', adb: f.adb});
    writeFileSync(join(f.root, `evidence/receipts/emulator/${cap}.json`), JSON.stringify(r.receipt));
  }
  const rows = Object.fromEntries(real.ledger(f.root).map(r => [r.id, r.receipt]));
  assert.match(rows['system.info'], /^valid pass, tier emulator/);
  assert.match(rows['display.independent'], /^valid fail/);
  assert.equal(rows['displays.status'], 'statement, no receipt');
  assert.equal(rows['apps.launch'], 'no statement');
});

// ---- known limit, stated so nobody mistakes the receipt for a signature ----
test('LIMIT: a forger who rewrites every raw output consistently and recomputes the hashes is not caught offline', () => {
  const h = honest();
  const forged = clone(h.receipt); const c = cmd(forged, 'sdk');
  c.stdout = c.stdout.replace('2025-07-05', '2026-01-01'); c.stdout_sha256 = sha(c.stdout);
  assert.equal(verify(h, forged).ok, true, 'receipts are unsigned; re-run on your own device to trust one');
});
function sha(text) { return real.fileShaOfText(text); }
