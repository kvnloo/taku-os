#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Contract tests for the stdlib Python adapter used by the z0live desktop broker."""
import io
import json
import os
import sys
import unittest
import urllib.error
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "adapters/z0live-bridge"))
from z0live_bridge import TakuBridge  # noqa: E402


class FakeResponse(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()


class Recorder:
    def __init__(self, payload=None, error=None):
        self.payload, self.error, self.requests = payload, error, []

    def __call__(self, request, timeout):
        self.requests.append(request)
        if self.error:
            raise self.error
        return FakeResponse(json.dumps(self.payload).encode() if not isinstance(self.payload, bytes) else self.payload)


class TakuBridgeTest(unittest.TestCase):
    def setUp(self):
        os.environ["Z0_TEST_TOKEN"] = "secret-value"

    def test_call_posts_json_with_bearer(self):
        opener = Recorder({"ok": True, "result": {"threadId": "t"}})
        bridge = TakuBridge("http://127.0.0.1:8797/", token_env="Z0_TEST_TOKEN", opener=opener)
        self.assertEqual(bridge.call("taku_task_submit", {"text": "hi"}), {"ok": True, "result": {"threadId": "t"}})
        request = opener.requests[0]
        self.assertEqual(request.full_url, "http://127.0.0.1:8797/v1/tools/taku_task_submit")
        self.assertEqual(request.get_method(), "POST")
        self.assertEqual(request.get_header("Authorization"), "Bearer secret-value")
        self.assertEqual(json.loads(request.data), {"text": "hi"})

    def test_failures_pass_through_unchanged(self):
        envelope = {"ok": False, "error": {"code": "APP_NOT_ALLOWED", "message": "Sensitive app", "retryable": False}}
        bridge = TakuBridge("http://127.0.0.1:1", token_env="Z0_TEST_TOKEN", opener=Recorder(envelope))
        self.assertEqual(bridge.call("taku_workspace_launch", {"appId": "a/.B"}), envelope)

    def test_http_error_body_is_used(self):
        body = json.dumps({"ok": False, "error": {"code": "UNAUTHORIZED", "message": "no", "retryable": False}}).encode()
        error = urllib.error.HTTPError("http://x", 401, "Unauthorized", {}, io.BytesIO(body))
        bridge = TakuBridge("http://127.0.0.1:1", token_env="Z0_TEST_TOKEN", opener=Recorder(error=error))
        self.assertEqual(bridge.call("taku_methods_list")["error"]["code"], "UNAUTHORIZED")

    def test_unreachable_is_reported_not_faked(self):
        bridge = TakuBridge("http://127.0.0.1:1", token_env="Z0_TEST_TOKEN", opener=Recorder(error=urllib.error.URLError("refused")))
        outcome = bridge.call("taku_system_info")
        self.assertEqual(outcome["error"]["code"], "BRIDGE_UNREACHABLE")
        self.assertTrue(outcome["error"]["retryable"])
        self.assertNotIn("secret-value", json.dumps(outcome))
        self.assertNotIn("secret-value", repr(bridge))

    def test_bad_input_and_bad_reply(self):
        bridge = TakuBridge("http://127.0.0.1:1", token_env="Z0_TEST_TOKEN", opener=Recorder(b"<html>"))
        self.assertEqual(bridge.call("../etc")["error"]["code"], "TOOL_NOT_FOUND")
        self.assertEqual(bridge.call("taku_system_info", ["x"])["error"]["code"], "INVALID_PARAMS")
        self.assertEqual(bridge.call("taku_system_info")["error"]["code"], "INVALID_RESPONSE")
        with self.assertRaises(ValueError):
            TakuBridge("file:///etc/passwd")

    def test_declarations(self):
        bridge = TakuBridge("http://127.0.0.1:1", token_env="Z0_TEST_TOKEN", opener=Recorder({"ok": True, "result": [{"name": "taku_methods_list"}]}))
        self.assertEqual(bridge.declarations()[0]["name"], "taku_methods_list")


if __name__ == "__main__":
    unittest.main()
