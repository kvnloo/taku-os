# z0live God Mode plugin (`org.taku.z0live-godmode`)

Voice-first root controls for z0live on Taku OS development images. It is a
standard MCP `tool-provider` (with the `root-service` role) run by the
`taku_godmode` host, so the same tools serve the agent, the CLI and the God
Mode Plugins app.

## Permission contract

`permissions.json` is the machine-readable contract:

- **Gate:** every caller passes the host socket gate first: App Permission
  Center scope `taku.root`, default mode `deny`
  (see [docs/plugins/README.md](../../../docs/plugins/README.md#socket-access-control-and-trust-boundary)).
- **Biometric confirmation:** `system_toggle` always, and `trigger_set` for any
  route other than `off`, start `org.taku.plugins.ui/.ConfirmActivity`
  (fingerprint or face, device credential as fallback) with a fresh 16-byte
  nonce. The verdict is a receipt in that app's private
  `files/confirm/<nonce>`, which only it and root can write. No receipt within
  30 s is `BIOMETRIC_TIMEOUT`; a cancelled or failed prompt is `BIOMETRIC_DENIED`.
  Nothing changes in either case.
- **Closed inputs:** every argument is a closed enum; no caller text reaches a
  shell, and outputs carry only enums and integers.

| Tool | Tier | Confirmation |
| --- | --- | --- |
| `godmode_status` | read | never |
| `trigger_list` | read | never |
| `system_toggle` `{toggle, on}` | privileged | always |
| `trigger_set` `{source, route}` | privileged | unless `route` is `off` |
| `trigger_fire` `{source}` | route | never (runs only an already-confirmed route) |

Toggles: `wifi`, `bluetooth`, `airplane`, `dnd`, `location`, `mobile-data`.
Trigger sources: `wake-word`, `ring`, `double-tap`. Routes (default `off`):

| Route | Action |
| --- | --- |
| `z0live-probe` | `content://org.agentos.audio.open-access` `z0live` `{"action":"probe"}` (Studio broker reachability) |
| `voice-direct` | Taku IME voice-first strip on, Voice-Direct mode |
| `voice-command` | Taku IME voice-first strip on, Voice-Command mode |
| `audio-host` | Opens the visible Taku Audio microphone window |

The wake-word and ring detectors themselves are not part of this plugin; they
call `trigger_fire`. Routes are stored under `/data/local/agentos/z0live-godmode/triggers`.

## CLI (Agent Open Access)

```sh
adb push system/plugins/z0live-godmode /data/local/tmp/z0live-godmode
adb shell taku-plugin godmode install /data/local/tmp/z0live-godmode
adb shell taku-plugin godmode call-tool org.taku.z0live-godmode godmode_status '{}'
adb shell taku-plugin godmode call-tool org.taku.z0live-godmode trigger_set '{"source":"wake-word","route":"voice-command"}'
adb shell taku-plugin godmode call-tool org.taku.z0live-godmode system_toggle '{"toggle":"dnd","on":true}'
adb shell taku-plugin godmode disable org.taku.z0live-godmode
```

The God Mode Plugins app (`org.taku.plugins.ui`) lists, enables, disables and
removes it like every other plugin.

## Checks

```sh
node sdk/plugins/validate.mjs system/plugins/z0live-godmode/manifest.json
python3 system/plugins/tests/z0live-godmode-test.py
bash system/plugins/z0live-godmode/build.sh /tmp/z0live-godmode
```
