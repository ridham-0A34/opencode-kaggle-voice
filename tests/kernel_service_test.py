#!/usr/bin/env python3
"""Unit tests for kernel_service.py (no models, ffmpeg, Kaggle, or network).

Run: python3 tests/kernel_service_test.py
FastAPI endpoint tests are skipped automatically if FastAPI/TestClient is not
installed in the current Python environment.
"""
import base64
import importlib
import os
import shutil
import sys
import tempfile
import time
import unittest
from unittest import mock

TMP = tempfile.mkdtemp(prefix="kernel-service-test-")
os.environ["KAGGLE_VOICE_WORK"] = os.path.join(TMP, "working")
os.environ["KAGGLE_VOICE_LOG_DIR"] = os.path.join(TMP, "logs")
os.environ["KAGGLE_VOICE_INPUT_DIR"] = os.path.join(TMP, "input")
os.environ["KAGGLE_VOICE_IDLE_TIMEOUT_SECONDS"] = "1800"

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)
import kernel_service as ks  # noqa: E402

try:
    from fastapi.testclient import TestClient
    HAVE_FASTAPI = True
except Exception:
    TestClient = None
    HAVE_FASTAPI = False


class KernelHelpersTest(unittest.TestCase):
    def setUp(self):
        with ks.jobs_lock:
            ks.jobs.clear()

    def test_pip_packages_are_pinned(self):
        self.assertGreaterEqual(len(ks.PIP_PACKAGES), 5)
        for spec in ks.PIP_PACKAGES:
            self.assertIn("==", spec, f"unpinned package: {spec}")
            self.assertRegex(spec, r"^[A-Za-z0-9_.-]+==[0-9][A-Za-z0-9_.+-]*$")
        for name in ("kokoro-onnx", "onnxruntime", "faster-whisper", "fastapi", "uvicorn", "python-multipart", "numpy"):
            self.assertTrue(any(s.startswith(name + "==") for s in ks.PIP_PACKAGES), name)

    def test_ssh_command_pins_serveo_host_key(self):
        kh = os.path.join(TMP, "known_hosts_test")
        ks.write_known_hosts(kh)
        self.assertEqual(oct(os.stat(kh).st_mode & 0o777), "0o600")
        with open(kh, "r", encoding="utf-8") as f:
            line = f.read().strip()
        self.assertEqual(line, ks.SERVEO_HOST_KEY)
        self.assertTrue(line.startswith("serveo.net ssh-ed25519 "))
        key_blob = base64.b64decode(line.split()[2], validate=True)
        self.assertGreater(len(key_blob), 32)
        cmd = ks.build_ssh_command(8000, kh)
        joined = " ".join(cmd)
        self.assertIn("StrictHostKeyChecking=yes", cmd)
        self.assertIn("UpdateHostKeys=no", cmd)
        self.assertIn(f"UserKnownHostsFile={kh}", cmd)
        self.assertIn("HostKeyAlgorithms=ssh-ed25519", cmd)
        self.assertEqual(cmd[-1], "serveo.net")
        self.assertIn("80:127.0.0.1:8000", cmd)
        self.assertNotIn("StrictHostKeyChecking=no", joined)
        self.assertNotIn("UserKnownHostsFile=/dev/null", joined)
        import inspect
        src = inspect.getsource(ks)
        self.assertNotIn("StrictHostKeyChecking=no", src)
        self.assertNotIn("UserKnownHostsFile=/dev/null", src)

    def test_probe_public_health(self):
        class FakeResp:
            status = 200

            def __init__(self, body):
                self._body = body

            def read(self, n=-1):
                return self._body

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

        orig = ks.urllib.request.urlopen
        try:
            ks.urllib.request.urlopen = lambda req, timeout=8: FakeResp(b'{"ok": true}')
            ok, reason = ks.probe_public_health("https://example.test")
            self.assertTrue(ok)
            self.assertEqual(reason, "ok")

            ks.urllib.request.urlopen = lambda req, timeout=8: FakeResp(b'{"ok": false}')
            ok, reason = ks.probe_public_health("https://example.test")
            self.assertFalse(ok)
            self.assertIn("unexpected", reason)

            def raise_http(req, timeout=8):
                raise ks.urllib.error.HTTPError(req.full_url, 502, "Bad Gateway", {}, None)

            ks.urllib.request.urlopen = raise_http
            ok, reason = ks.probe_public_health("https://example.test")
            self.assertFalse(ok)
            self.assertEqual(reason, "HTTP 502")

            ks.urllib.request.urlopen = lambda req, timeout=8: (_ for _ in ()).throw(TimeoutError())
            ok, reason = ks.probe_public_health("https://example.test")
            self.assertFalse(ok)
            self.assertEqual(reason, "TimeoutError")

            ok, reason = ks.probe_public_health("")
            self.assertFalse(ok)
            self.assertEqual(reason, "no url")
        finally:
            ks.urllib.request.urlopen = orig

    def test_constant_time_compare(self):
        self.assertTrue(ks.constant_time_compare("Bearer abc", "Bearer abc"))
        self.assertFalse(ks.constant_time_compare("Bearer abc", "Bearer abd"))
        self.assertFalse(ks.constant_time_compare("", "Bearer abc"))
        self.assertFalse(ks.constant_time_compare(None, "Bearer abc"))

    def test_idle_expiration(self):
        now = time.time()
        self.assertFalse(ks._idle_expired(now - 10, now, 30))
        self.assertTrue(ks._idle_expired(now - 31, now, 30))
        self.assertFalse(ks._idle_expired(now - 999, now, 0))
        self.assertFalse(ks._idle_expired(0, now, 30))

    def test_kokoro_model_preference_fp32_first(self):
        # Benchmark showed fp32 is measurably fastest on Kaggle CPU; it is
        # tried first, with int8/fp16 as fallback.
        self.assertEqual(ks.KOKORO_MODELS[0][0], "kokoro-v1.0.onnx")
        self.assertEqual(ks.KOKORO_MODELS[0][1], "fp32")
        names = [m[0] for m in ks.KOKORO_MODELS]
        self.assertIn("kokoro-v1.0.int8.onnx", names)
        self.assertIn("kokoro-v1.0.fp16.onnx", names)
        self.assertIsNone(ks.SELECTED_KOKORO_MODEL)

    def test_tts_threads_env_override(self):
        # Default thread count is 2.
        self.assertEqual(ks.TTS_THREADS, 2)
        # KAGGLE_VOICE_TTS_THREADS overrides the knob at import/reload time.
        # (OMP_NUM_THREADS uses setdefault, so a pre-set value is respected;
        # on a fresh process with KAGGLE_VOICE_TTS_THREADS set, OMP follows.)
        os.environ["KAGGLE_VOICE_TTS_THREADS"] = "3"
        try:
            importlib.reload(ks)
            self.assertEqual(ks.TTS_THREADS, 3)
        finally:
            del os.environ["KAGGLE_VOICE_TTS_THREADS"]
            importlib.reload(ks)
            self.assertEqual(ks.TTS_THREADS, 2)

    def test_job_lifecycle(self):
        jid = ks._job_create()
        self.assertIn(jid, ks.jobs)
        self.assertEqual(ks.jobs[jid]["status"], "queued")
        ks._job_set(jid, "done", result={"text": "hi"})
        self.assertEqual(ks.jobs[jid]["status"], "done")
        self.assertEqual(ks.jobs[jid]["result"], {"text": "hi"})
        ks._job_set(jid, "error", error="boom")
        self.assertEqual(ks.jobs[jid]["status"], "error")
        self.assertEqual(ks.jobs[jid]["error"], "boom")
        self.assertFalse(ks._has_active_jobs())
        jid2 = ks._job_create()
        with ks.jobs_lock:
            ks.jobs[jid2]["status"] = "running"
        self.assertTrue(ks._has_active_jobs())

    def test_find_dataset_assets(self):
        input_dir = os.path.join(TMP, "input_tree")
        nested = os.path.join(input_dir, "voice-models", "kokoro")
        whisper_dir = os.path.join(input_dir, "voice-models", "whisper-base")
        os.makedirs(nested, exist_ok=True)
        os.makedirs(whisper_dir, exist_ok=True)
        model_file = os.path.join(nested, "kokoro-v1.0.int8.onnx")
        with open(model_file, "wb") as f:
            f.write(b"x" * 10)
        with open(os.path.join(whisper_dir, "model.bin"), "wb") as f:
            f.write(b"w")
        with open(os.path.join(whisper_dir, "config.json"), "w", encoding="utf-8") as f:
            f.write("{}")
        self.assertEqual(ks.find_input_file("kokoro-v1.0.int8.onnx", input_dir), model_file)
        self.assertIsNone(ks.find_input_file("missing.bin", input_dir))
        self.assertEqual(ks.find_whisper_model_dir(input_dir), whisper_dir)
        self.assertIsNone(ks.find_whisper_model_dir(os.path.join(input_dir, "nope")))

    def test_ensure_model_asset_priority(self):
        # 1. Working copy reused (no download, no dataset lookup).
        out = os.path.join(TMP, "asset_working.bin")
        with open(out, "wb") as f:
            f.write(b"1234567890")
        called = {"find": 0, "download": 0}
        orig_find = ks.find_input_file
        orig_dl = ks.download_asset
        try:
            ks.find_input_file = lambda *a, **k: called.__setitem__("find", called["find"] + 1) or None
            ks.download_asset = lambda *a, **k: called.__setitem__("download", called["download"] + 1) or (True, 0.0)
            ok, source = ks.ensure_model_asset("asset_working.bin", out, "working", 4)
            self.assertTrue(ok)
            self.assertEqual(source, "working")
            self.assertEqual(called, {"find": 0, "download": 0})

            # 2. Dataset file copied into working dir.
            out2 = os.path.join(TMP, "asset_dataset.bin")
            src = os.path.join(TMP, "src_dataset.bin")
            with open(src, "wb") as f:
                f.write(b"dataset-bytes")
            ks.find_input_file = lambda *a, **k: src
            ok2, source2 = ks.ensure_model_asset("asset_dataset.bin", out2, "dataset", 4)
            self.assertTrue(ok2)
            self.assertEqual(source2, "dataset")
            with open(out2, "rb") as f:
                self.assertEqual(f.read(), b"dataset-bytes")
            self.assertEqual(called["download"], 0)

            # 3. Fallback to download when absent from working dir and dataset.
            out3 = os.path.join(TMP, "asset_download.bin")
            ks.find_input_file = lambda *a, **k: None
            ok3, source3 = ks.ensure_model_asset("asset_download.bin", out3, "download", 4)
            self.assertTrue(ok3)
            self.assertEqual(source3, "download")
            self.assertEqual(called["download"], 1)
        finally:
            ks.find_input_file = orig_find
            ks.download_asset = orig_dl


class TunnelSupervisionTest(unittest.IsolatedAsyncioTestCase):
    class FakeTunnel:
        def __init__(self):
            self.local_port = 8000
            self.url = None
            self.start_calls = 0
            self.stop_calls = 0
            self.started_url = None

        def start(self, timeout=45):
            self.start_calls += 1
            self.url = self.started_url or f"https://trial-{self.start_calls}.example.test"
            return self.url

        def stop(self):
            self.stop_calls += 1
            self.url = None

    async def test_start_verified_tunnel_accepts_healthy_url(self):
        tunnel = self.FakeTunnel()
        tunnel.started_url = "https://ok.example.test"
        with mock.patch.object(ks, "_wait_for_public_health", mock.AsyncMock(return_value=(True, "ok"))):
            url = await ks._start_verified_tunnel(tunnel)
        self.assertEqual(url, "https://ok.example.test")
        self.assertEqual(tunnel.start_calls, 1)
        self.assertEqual(tunnel.stop_calls, 0)

    async def test_start_verified_tunnel_retries_unhealthy_url(self):
        tunnel = self.FakeTunnel()
        probes = [(False, "HTTP 502"), (True, "ok")]
        with mock.patch.object(ks, "_wait_for_public_health", mock.AsyncMock(side_effect=probes)), \
             mock.patch.object(ks.asyncio, "sleep", mock.AsyncMock()):
            url = await ks._start_verified_tunnel(tunnel)
        self.assertEqual(url, "https://trial-2.example.test")
        self.assertEqual(tunnel.start_calls, 2)
        self.assertEqual(tunnel.stop_calls, 1)

    async def test_start_verified_tunnel_fails_after_exhausting_attempts(self):
        tunnel = self.FakeTunnel()
        with mock.patch.object(ks, "_wait_for_public_health", mock.AsyncMock(return_value=(False, "HTTP 502"))):
            with self.assertRaises(RuntimeError) as ctx:
                await ks._start_verified_tunnel(tunnel, attempts=1)
        self.assertIn("failed verification", str(ctx.exception))
        self.assertIn("HTTP 502", str(ctx.exception))
        self.assertEqual(tunnel.start_calls, 1)
        self.assertEqual(tunnel.stop_calls, 1)


@unittest.skipUnless(HAVE_FASTAPI, "fastapi/httpx TestClient not installed")
class KernelAppTest(unittest.TestCase):
    def setUp(self):
        with ks.jobs_lock:
            ks.jobs.clear()
        self.state = {
            "kokoro": None,
            "whisper": None,
            "kokoro_model": "kokoro-v1.0.int8.onnx",
            "voices": [],
            "last_activity": 100.0,
        }
        self.app = ks.build_app(self.state)
        self.client = TestClient(self.app)
        self.auth = {"Authorization": f"Bearer {ks.TOKEN}"}

    def test_health_requires_bearer_auth(self):
        r = self.client.get("/health")
        self.assertEqual(r.status_code, 401)
        r = self.client.get("/health", headers={"Authorization": "Bearer wrong"})
        self.assertEqual(r.status_code, 401)
        r = self.client.get("/health", headers=self.auth)
        self.assertEqual(r.status_code, 200)
        j = r.json()
        self.assertTrue(j["ok"])
        self.assertEqual(j["tts_provider"], "kokoro-onnx")
        self.assertEqual(j["stt_model"], "faster-whisper-base")
        self.assertEqual(j["models_dir"], ks.MODEL_DIR)
        # /health must not count as voice activity for idle shutdown.
        self.assertEqual(self.state["last_activity"], 100.0)

    def test_non_health_request_updates_activity(self):
        before = time.time()
        r = self.client.get("/jobs/does-not-exist", headers=self.auth)
        self.assertEqual(r.status_code, 404)
        self.assertGreaterEqual(self.state["last_activity"], before)

    def test_health_includes_voices_array(self):
        self.state["voices"] = ["af_alloy", "af_heart", "af_jessica"]
        self.state["kokoro_model"] = "kokoro-v1.0.onnx"
        app = ks.build_app(self.state)
        client = TestClient(app)
        r = client.get("/health", headers=self.auth)
        self.assertEqual(r.status_code, 200)
        j = r.json()
        self.assertTrue(j["ok"])
        self.assertEqual(j["tts_model"], "kokoro-v1.0.onnx")
        self.assertIsInstance(j["voices"], list)
        self.assertEqual(j["voices"], ["af_alloy", "af_heart", "af_jessica"])
        self.assertEqual(j["voices_count"], 3)
        self.assertIn("tts_threads", j)
        self.assertIsInstance(j["tts_threads"], int)
        # Existing fields preserved.
        self.assertEqual(j["stt_model"], "faster-whisper-base")
        self.assertEqual(j["models_dir"], ks.MODEL_DIR)
        self.assertTrue(j["kokoro_loaded"] is None or j["kokoro_loaded"] is False)

    def test_tts_validation(self):
        r = self.client.post("/tts", headers=self.auth, json={})
        self.assertEqual(r.status_code, 400)
        self.assertIn("text is required", r.json()["error"])
        r = self.client.post("/tts", headers=self.auth, json={"text": "x" * (ks.MAX_TTS_CHARS + 1)})
        self.assertEqual(r.status_code, 400)
        r = self.client.post("/tts", headers=self.auth, json={"text": "hello", "format": "flac"})
        self.assertEqual(r.status_code, 400)
        self.assertIn("unsupported format", r.json()["error"])
        # Models absent in this unit test -> 500 after validation.
        r = self.client.post("/tts", headers=self.auth, json={"text": "hello", "format": "ogg"})
        self.assertEqual(r.status_code, 500)
        self.assertIn("not loaded", r.json()["error"])

    def test_stt_validation_and_job_lookup(self):
        r = self.client.post("/stt", headers=self.auth, files={"file": ("v.ogg", b"", "audio/ogg")})
        self.assertEqual(r.status_code, 400)
        self.assertIn("empty file", r.json()["error"])
        r = self.client.get("/jobs/unknown", headers=self.auth)
        self.assertEqual(r.status_code, 404)
        r = self.client.get("/jobs/unknown/audio", headers=self.auth)
        self.assertEqual(r.status_code, 404)


if __name__ == "__main__":
    try:
        unittest.main(verbosity=2)
    finally:
        shutil.rmtree(TMP, ignore_errors=True)
