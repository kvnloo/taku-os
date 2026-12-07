#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 Taku AI Inc.
# SPDX-License-Identifier: Apache-2.0
"""Virtual-display E2E (device-only, not in CI): renders the voice-first IME settings page and
the Taku Audio z0live page on a scrcpy-owned display, drives the GUI, and checks the CLI sees the change."""
import json, re, subprocess, sys, time, pathlib, xml.etree.ElementTree as ET

import os
SERIAL = os.environ.get("ANDROID_SERIAL") or sys.exit("set ANDROID_SERIAL")
WT = pathlib.Path(__file__).resolve().parents[4]
OUT = pathlib.Path(sys.argv[1])
OUT.mkdir(parents=True, exist_ok=True)
IME = "org.agentos.inputmethod"
AUDIO = "org.agentos.audio"
checks, failures = [], []


def sh(*args, check=False, timeout=60):
    r = subprocess.run(["adb", "-s", SERIAL, *args], capture_output=True, text=True, timeout=timeout)
    if check and r.returncode:
        raise RuntimeError(f"{args}: {r.stdout}{r.stderr}")
    return r.stdout + r.stderr


def record(name, ok, detail=""):
    checks.append({"name": name, "ok": bool(ok), "detail": detail})
    if not ok:
        failures.append(name)
    print(("PASS " if ok else "FAIL ") + name, detail[:200])


def focus0():
    out = sh("shell", "dumpsys activity activities")
    sec = re.split(r"(?m)^Display #", out)
    zero = next((x for x in sec if x.startswith("0 ")), "")
    m = re.search(r"topResumedActivity=ActivityRecord\{\S+ \S+ (\S+)", zero)
    return m.group(1) if m else None


def provider(uri, method, arg=None):
    cmd = f"content call --uri {uri} --method {method}" + (f" --arg '{arg}'" if arg else "")
    out = sh("shell", cmd)
    m = re.search(r"result=(\{.*\})\}\]", out)
    return json.loads(m.group(1)) if m else {"raw": out}


def nodes(display):
    sh("shell", "uiautomator dump --windows /data/local/tmp/e2e-ui.xml", timeout=60)
    xml = sh("exec-out", "cat /data/local/tmp/e2e-ui.xml")
    xml = xml[xml.find("<?xml"):]
    (OUT / f"ui-{int(time.time())}.xml").write_text(xml)
    root = ET.fromstring(xml)
    found = []
    for disp in root.iter("display"):
        if disp.get("id") == str(display):
            for n in disp.iter("node"):
                found.append(n.attrib)
    if not found:  # older dump format without display tags
        found = [n.attrib for n in root.iter("node")]
    return found


def find(display, text, tries=10):
    for _ in range(tries):
        for n in nodes(display):
            if n.get("text", "") == text or n.get("content-desc", "") == text:
                return n
        time.sleep(1)
    return None


def center(node):
    x1, y1, x2, y2 = map(int, re.findall(r"\d+", node["bounds"]))
    return (x1 + x2) // 2, (y1 + y2) // 2


def shot(sf_id, name):
    data = subprocess.run(["adb", "-s", SERIAL, "exec-out", "screencap", "-p", "-d", sf_id], capture_output=True, timeout=30).stdout
    (OUT / name).write_bytes(data)
    return len(data)


before_focus = focus0()
record("display0 focus recorded before", before_focus is not None, str(before_focus))

scr = subprocess.Popen(["scrcpy", "-s", SERIAL, "--new-display=1080x2340/420", "--no-audio", "--no-window", "--no-playback",
                        "--max-fps=2", "--video-bit-rate=200K", "--record=/dev/null", "--record-format=mkv"],
                       stdout=open(OUT / "scrcpy.log", "w"), stderr=subprocess.STDOUT)
display = None
for _ in range(30):
    time.sleep(1)
    m = re.search(r"New display: .*\(id=(\d+)\)", (OUT / "scrcpy.log").read_text())
    if m:
        display = int(m.group(1)); break
try:
    record("virtual display created", display and display > 0, f"display={display}")
    if not display:
        raise SystemExit(1)
    sfd = sh("shell", "dumpsys SurfaceFlinger --display-id")
    sf_ids = re.findall(r"Display (\d+) .*?displayName=\"([^\"]*)\"", sfd)
    sf_id = next((i for i, nm in sf_ids if "scrcpy" in nm.lower()), sf_ids[-1][0] if sf_ids else "")
    record("surfaceflinger id resolved", bool(sf_id), f"sf={sf_id} all={sf_ids}")

    r = sh("install", "-r", str(WT / "out/inputmethod/TakuInputMethod-arm64-v8a.apk"), timeout=180)
    record("IME APK installs", "Success" in r or "complete" in r, r.strip()[-120:])
    r = sh("install", "-r", str(WT / "system/audio-engine/out/TakuAudioEngine.apk"), timeout=300)
    audio_ok = "Success" in r or "complete" in r
    record("Taku Audio APK installs", audio_ok, r.strip()[-160:])

    # Voice-first settings page renders on the virtual display.
    vf = "content://org.agentos.inputmethod.voice-first"
    provider(vf, "set", '{"enabled":true,"mode":"DIRECT"}')
    sh("shell", f"am start --display {display} -W -f 0x10000000 -n {IME}/org.fcitx.fcitx5.android.input.voice.VoiceFirstSettingsActivity")
    title = find(display, "Voice first")
    record("voice-first page renders title", title is not None)
    ask = find(display, "Start in Ask: speak an intent")
    say = find(display, "Start in Say: dictate verbatim")
    sw = find(display, "Use voice first")
    record("voice-first page shows mode radios and switch", ask and say and sw)
    avail_text = "Taku Audio is ready." if audio_ok else "Taku Audio is not available here, so the keyboard shows as usual."
    status = find(display, "Taku Audio is ready.", tries=2) or find(display, "Taku Audio is not available here, so the keyboard shows as usual.", tries=2)
    record("voice-first page shows Taku Audio availability", status is not None, status.get("text") if status else "")
    shot(sf_id, "voice-first-before.png")
    if ask:
        x, y = center(ask)
        sh("shell", f"input -d {display} tap {x} {y}")
        time.sleep(1)
        got = provider(vf, "read")
        record("GUI Ask radio -> CLI mode COMMAND", got.get("result", {}).get("mode") == "COMMAND", json.dumps(got))
        shot(sf_id, "voice-first-after-ask.png")
    if sw:
        x, y = center(sw)
        sh("shell", f"input -d {display} tap {x} {y}")
        time.sleep(1)
        got = provider(vf, "read")
        record("GUI switch off -> CLI enabled false", got.get("result", {}).get("enabled") is False, json.dumps(got))
        sh("shell", f"input -d {display} tap {x} {y}")
        time.sleep(1)
        record("GUI switch on -> CLI enabled true", provider(vf, "read").get("result", {}).get("enabled") is True)
    # CLI -> GUI: set DIRECT via CLI, reopen page, Say must be checked.
    provider(vf, "set", '{"mode":"DIRECT"}')
    sh("shell", f"am start --display {display} -W -S -f 0x10000000 -n {IME}/org.fcitx.fcitx5.android.input.voice.VoiceFirstSettingsActivity")
    say = find(display, "Start in Say: dictate verbatim")
    record("CLI mode DIRECT -> GUI Say checked", say is not None and say.get("checked") == "true", str(say and say.get("checked")))

    # Taku Audio z0live page.
    if audio_ok:
        z = provider("content://org.agentos.audio.open-access", "z0live", '{"action":"read"}')
        record("z0live CLI read responds", "ok" in z, json.dumps(z)[:300])
        sh("shell", f"am start --display {display} -W -f 0x10000000 -n {AUDIO}/.Z0liveSettingsActivity")
        time.sleep(2)
        sub = find(display, "z0live is the system voice brain. The phone keeps its microphone and speaker; turns go to the broker on port 8791. If the broker is unreachable, the on-device engine answers instead.")
        texts = [n.get("text", "") for n in nodes(display) if n.get("text")]
        (OUT / "z0live-page-texts.json").write_text(json.dumps(texts, indent=1))
        record("z0live settings page renders on the virtual display", sub is not None and "z0live" in texts, "; ".join(texts[:12]))
        shot(sf_id, "z0live-page.png")
        leak = [t for t in texts if re.search(r"[A-Za-z0-9_\-]{32,}", t)]
        record("z0live page shows no token-like strings", not leak, str(leak))

    sh("shell", f"am force-stop {AUDIO}"); sh("shell", f"am force-stop {IME}")
    after_focus = focus0()
    record("display0 focus unchanged", after_focus == before_focus, f"{before_focus} -> {after_focus}")
finally:
    scr.terminate()
    try:
        scr.wait(10)
    except Exception:
        scr.kill()
    for pkg in (IME, AUDIO):
        sh("uninstall", pkg)
    left = sh("shell", "pm list packages org.agentos")
    record("teardown: test APKs removed", "org.agentos" not in left, left.strip())
    receipt = {"device": SERIAL, "display": display, "ok": not failures, "failures": failures,
               "checks": checks, "time": time.strftime("%Y-%m-%dT%H:%M:%S%z")}
    (OUT / "voice-first-e2e-receipt.json").write_text(json.dumps(receipt, indent=1))
    print(json.dumps({"ok": receipt["ok"], "failures": failures}))
