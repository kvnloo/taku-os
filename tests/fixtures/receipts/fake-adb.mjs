// SPDX-License-Identifier: Apache-2.0
// A fake `adb` for tests/receipts.test.mjs. It answers from the scenario file named by
// FAKE_ADB_SCENARIO: {identity: {prop: value}, shell: {"command": "stdout"}, probe: {"method": "stdout"}}.
import {readFileSync} from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === 'version') { console.log('Android Debug Bridge version fake'); process.exit(0); }
const s = JSON.parse(readFileSync(process.env.FAKE_ADB_SCENARIO, 'utf8'));
const rest = args[0] === '-s' ? args.slice(2) : args;
if (rest[0] !== 'shell') { console.error('fake adb: unsupported ' + rest.join(' ')); process.exit(1); }
const cmd = rest.slice(1);
const line = cmd.join(' ');
const probe = line.startsWith('sh -c ') ? /probe '?([a-z.]+)'?$/.exec(line) : null;
if (probe) {
  const out = s.probe[probe[1]];
  if (out === undefined) { console.error('fake adb: no probe ' + probe[1]); process.exit(3); }
  process.stdout.write(out); process.exit(0);
}
const loop = /^for p in ([^;]+);/.exec(line);
if (loop) { for (const p of loop[1].split(' ')) console.log(`${p}=${s.identity[p] ?? ''}`); process.exit(0); }
if (!(line in s.shell)) { console.error('fake adb: no answer for: ' + line); process.exit(1); }
process.stdout.write(s.shell[line] + '\n');
