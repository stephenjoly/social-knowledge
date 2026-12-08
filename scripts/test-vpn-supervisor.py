#!/usr/bin/env python3
"""Deterministic control-plane tests; no root, Docker, network or real keys."""
import base64
import importlib.util
import os
from pathlib import Path
import unittest
from unittest.mock import patch

source = Path(__file__).resolve().parent.parent / "deploy/vpn/supervisor.py"
spec = importlib.util.spec_from_file_location("vpn", source)
vpn = importlib.util.module_from_spec(spec)
spec.loader.exec_module(vpn)


def profile(endpoint="vpn.example.test:51820"):
    return {"privateKey": base64.b64encode(bytes([11]) * 32).decode(),
            "publicKey": base64.b64encode(bytes([22]) * 32).decode(),
            "endpoint": endpoint, "addresses": ["10.73.0.2/32"], "dns": ["10.73.0.1"],
            "allowedIps": ["0.0.0.0/0"], "persistentKeepalive": 25}


class FakeNamespace:
    created = []

    def __init__(self, config):
        self.profile = config
        self.closed = False
        self.calls = []
        self.created.append(self)

    def call(self, operation, **values):
        self.calls.append((operation, values))
        if operation == "probe":
            if self.profile["endpoint"].startswith("unavailable"):
                raise vpn.VpnError("vpn_unavailable")
            return {"exitIp": "198.51.100.42"}
        if operation == "download":
            return {"returncode": 0, "stdout": "", "stderr": ""}
        return {}

    def close(self):
        self.closed = True


class SupervisorTests(unittest.TestCase):
    def setUp(self):
        FakeNamespace.created = []
        self.patch = patch.object(vpn, "Namespace", FakeNamespace)
        self.patch.start()
        self.broker = vpn.Broker(check_host=False)
        # Suppress background network checks; dispatch is exercised synchronously.
        self.broker.stopping.set()

    def tearDown(self):
        self.broker.close()
        self.patch.stop()

    def test_saved_profile_test_reuses_one_peer_identity(self):
        state = self.broker.dispatch({"operation": "activate", "profile": profile()})
        self.broker.dispatch({"operation": "cancel"})
        result = self.broker.dispatch({"operation": "test", "profile": profile()})
        self.assertEqual(result["exitIp"], "198.51.100.42")
        self.assertEqual(len(FakeNamespace.created), 1)
        self.assertTrue(self.broker.ready)
        self.assertGreater(self.broker.generation, state["generation"])

    def test_unsupported_host_refuses_activation_without_creating_a_namespace(self):
        self.broker.available = False
        with self.assertRaises(vpn.VpnError):
            self.broker.dispatch({"operation": "activate", "profile": profile()})
        self.assertEqual(FakeNamespace.created, [])

    def test_failed_replacement_restores_the_previous_profile(self):
        self.broker.dispatch({"operation": "activate", "profile": profile()})
        with self.assertRaises(vpn.VpnError):
            self.broker.dispatch({"operation": "test", "profile": profile("unavailable.example.test:51820")})
        self.assertTrue(self.broker.ready)
        self.assertEqual(self.broker.profile, profile())
        self.assertEqual(len(FakeNamespace.created), 3)
        self.assertTrue(all(item.closed for item in FakeNamespace.created[:-1]))

    def test_cancellation_and_disable_reject_stale_downloads(self):
        state = self.broker.dispatch({"operation": "activate", "profile": profile()})
        self.broker.dispatch({"operation": "cancel"})
        with self.assertRaises(vpn.VpnError):
            self.broker.dispatch({"operation": "download", "generation": state["generation"], "args": []})
        self.broker.dispatch({"operation": "disable"})
        self.assertIsNone(self.broker.active)
        self.assertFalse(self.broker.ready)
        self.assertTrue(FakeNamespace.created[0].closed)

    def test_ready_broker_forwards_the_current_generation(self):
        state = self.broker.dispatch({"operation": "activate", "profile": profile()})
        result = self.broker.dispatch({"operation": "download", "generation": state["generation"], "args": ["synthetic"]})
        self.assertEqual(result["returncode"], 0)
        self.assertIn(("download", {"args": ["synthetic"], "generation": state["generation"]}),
                      FakeNamespace.created[0].calls)

    def test_fixed_download_grammar_rejects_commands_paths_and_foreign_urls(self):
        args = ["--ignore-config", "--no-playlist", "--no-progress", "--newline",
                "--restrict-filenames", "--format", "bestvideo*+bestaudio/best/bestvideo",
                "--output", "/data/work/00000000-0000-4000-8000-000000000001/source.%(ext)s",
                "--", "https://www.facebook.com/reel/synthetic"]
        with patch.dict(os.environ, {"DATA_DIR": "/data"}):
            self.assertEqual(vpn.validate_download_args(args), args)
            with patch("os.path.realpath", side_effect=PermissionError):
                self.assertEqual(vpn.validate_download_args(args), args)
            for changed in (
                ["--exec", "unsafe", *args],
                args[:-1] + ["https://untrusted.example/reel"],
                args[:-1] + ["http://www.facebook.com/reel"],
                args[:9] + ["/etc/source.%(ext)s", *args[10:]],
            ):
                with self.assertRaises(vpn.VpnError):
                    vpn.validate_download_args(changed)

    def test_profile_rejects_hooks_routes_and_invalid_endpoints(self):
        self.assertEqual(vpn.validate_profile(profile()), profile())
        for changed in (
            {**profile(), "PostUp": "unsafe"},
            {**profile(), "allowedIps": ["10.0.0.0/8"]},
            {**profile(), "endpoint": "user@vpn.example.test:51820"},
            {**profile(), "privateKey": "invalid"},
            {**profile(), "dns": ["127.0.0.11"]},
            {**profile(), "dns": ["::ffff:7f00:b"]},
        ):
            with self.assertRaises(vpn.VpnError):
                vpn.validate_profile(changed)


if __name__ == "__main__":
    unittest.main()
