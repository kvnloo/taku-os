#!/system/bin/sh
# SPDX-FileCopyrightText: 2026 Taku AI Inc.
# SPDX-License-Identifier: Apache-2.0
#
# z0live God Mode MCP server (stdio, one JSON-RPC message per line).
# The taku_godmode host already gated the caller with App Permission Center
# `taku.root` (default deny). Privileged tools additionally need a fresh
# biometric receipt from org.taku.plugins.ui/.ConfirmActivity (see permissions.json).
# Arguments are matched against closed enums only; no caller text reaches a shell.

STATE="${Z0LIVE_GODMODE_STATE:-/data/local/agentos/z0live-godmode}"
CONFIRM_DIR="${Z0LIVE_GODMODE_CONFIRM_DIR:-/data/user/0/org.taku.plugins.ui/files/confirm}"
CONFIRM_TIMEOUT="${Z0LIVE_GODMODE_CONFIRM_TIMEOUT:-30}"
SOURCES="wake-word ring double-tap"

reply() { printf '{"jsonrpc":"2.0","id":%s,"result":%s}\n' "$1" "$2"; }
fail() { printf '{"jsonrpc":"2.0","id":%s,"error":{"code":%s,"message":"%s"}}\n' "$1" "$2" "$3"; }
tool_text() { printf '{"content":[{"type":"text","text":"%s"}],"structuredContent":%s,"isError":%s}' "$1" "$2" "${3:-false}"; }

# One string field from the arguments; empty when absent, "!" when repeated.
field() {
  values=$(printf '%s' "$line" | grep -o "\"$1\"[[:space:]]*:[[:space:]]*\"[a-z_-]*\"" | sed 's/.*"\([a-z_-]*\)"$/\1/')
  [ "$(printf '%s\n' "$values" | grep -c .)" -le 1 ] && printf '%s' "$values" || printf '!'
}
bool_field() {
  values=$(printf '%s' "$line" | grep -oE "\"$1\"[[:space:]]*:[[:space:]]*(true|false)" | sed 's/.*://; s/[[:space:]]//g')
  [ "$(printf '%s\n' "$values" | grep -c .)" -le 1 ] && printf '%s' "$values" || printf '!'
}
setting() { v=$(settings get "$1" "$2" 2>/dev/null); case "$v" in ''|*[!0-9]*) printf 'null';; *) printf '%s' "$v";; esac; }
route_of() { r=$(cat "$STATE/triggers/$1" 2>/dev/null); case "$r" in z0live-probe|voice-direct|voice-command|audio-host) printf '%s' "$r";; *) printf 'off';; esac; }

# Ask for a fingerprint/face/device-credential confirmation; prints ok, denied or timeout.
confirm() {
  nonce=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
  am start -W -n org.taku.plugins.ui/.ConfirmActivity --es nonce "$nonce" --es reason "$1" >/dev/null 2>&1 || { printf 'denied'; return; }
  waited=0
  while [ "$waited" -lt "$CONFIRM_TIMEOUT" ]; do
    if [ -f "$CONFIRM_DIR/$nonce" ]; then
      verdict=$(head -c 2 "$CONFIRM_DIR/$nonce"); rm -f "$CONFIRM_DIR/$nonce"
      [ "$verdict" = ok ] && printf 'ok' || printf 'denied'; return
    fi
    sleep 1; waited=$((waited + 1))
  done
  printf 'timeout'
}

status() {
  zen=$(setting global zen_mode); loc=$(setting secure location_mode)
  triggers=""; for s in $SOURCES; do triggers="$triggers${triggers:+,}\"$s\":\"$(route_of "$s")\""; done
  printf '{"plugin":"org.taku.z0live-godmode","gate":"taku.root","toggles":{"wifi":%s,"bluetooth":%s,"airplane":%s,"dnd":%s,"location":%s,"mobile-data":%s},"triggers":{%s}}' \
    "$(setting global wifi_on)" "$(setting global bluetooth_on)" "$(setting global airplane_mode_on)" \
    "$([ "$zen" = null ] && echo null || { [ "$zen" = 0 ] && echo 0 || echo 1; })" \
    "$([ "$loc" = null ] && echo null || { [ "$loc" = 0 ] && echo 0 || echo 1; })" \
    "$(setting global mobile_data)" "$triggers"
}

apply_toggle() { # $1 toggle, $2 true|false
  case "$1:$2" in
    wifi:true) cmd wifi set-wifi-enabled enabled ;;            wifi:false) cmd wifi set-wifi-enabled disabled ;;
    bluetooth:true) cmd bluetooth_manager enable ;;            bluetooth:false) cmd bluetooth_manager disable ;;
    airplane:true) cmd connectivity airplane-mode enable ;;    airplane:false) cmd connectivity airplane-mode disable ;;
    dnd:true) cmd notification set_dnd on ;;                   dnd:false) cmd notification set_dnd off ;;
    location:true) cmd location set-location-enabled true ;;   location:false) cmd location set-location-enabled false ;;
    mobile-data:true) svc data enable ;;                       mobile-data:false) svc data disable ;;
  esac >/dev/null 2>&1
}

fire() { # $1 route
  case "$1" in
    z0live-probe) content call --uri content://org.agentos.audio.open-access --method z0live --arg '{"action":"probe"}' ;;
    voice-direct) content call --uri content://org.agentos.inputmethod.voice-first --method set --arg '{"enabled":true,"mode":"DIRECT"}' ;;
    voice-command) content call --uri content://org.agentos.inputmethod.voice-first --method set --arg '{"enabled":true,"mode":"COMMAND"}' ;;
    audio-host) am start -n org.agentos.audio/.AudioHostActivity ;;
  esac >/dev/null 2>&1
}

TOOLS='{"tools":[
{"name":"godmode_status","description":"Read system toggle states and the wake-word/ring trigger routes. No confirmation.","inputSchema":{"type":"object","properties":{},"additionalProperties":false}},
{"name":"system_toggle","description":"Turn a system toggle on or off as root. Always asks for fingerprint or device credential first.","inputSchema":{"type":"object","properties":{"toggle":{"type":"string","enum":["wifi","bluetooth","airplane","dnd","location","mobile-data"]},"on":{"type":"boolean"}},"required":["toggle","on"],"additionalProperties":false}},
{"name":"trigger_list","description":"List where each always-on trigger (wake-word, ring, double-tap) routes. No confirmation.","inputSchema":{"type":"object","properties":{},"additionalProperties":false}},
{"name":"trigger_set","description":"Route a trigger to z0live. Any route other than off asks for fingerprint or device credential first.","inputSchema":{"type":"object","properties":{"source":{"type":"string","enum":["wake-word","ring","double-tap"]},"route":{"type":"string","enum":["off","z0live-probe","voice-direct","voice-command","audio-host"]}},"required":["source","route"],"additionalProperties":false}},
{"name":"trigger_fire","description":"Dispatch a trigger event (sent by the wake-word or ring detector) to its configured route.","inputSchema":{"type":"object","properties":{"source":{"type":"string","enum":["wake-word","ring","double-tap"]}},"required":["source"],"additionalProperties":false}}
]}'

while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p')
  [ -n "$id" ] || continue
  case "$line" in
    *'"initialize"'*)
      reply "$id" '{"protocolVersion":"2024-11-05","capabilities":{"tools":{}},"serverInfo":{"name":"taku-z0live-godmode","version":"1.0.0"}}' ;;
    *'"tools/list"'*)
      reply "$id" "$(printf '%s' "$TOOLS" | tr -d '\n')" ;;
    *'"tools/call"'*)
      tool=""
      for candidate in godmode_status system_toggle trigger_list trigger_set trigger_fire; do
        printf '%s' "$line" | grep -q "\"name\"[[:space:]]*:[[:space:]]*\"$candidate\"" && tool="$tool$candidate "
      done
      case "$tool" in
        "godmode_status "|"trigger_list ")
          s=$(status); reply "$id" "$(tool_text "ok" "$s")" ;;
        "system_toggle ")
          t=$(field toggle); on=$(bool_field on)
          case "$t" in wifi|bluetooth|airplane|dnd|location|mobile-data) ;; *) fail "$id" -32602 "toggle must be one of wifi, bluetooth, airplane, dnd, location, mobile-data"; continue ;; esac
          case "$on" in true|false) ;; *) fail "$id" -32602 "on must be a boolean"; continue ;; esac
          verdict=$(confirm "z0live: turn $t $([ "$on" = true ] && echo on || echo off)")
          if [ "$verdict" != ok ]; then
            code=$([ "$verdict" = timeout ] && echo BIOMETRIC_TIMEOUT || echo BIOMETRIC_DENIED)
            j="{\"ok\":false,\"code\":\"$code\",\"toggle\":\"$t\"}"; reply "$id" "$(tool_text "$code" "$j" true)"; continue
          fi
          if apply_toggle "$t" "$on"; then j="{\"ok\":true,\"toggle\":\"$t\",\"on\":$on}"; reply "$id" "$(tool_text "ok" "$j")"
          else j="{\"ok\":false,\"code\":\"TOGGLE_FAILED\",\"toggle\":\"$t\"}"; reply "$id" "$(tool_text "TOGGLE_FAILED" "$j" true)"; fi ;;
        "trigger_set ")
          s=$(field source); r=$(field route)
          case "$s" in wake-word|ring|double-tap) ;; *) fail "$id" -32602 "source must be one of wake-word, ring, double-tap"; continue ;; esac
          case "$r" in off|z0live-probe|voice-direct|voice-command|audio-host) ;; *) fail "$id" -32602 "route must be one of off, z0live-probe, voice-direct, voice-command, audio-host"; continue ;; esac
          if [ "$r" != off ]; then
            verdict=$(confirm "z0live: route $s to $r")
            if [ "$verdict" != ok ]; then
              code=$([ "$verdict" = timeout ] && echo BIOMETRIC_TIMEOUT || echo BIOMETRIC_DENIED)
              j="{\"ok\":false,\"code\":\"$code\",\"source\":\"$s\"}"; reply "$id" "$(tool_text "$code" "$j" true)"; continue
            fi
          fi
          mkdir -p "$STATE/triggers" && printf '%s' "$r" > "$STATE/triggers/$s.tmp" && mv "$STATE/triggers/$s.tmp" "$STATE/triggers/$s"
          j="{\"ok\":true,\"source\":\"$s\",\"route\":\"$(route_of "$s")\"}"; reply "$id" "$(tool_text "ok" "$j")" ;;
        "trigger_fire ")
          s=$(field source)
          case "$s" in wake-word|ring|double-tap) ;; *) fail "$id" -32602 "source must be one of wake-word, ring, double-tap"; continue ;; esac
          r=$(route_of "$s")
          if [ "$r" = off ]; then j="{\"ok\":true,\"fired\":false,\"source\":\"$s\",\"route\":\"off\"}"; reply "$id" "$(tool_text "ROUTE_OFF" "$j")"
          elif fire "$r"; then j="{\"ok\":true,\"fired\":true,\"source\":\"$s\",\"route\":\"$r\"}"; reply "$id" "$(tool_text "ok" "$j")"
          else j="{\"ok\":false,\"code\":\"ROUTE_FAILED\",\"source\":\"$s\",\"route\":\"$r\"}"; reply "$id" "$(tool_text "ROUTE_FAILED" "$j" true)"; fi ;;
        *) fail "$id" -32602 "Unknown or ambiguous tool" ;;
      esac ;;
    *) fail "$id" -32601 "Method not found" ;;
  esac
done
