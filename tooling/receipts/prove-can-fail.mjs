// SPDX-License-Identifier: Apache-2.0
// Removal control. For every guard tagged `// defense:<name>` in receipts.mjs, build a copy with that
// one line deleted and run tests/receipts.test.mjs against it. A guard that can be deleted while the
// tests stay green is decoration, and this exits 1. Also runs the status-label-only checker (RED expected).
import {readFileSync, writeFileSync, mkdirSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const repo = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const source = readFileSync(join(repo, 'tooling/receipts/receipts.mjs'), 'utf8').split('\n');
const counts = out => ({pass: +/^# pass (\d+)/m.exec(out)?.[1], fail: +/^# fail (\d+)/m.exec(out)?.[1], failed: [...out.matchAll(/^not ok \d+ - (.*)$/gm)].map(m => m[1])});
function suite(checker) {
  const r = spawnSync('node', ['--test', '--test-reporter=tap', 'tests/receipts.test.mjs'], {cwd: repo, encoding: 'utf8', env: {...process.env, ...(checker ? {RECEIPT_CHECKER: checker} : {})}});
  return {status: r.status, ...counts(r.stdout)};
}
let bad = 0;
const row = (label, r, expectRed) => {
  const ok = expectRed ? r.status !== 0 : r.status === 0;
  if (!ok) bad++;
  console.log(`${ok ? 'ok  ' : 'BAD '} ${label.padEnd(26)} pass=${r.pass} fail=${r.fail}${r.failed.length ? `  RED: ${r.failed.map(n => n.split(':')[0]).join(', ')}` : ''}`);
};
row('real checker', suite(), false);
row('status-label-only checker', suite(join(repo, 'tests/fixtures/receipts/naive-checker.mjs')), true);
for (const [i, line] of source.entries()) {
  const name = /\/\/ defense:([a-z-]+)\s*$/.exec(line)?.[1];
  if (!name) continue;
  const dir = join(repo, 'out/receipt-mutants', name);
  mkdirSync(dir, {recursive: true});
  writeFileSync(join(dir, 'receipts.mjs'), source.map((l, j) => (j === i ? '' : l)).join('\n'));
  row(`without ${name}`, suite(join(dir, 'receipts.mjs')), true);
}
console.log(bad ? `\n${bad} control(s) failed: a guard is decoration or the suite is not sensitive` : '\nevery guard is necessary: deleting any one turns the suite red');
process.exitCode = bad ? 1 : 0;
