#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 Taku AI Inc.
# SPDX-License-Identifier: Apache-2.0
"""Host test for the z0live God Mode plugin: manifest, permission contract and MCP behaviour.

Android commands (am, settings, cmd, svc, content) are stubbed on PATH; the `am` stub plays the
ConfirmActivity and writes the biometric receipt the way the real activity does."""
import json
import os
import pathlib
import subprocess
import tempfile

root = pathlib.Path(__file__).resolve().parents[3]
plugin = root / "system/plugins/z0live-godmode"
manifest = json.loads((plugin / "manifest.json").read_text())
contract = json.loads((plugin / "permissions.json").read_text())

validated = subprocess.run(["node", "sdk/plugins/validate.mjs", str(plugin / "manifest.json")], cwd=root, capture_output=True, text=True)
assert validated.returncode == 0 and json.loads(validated.stdout)["ok"], validated.stdout
assert manifest["id"] == contract["plugin"] == "org.taku.z0live-godmode"
assert manifest["roles"] == ["tool-provider", "root-service"]
assert "taku.root" in manifest["permissions"]
assert contract["gate"] == {**contract["gate"], "scope": "taku.root", "defaultMode": "deny", "method": "check",
                            "authority": "content://org.agentos.assistant.permissions"}
assert contract["confirmation"]["activity"] in manifest["ui"]
assert manifest["settings"] == [f"trigger.{s}" for s in contract["triggers"]["sources"]]
assert contract["triggers"]["default"] == "off"
ui_manifest = (root / "system/plugins/AndroidManifest.xml").read_text()
assert 'android:name=".ConfirmActivity" android:exported="false"' in ui_manifest
assert "android.permission.USE_BIOMETRIC" in ui_manifest

STUB = """#!/bin/sh
printf '%s %s\\n' "$(basename "$0")" "$*" >> "$STUB_LOG"
case "$(basename "$0")" in
  settings) case "$3" in wifi_on) echo 1;; bluetooth_on) echo 0;; zen_mode) echo 2;; location_mode) echo 3;; *) echo null;; esac ;;
  am)
    if [ "$2" = -W ]; then
      nonce=$(printf '%s' "$*" | sed -n 's/.*--es nonce \\([0-9a-f]*\\).*/\\1/p')
      case "$STUB_VERDICT" in ok|no) mkdir -p "$Z0LIVE_GODMODE_CONFIRM_DIR"; printf '%s' "$STUB_VERDICT" > "$Z0LIVE_GODMODE_CONFIRM_DIR/$nonce";; esac
    fi ;;
  cmd) [ "${STUB_CMD_FAIL:-0}" = 1 ] && exit 1 ;;
esac
exit 0
"""


def session(requests, verdict="ok", cmd_fail="0", state=None):
    work = pathlib.Path(tempfile.mkdtemp(prefix="z0live-godmode-"))
    bin_dir = work / "bin"
    bin_dir.mkdir()
    for name in ("am", "settings", "cmd", "svc", "content"):
        (bin_dir / name).write_text(STUB)
        (bin_dir / name).chmod(0o755)
    env = {**os.environ, "PATH": f"{bin_dir}:{os.environ['PATH']}", "STUB_LOG": str(work / "log"), "STUB_VERDICT": verdict,
           "STUB_CMD_FAIL": cmd_fail, "Z0LIVE_GODMODE_STATE": str(state or work / "state"),
           "Z0LIVE_GODMODE_CONFIRM_DIR": str(work / "confirm"), "Z0LIVE_GODMODE_CONFIRM_TIMEOUT": "2"}
    lines = [json.dumps({"jsonrpc": "2.0", "id": i + 1, "method": "tools/call", "params": {"name": n, "arguments": a}})
             if isinstance(n, str) else n for i, (n, a) in enumerate(requests)]
    out = subprocess.run(["/bin/sh", str(plugin / "server.sh")], input="\n".join(lines) + "\n", text=True,
                         capture_output=True, timeout=30, env=env, check=True)
    log = (work / "log").read_text() if (work / "log").exists() else ""
    confirm_left = list((work / "confirm").glob("*")) if (work / "confirm").exists() else []
    return [json.loads(line) for line in out.stdout.splitlines() if line.strip()], log, confirm_left


def result(reply):
    assert "result" in reply, reply
    return reply["result"]["structuredContent"]


# Protocol and tool list match the contract.
init = subprocess.run(["/bin/sh", str(plugin / "server.sh")], text=True, capture_output=True, timeout=5, check=True,
                      input='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n{"jsonrpc":"2.0","method":"notifications/initialized"}\n'
                            '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}\n{"jsonrpc":"2.0","id":3,"method":"nope"}\n')
init_replies = [json.loads(line) for line in init.stdout.splitlines()]
assert [r["id"] for r in init_replies] == [1, 2, 3]
assert init_replies[0]["result"]["serverInfo"]["name"] == "taku-z0live-godmode"
tools = {tool["name"]: tool for tool in init_replies[1]["result"]["tools"]}
assert set(tools) == set(contract["tools"])
assert all(tool["inputSchema"]["additionalProperties"] is False for tool in tools.values())
assert tools["system_toggle"]["inputSchema"]["properties"]["toggle"]["enum"] == contract["toggles"]
assert tools["trigger_set"]["inputSchema"]["properties"]["route"]["enum"] == contract["triggers"]["routes"]
assert tools["trigger_set"]["inputSchema"]["properties"]["source"]["enum"] == contract["triggers"]["sources"]
assert init_replies[2]["error"]["code"] == -32601

# Status reads only integers; unknown settings are null, never zero.
replies, log, _ = session([("godmode_status", {})])
status = result(replies[0])
assert status["toggles"] == {"wifi": 1, "bluetooth": 0, "airplane": None, "dnd": 1, "location": 1, "mobile-data": None}
assert status["triggers"] == {"wake-word": "off", "ring": "off", "double-tap": "off"}
assert "am " not in log, "reads must not prompt"

# Toggle with a confirmed fingerprint runs exactly the mapped command; the receipt is consumed.
replies, log, left = session([("system_toggle", {"toggle": "dnd", "on": True}), ("system_toggle", {"toggle": "mobile-data", "on": False})])
assert result(replies[0]) == {"ok": True, "toggle": "dnd", "on": True}
assert result(replies[1]) == {"ok": True, "toggle": "mobile-data", "on": False}
assert "am start -W -n org.taku.plugins.ui/.ConfirmActivity --es nonce " in log
assert "cmd notification set_dnd on" in log and "svc data disable" in log
assert left == []

# Denied or missing fingerprint changes nothing.
for verdict, code in (("no", "BIOMETRIC_DENIED"), ("none", "BIOMETRIC_TIMEOUT")):
    replies, log, _ = session([("system_toggle", {"toggle": "wifi", "on": False})], verdict=verdict)
    assert result(replies[0]) == {"ok": False, "code": code, "toggle": "wifi"}
    assert replies[0]["result"]["isError"] is True
    assert "cmd " not in log, log

# A failing command reports TOGGLE_FAILED.
replies, _, _ = session([("system_toggle", {"toggle": "wifi", "on": True})], cmd_fail="1")
assert result(replies[0])["code"] == "TOGGLE_FAILED"

# Closed inputs: unknown, injected or duplicated values never reach a command.
bad = [("system_toggle", {"toggle": "wifi; reboot", "on": True}), ("system_toggle", {"toggle": "wifi", "on": "yes"}),
       ("system_toggle", {"toggle": "gps", "on": True}), ("trigger_set", {"source": "wake-word", "route": "shell"}),
       ("trigger_fire", {"source": "button"}), ("unknown_tool", {})]
replies, log, _ = session(bad)
assert all(reply["error"]["code"] == -32602 for reply in replies), replies
assert log == "", log
dup = '{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"system_toggle","arguments":{"toggle":"wifi","toggle":"dnd","on":true}}}'
replies, log, _ = session([(dup, None)])
assert replies[0]["error"]["code"] == -32602 and log == ""

# Trigger routing: off needs no prompt; any other route needs one; fire dispatches the stored route.
state = pathlib.Path(tempfile.mkdtemp(prefix="z0live-godmode-state-"))
replies, log, _ = session([("trigger_set", {"source": "wake-word", "route": "off"})], verdict="none", state=state)
assert result(replies[0]) == {"ok": True, "source": "wake-word", "route": "off"} and "am " not in log
replies, log, _ = session([("trigger_set", {"source": "ring", "route": "voice-command"})], verdict="no", state=state)
assert result(replies[0])["code"] == "BIOMETRIC_DENIED"
replies, log, _ = session([("trigger_fire", {"source": "ring"})], state=state)
assert result(replies[0]) == {"ok": True, "fired": False, "source": "ring", "route": "off"} and log == ""
replies, log, _ = session([("trigger_set", {"source": "ring", "route": "voice-command"}), ("trigger_list", {}),
                           ("trigger_fire", {"source": "ring"})], state=state)
assert result(replies[0]) == {"ok": True, "source": "ring", "route": "voice-command"}
assert result(replies[1])["triggers"]["ring"] == "voice-command"
assert result(replies[2]) == {"ok": True, "fired": True, "source": "ring", "route": "voice-command"}
assert 'content call --uri content://org.agentos.inputmethod.voice-first --method set --arg {"enabled":true,"mode":"COMMAND"}' in log
(state / "triggers/ring").write_text("rm -rf /")
replies, log, _ = session([("trigger_fire", {"source": "ring"})], state=state)
assert result(replies[0])["route"] == "off" and log == "", "tampered route files fail closed"

print("PASS: z0live God Mode plugin contract and protocol")
