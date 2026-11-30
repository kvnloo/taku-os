# Capability receipts

A status label in [spec/capabilities.json](../../spec/capabilities.json) is a hand-set string. A receipt is what a label should be able to point to: a short human-read **statement** of what must be observed, a **checker** that is not the capability code, and the raw output it saw.

This is a prototype for three capabilities. It does not change any label in the spec and is not wired into `npm run verify`.

## The split

| Part | File | Who may change it |
| --- | --- | --- |
| Statement: the commands to run and the predicates over their output | [statements/](statements) | Reviewed like a spec change; its sha256 is recorded in every receipt |
| Checker: runs the statement, reads the device identity itself, decides | [receipts.mjs](receipts.mjs) | Never the capability code; its sha256 is recorded in every receipt |
| Receipt: raw outputs, their hashes, device identity, verdict, tier | [evidence/receipts/](../../evidence/receipts) | Produced by the checker; `verify` re-judges it from the raw output |

The capability code (`sdk/`, `core/`, `adapters/`) is the thing judged. Each statement runs the real `taku call` and compares its fields with the device's own answers (`getprop`, `getenforce`, `id`, `cmd display`). The checker, not the SDK, says pass or fail.

## Use

```sh
node tooling/receipts/receipts.mjs run system.info --serial <serial>
node tooling/receipts/receipts.mjs verify evidence/receipts/emulator/system.info.json
node tooling/receipts/receipts.mjs ledger
node tooling/receipts/prove-can-fail.mjs
```

Every run prints its trust base: the checker hash, the statement hash, the adb and node versions, and what is *not* trusted (the SDK's output and the receipt's own `verdict` field). `run` exits 0 on pass, 1 on a recorded fail, 2 when it refuses. It refuses `--tier device` when the device reports `ro.kernel.qemu=1`, `ro.boot.qemu=1`, `ro.hardware` ranchu or goldfish, or an emulator fingerprint. It also refuses a tree with uncommitted changes in the statement's sources unless `--allow-dirty` is given, and it refuses to record output that contains the device serial. Receipts store `<serial>`-free output.

`ledger` lists each capability's label next to the state of its receipt. `--gate` exits 1 when a capability that has a statement is labelled above `research` without a valid passing receipt.

## What a receipt is rejected for

Each row is a test in [tests/receipts.test.mjs](../../tests/receipts.test.mjs). A checker that only reads the status label accepts all of them. `node tooling/receipts/prove-can-fail.mjs` deletes each guard in turn and requires the suite to go red.

| Fooling attempt | Guard |
| --- | --- |
| Source changed after the receipt, or a different commit when the caller pins one | `stale-source`, `stale-commit` |
| An emulator receipt that says `device`, or a device block edited to look physical, or blank identity | `tier`, `device-mismatch`, `identity-empty` |
| Raw output edited, recorded hash left alone | `raw-hash` |
| Raw output and hash both rewritten, but the independent device command disagrees | `assertions` |
| Statement weakened after the receipt | `statement-changed` |
| Empty output counted as pass (empty equals empty) | `empty-output` |
| Receipt names a different command than the statement | `commands-mismatch` |
| Stored verdict differs from the raw output | `verdict-forged` |
| Receipt from a different checker version, or from a dirty tree | `checker-changed`, `dirty-source` |

## Limits

- A receipt is not signed. A forger who rewrites every raw output consistently and recomputes every hash is not caught offline; a test records this. A receipt makes a claim checkable, and the way to trust one is to re-run the statement on your own device.
- The independent commands run on the same device as the capability, so a device that lies to both is not caught. The check catches the SDK reporting something the shell does not.
- A statement covers one observable per capability, not the whole capability. `system.info` and `displays.status` receipts show the read-only SDK calls agree with the device. They say nothing about writes.
- `emulator` is the only tier produced so far. The `device` path is exercised only against a fake physical-looking adb in the tests; no physical device has run it.
- Receipts here come from a stock Android 16 (API 36) x86_64 `google_apis` AVD, not the project's own image. `display.independent` needs an agent-owned display, which a stock AVD does not have, so its receipt records `fail`. That is the checker working, not a regression.
