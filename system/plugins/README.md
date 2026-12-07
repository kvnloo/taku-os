# Taku Host Plugins (`system/plugins`)

This directory contains the Taku host plugin manager (`godmode`), JVM and Android plugin hosts, root service init configuration, native Android management UI (`org.taku.plugins.ui`), MCP aggregator, and REA runtime pack provisioning tools. Host plugins are separate from Codex marketplace plugins.

For full architecture, manifest schema, security boundaries, REA provisioning, and verification evidence, see **[Host plugins: JVM and Android development paths](../../docs/plugins/README.md)**.

## Key paths

| Path | Purpose |
| --- | --- |
| `src/` | Shared plugin manager, registry, evidence ledger, and manifest loader |
| `host/` | JVM development host server (`org.taku.plugins.host.Server`) |
| `android/` | Android `DexClassLoader` host, root transport, and Xposed hook bridge |
| `android-ui/` | Native Android management UI (`TakuGodMode` / `org.taku.plugins.ui.PluginActivity`) and the non-exported biometric `ConfirmActivity` used by privileged plugin tools |
| `rea-provider/` | Bundled REA tool-provider manifest and configuration |
| `z0live-godmode/` | z0live voice root controls: `taku.root` (default deny), biometric-confirmed toggles, wake-word/ring routing ([README](z0live-godmode/README.md)) |
| `tools/` | Runtime pack builder (`tools/build-runtime-pack.py`) |
| `tests/` | Host and manager test suites |
| `taku-godmode.rc`, `rea-pack.conf` | Android init service definition and REA runtime pack configuration |

## Key commands

```sh
# Build JVM host and sample packages
bash system/plugins/build-host.sh /tmp/taku-godmode-build

# Build Android host JAR, TakuGodMode APK, and DEX samples (Android SDK 36 + JDK 17)
bash system/plugins/build-android.sh /tmp/taku-godmode-android-out

# Run unit and host integration tests
bash system/plugins/test.sh
bash system/plugins/test-host.sh

# Manage plugins via CLI (local JVM socket or Android abstract socket `taku-godmode`)
system/plugins/taku-plugin godmode list
system/plugins/taku-plugin godmode show <plugin-id>
system/plugins/taku-plugin godmode install <path>
system/plugins/taku-plugin godmode enable <plugin-id>
system/plugins/taku-plugin godmode disable <plugin-id>
system/plugins/taku-plugin godmode reload <plugin-id>
system/plugins/taku-plugin godmode remove <plugin-id>
system/plugins/taku-plugin godmode mcp
```

Additional on-device scripts in this directory:

- `taku-godmode-host`: Launches the Android host service (`taku_godmode`).
- `taku-rea-pack` / `taku-rea-provision` / `taku-rea-mcp` / `taku-adb`: Verifies, provisions, and bridges the local ARM64 REA runtime pack.

> **Security boundary:** On Android development images, `taku_godmode` runs in the `su` domain with no plugin sandbox. Run only trusted plugins on isolated development devices. See [docs/plugins/README.md](../../docs/plugins/README.md#real-limits-of-android-hooks-and-root) for details.
