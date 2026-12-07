# z0live bridge

Connects the [z0live](https://github.com/kvnloo/z0live) voice broker to Taku OS. With it, a spoken phone task runs on a Taku background screen (`VirtualDisplayHost`, display id > 0), and Ripple Desk or Elements can watch that screen live. Display 0 stays with the person.

```
z0live broker ──/v1/inbox──▶ InboxBridge ─┐                   ┌─ TakuFacade (12 methods, core/methods.json)
z0live desktop (Python) ──/v1/tools/*────▶ tools.mjs ─────────┼─ open-access provider (composer/*, workspaces/*)
Ripple / Elements ──/v1/mirror/<key>/*──▶ preview-server ─────┴─ taku-mirror-<key> socket (status, frame only)
```

## Run

```sh
node adapters/z0live-bridge/index.mjs tools                          # tool declarations, no device needed
node adapters/z0live-bridge/index.mjs call taku_displays_status --serial SERIAL
TAKU_MIRROR_TOKEN=... node adapters/z0live-bridge/index.mjs serve --serial SERIAL [--port 8797] [--host 127.0.0.1]
TAKU_MIRROR_TOKEN=... Z0LIVE_BASE_URL=https://broker:8791 Z0LIVE_TOKEN=... \
  node adapters/z0live-bridge/index.mjs serve --serial SERIAL --inbox --cursor-file ~/.z0live-taku-cursor
```

Python (z0live desktop, stdlib only):

```python
from z0live_bridge import TakuBridge
bridge = TakuBridge("http://127.0.0.1:8797")          # token from TAKU_MIRROR_TOKEN
bridge.call("taku_task_submit", {"text": "Reply to Mom on WhatsApp: on my way"})
```

## Tools

| Tool | Taku source | Mutates |
|---|---|---|
| `taku_<method>` ×12 (`taku_system_info`, `taku_displays_status`, `taku_tasks_status`, `taku_methods_list`, `taku_capabilities_list`, `taku_extensions_list`, `taku_audio_capabilities`, `taku_audio_session_{open,append,finish,close,status}`) | `TakuFacade`, unchanged | per `methods.json` |
| `taku_background_guard` | `screen-owner` `decide()` + `workspaces/list` policy | no |
| `taku_task_submit` | `composer/createThread` → `write` → `submit` (fresh UUID `requestId`; on a lost reply it reads `composer/receipt` and never resubmits) | yes |
| `taku_task_receipt`, `taku_task_step`, `taku_task_cancel` | `composer/receipt`, `thread/step`, `cancelQueued` / `interrupt` | cancel only |
| `taku_workspaces_list`, `taku_workspace_launch`, `taku_workspace_release` | `workspaces/list`, `launch`, `release` (adds preview URLs) | launch, release |
| `taku_mirror_url` | preview server | no |

Every result is `{ok:true,result}` or `{ok:false,error:{code,message,retryable}}`. Taku refusals keep their native code. For example, `APP_NOT_ALLOWED` and `SENSITIVE_APP_REJECTED` for banking apps come back unchanged. A missing provider is `PROVIDER_UNAVAILABLE`, and a missing mirror is `MIRROR_UNAVAILABLE`. Missing is never reported as empty or zero.

## Display 0 guarantees

- `taku_task_submit` and `taku_workspace_launch` first run `taku_background_guard`. They refuse with `DISPLAY_0_GUARDED` when:
  - the background policy is off,
  - all screens are busy, or
  - the app is already in front of the person.
- They refuse with `BACKGROUND_UNPROVEN` when state can't be read.
- A launch that reports `displayId: 0` fails with `OPEN_LANDED_ON_MAIN`.
- The bridge never uses the provider's `workspaces/input`, `takeControl` or `configure`. Its allowlist is closed.
- The mirror client sends only `status` and `frame`. It refuses any slot whose status reports display 0, and re-checks the identity about every 5 s while streaming.
- Every device call needs an explicit `--serial` (`TAKU_OS_SERIAL`). Nothing falls back to "the" device.

## Preview endpoints

`GET /v1/mirror/<default|screenKey>/{status,frame.jpg,stream,ws}`

- `stream` is MJPEG (`multipart/x-mixed-replace`), so an `<img src>` is enough for Ripple or Elements.
- `ws` sends one binary JPEG per changed frame, plus text JSON on errors.
- One mirror connection is shared by all viewers. The default rate is 4 fps (`--fps`, 1–15).
- On the host the mirror is reached through `adb forward tcp:0 localfilesystem:/data/local/agentos/runtime/sockets/taku-mirror-<key>`. adbd runs as UID 2000, which `VirtualDisplayHost` accepts.

Authentication:
- Loopback previews may run without a token.
- A non-loopback `--host` requires `TAKU_MIRROR_TOKEN`.
- `/v1/tools/*` always requires the token.
- Browsers pass the token as the WebSocket subprotocol `bearer.<token>`.

## z0live inbox

With `--inbox` the bridge follows `GET /v1/inbox?after=<cursor>`. An action runs only if all of these hold:
- it names a declared `taku_*` tool,
- it is not `silent` or `suppressed`, and
- it has a `session_id`.

Each outcome, success or failure, is posted back as a `tool_result` event. The cursor is written atomically after each message, so a restart never replays an action.

## Tests

`node --test tests/z0live-bridge.test.mjs` (part of `npm test`) and `python3 tests/z0live-bridge-python.test.py`. These use a fake `taku-mirror` socket that speaks the length-prefixed protocol, and fake providers. No device is needed.
