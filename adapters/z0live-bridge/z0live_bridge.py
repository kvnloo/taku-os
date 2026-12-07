# SPDX-License-Identifier: Apache-2.0
"""Python adapter for the z0live <-> Taku OS bridge (stdlib only).

z0live's desktop broker is Python. This module lets it register the bridge's tools and call them
without shelling out to Node:

    from z0live_bridge import TakuBridge
    bridge = TakuBridge("http://127.0.0.1:8797", token_env="TAKU_MIRROR_TOKEN")
    for tool in bridge.declarations(): ...
    outcome = bridge.call("taku_task_submit", {"text": "Reply to Mom on WhatsApp: on my way"})

Every call returns the bridge envelope unchanged: {"ok": True, "result": ...} or
{"ok": False, "error": {"code", "message", "retryable"}}. Transport failures become an
envelope with code BRIDGE_UNREACHABLE; nothing is invented when Taku cannot answer.
The token is read from the environment and never included in errors or repr().
"""
from __future__ import annotations

import json
import os
import re
import urllib.error
import urllib.request

_TOOL = re.compile(r"^[a-z][a-z0-9_]{0,63}$")


def _failure(code: str, message: str, retryable: bool = False) -> dict:
    return {"ok": False, "error": {"code": code, "message": message, "retryable": retryable}}


class TakuBridge:
    def __init__(self, base_url: str, token_env: str = "TAKU_MIRROR_TOKEN", timeout: float = 30.0, opener=None):
        if not re.match(r"^https?://[^/]+", base_url or ""):
            raise ValueError("base_url must be an http(s) URL")
        self.base = base_url.rstrip("/")
        self._token = os.environ.get(token_env, "")
        self.timeout = timeout
        self._open = opener or urllib.request.urlopen

    def __repr__(self) -> str:  # never expose the token
        return f"TakuBridge({self.base!r})"

    def _request(self, method: str, path: str, body: dict | None = None) -> dict:
        headers = {"Accept": "application/json"}
        if self._token:
            headers["Authorization"] = "Bearer " + self._token
        data = None
        if body is not None:
            data = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"
        request = urllib.request.Request(self.base + path, data=data, method=method, headers=headers)
        try:
            with self._open(request, timeout=self.timeout) as response:
                payload = response.read()
        except urllib.error.HTTPError as error:
            payload = error.read()
        except (urllib.error.URLError, TimeoutError, OSError):
            return _failure("BRIDGE_UNREACHABLE", "Taku bridge did not answer", True)
        try:
            envelope = json.loads(payload.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            return _failure("INVALID_RESPONSE", "Bridge reply is not JSON")
        if not isinstance(envelope, dict) or not isinstance(envelope.get("ok"), bool):
            return _failure("INVALID_RESPONSE", "Bridge reply has no ok field")
        return envelope

    def declarations(self) -> list[dict]:
        envelope = self._request("GET", "/v1/tools")
        if not envelope["ok"]:
            raise RuntimeError(f"{envelope['error']['code']}: {envelope['error']['message']}")
        return envelope["result"]

    def call(self, name: str, arguments: dict | None = None) -> dict:
        if not isinstance(name, str) or not _TOOL.match(name):
            return _failure("TOOL_NOT_FOUND", "Malformed tool name")
        if arguments is not None and not isinstance(arguments, dict):
            return _failure("INVALID_PARAMS", "arguments must be an object")
        return self._request("POST", "/v1/tools/" + name, arguments or {})

    def preview_urls(self, screen_key: str) -> dict:
        return self.call("taku_mirror_url", {"screenKey": screen_key})


if __name__ == "__main__":
    import sys

    if len(sys.argv) < 3:
        print("usage: z0live_bridge.py BASE_URL TOOL [JSON_ARGS]", file=sys.stderr)
        raise SystemExit(2)
    outcome = TakuBridge(sys.argv[1]).call(sys.argv[2], json.loads(sys.argv[3]) if len(sys.argv) > 3 else {})
    print(json.dumps(outcome, indent=2))
    raise SystemExit(0 if outcome["ok"] else 1)
