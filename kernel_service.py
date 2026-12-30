"""Kaggle voice STT+TTS service kernel (async job pattern).

Serveo caps any single HTTP response at ~5 s (empty-body 502 above that), and
Kokoro + ffmpeg / Whisper transcription exceed that. So POST /stt and POST /tts
only validate + enqueue a job (HTTP 202, <2 s) and run the blocking work in a
worker thread; the host polls GET /jobs/{id} and fetches audio via
GET /jobs/{id}/audio.

Copied/adapted patterns:
- thewh1teagle/kokoro-onnx (MIT) release model-files-v1.1 ONNX assets +
  kokoro-onnx usage (Kokoro(model_path, voices_path) -> create(...)).
- SYSTRAN/faster-whisper (WhisperModel, device='cpu', compute_type='int8').
- Local kaggle-browser kernel: apt/pip at startup, Serveo tunnel, KEY=value
  markers with flush=True, tunnel supervisor.

Prints markers: VOICE_API_URL, VOICE_API_TOKEN, READY=1, MODELS_PREEXISTING,
KOKORO_MODEL.

CPU-only, private, internet-enabled Kaggle kernel. Models are reused from
/kaggle/working/voice_models while the kernel stays alive, or copied from an
attached Kaggle Dataset under /kaggle/input when present, otherwise downloaded
per fresh kernel session. Self-exits after IDLE_TIMEOUT_SECONDS of no voice API
activity (default 1800s).

Privacy note: the Serveo tunnel is a third-party reverse proxy. Serveo
terminates HTTPS and forwards requests to this kernel, so it can observe
decrypted API requests (audio, text, headers) and is subject to Serveo's terms
and privacy policy. This is not end-to-end private transport.
"""

import asyncio
import hashlib
import json
import os
import re
import secrets
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid
from concurrent.futures import ThreadPoolExecutor

TTS_THREADS = int(
    os.environ.get("KAGGLE_VOICE_TTS_THREADS")
    or os.environ.get("TTS_THREADS")
    or "2"
)
os.environ.setdefault("OMP_NUM_THREADS", str(TTS_THREADS))
os.environ.setdefault("OPENBLAS_NUM_THREADS", str(TTS_THREADS))
os.environ.setdefault("MKL_NUM_THREADS", str(TTS_THREADS))
os.environ.setdefault("CTL2_NUM_THREADS", str(TTS_THREADS))

API_PORT = 8000
API_HOST = "127.0.0.1"
WORK = os.environ.get("KAGGLE_VOICE_WORK", "/kaggle/working")
INPUT_DIR = os.environ.get("KAGGLE_VOICE_INPUT_DIR", "/kaggle/input")
MODEL_DIR = os.path.join(WORK, "voice_models")
KOKORO_DIR = os.path.join(MODEL_DIR, "kokoro")
WHISPER_DIR = os.path.join(MODEL_DIR, "faster-whisper")
LOG_DIR = os.environ.get("KAGGLE_VOICE_LOG_DIR", "/tmp/kaggle-voice-logs")
os.makedirs(LOG_DIR, exist_ok=True)
os.makedirs(WORK, exist_ok=True)
os.makedirs(KOKORO_DIR, exist_ok=True)
os.makedirs(WHISPER_DIR, exist_ok=True)

# Pinned pip versions (verify before bumping; avoids upstream release drift).
PIP_PACKAGES = [
    "kokoro-onnx==0.7.0",
    "onnxruntime==1.32.0",
    "faster-whisper==1.2.1",
    "fastapi==0.168.5",
    "uvicorn==0.58.0",
    "python-multipart==0.0.37",
    "numpy==2.5.5",
]

# Serveo publishes this Ed25519 host-key fingerprint:
# https://serveo.net/docs/ -> SHA256:GnmVK+70U6GqbupoV+gg7LnHHUsW1IjrK0cLqvDJxIk
# Pin the key instead of disabling host-key verification. If Serveo rotates its
# key, verify the new fingerprint in its docs before updating this line.
SERVEO_HOST_KEY = (
    "serveo.net ssh-ed25519 "
    "AAAAC3NzaC1lZDI1NTE5AAAAIGX8CMtRKSA58fmA3I6oat6+7Z6VUwGbzYUE5FVrA3g1"
)
SERVEO_HOST_KEY_FINGERPRINT = "SHA256:GnmVK+70U6GqbupoV+gg7LnHHUsW1IjrK0cLqvDJxIk"

# Idle self-shutdown (seconds; <=0 disables). Default 30 min.
IDLE_TIMEOUT_SECONDS = int(
    os.environ.get("KAGGLE_VOICE_IDLE_TIMEOUT_SECONDS")
    or os.environ.get("VOICE_IDLE_TIMEOUT_SECONDS")
    or "1800"
)

TUNNEL_RE = re.compile(r"https://[a-z0-9-]+\.(?:serveousercontent\.com|serveo\.net)")

RELEASE_BASE = (
    "https://github.com/thewh1teagle/kokoro-onnx/releases/download/"
    "model-files-v1.1"
)
# Preference order: fp32 first (measurably fastest on Kaggle CPU, acceptable
# audio), then int8, then fp16 as fallback. Override with
# KAGGLE_VOICE_KOKORO_MODEL to pin a specific model.
KOKORO_MODELS = [
    ("kokoro-v1.0.onnx", "fp32"),
    ("kokoro-v1.0.int8.onnx", "int8"),
    ("kokoro-v1.0.fp16.onnx", "fp16"),
]
SELECTED_KOKORO_MODEL = os.environ.get("KAGGLE_VOICE_KOKORO_MODEL")
VOICES_FILE = "voices-v1.0.bin"

MAX_TTS_CHARS = 5000
MAX_STT_MB = 25

DEFAULT_VOICE = "af_heart"
DEFAULT_LANG = "en-us"
DEFAULT_SPEED = 1.0
DEFAULT_FORMAT = "ogg"

JOB_TTL_SECONDS = 3600
MAX_JOBS = 200


def log(*args):
    print(*args, flush=True)


def run(cmd, timeout=None):
    if isinstance(cmd, list):
        return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    return subprocess.run(cmd, shell=True, capture_output=True, text=True, timeout=timeout)


def timed_download(url, out, timeout=1100):
    import httpx

    start = time.time()
    with httpx.Client(timeout=timeout, headers={"User-Agent": "opencode-kaggle-voice/1.0"},
                      follow_redirects=True) as c:
        r = c.get(url)
    r.raise_for_status()
    with open(out, "wb") as f:
        f.write(r.content)
    return round(time.time() - start, 3), len(r.content)


def apt_install(packages):
    pkgs = " ".join(packages)
    log(f"[setup] apt install {pkgs}")
    r = run(
        f"DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends {pkgs}",
        timeout=300,
    )
    if r.returncode != 0:
        log("[setup] apt lists stale; updating then retrying")
        r = run(
            "DEBIAN_FRONTEND=noninteractive apt-get update -qq && "
            f"DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends {pkgs}",
            timeout=360,
        )
        if r.returncode != 0:
            log("[setup] apt install warning:", (r.stderr or r.stdout or "")[-800:])
    return r.returncode


def pip_install(packages=PIP_PACKAGES, timeout=900):
    pkgs = " ".join(packages)
    log(f"[setup] pip install {pkgs}")
    r = run(f"{sys.executable} -m pip install -q --disable-pip-version-check {pkgs}",
            timeout=timeout)
    if r.returncode != 0:
        log("[setup] pip install warning:", (r.stderr or r.stdout or "")[-1000:])
    return r.returncode


def download_asset(url, out, label):
    if os.path.exists(out) and os.path.getsize(out) > 1_000_000:
        log(f"[setup] {label} reused ({os.path.getsize(out)} bytes)")
        return True, 0.0
    try:
        ds, nbytes = timed_download(url, out)
        log(f"[setup] {label} downloaded {nbytes} bytes in {ds}s")
        return True, ds
    except Exception as e:
        log(f"[setup] {label} download failed: {e}")
        return False, None


def find_input_file(filename, input_dir=None):
    root = input_dir or INPUT_DIR
    if not root or not os.path.isdir(root):
        return None
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames.sort()
        if filename in filenames:
            candidate = os.path.join(dirpath, filename)
            try:
                if os.path.getsize(candidate) > 0:
                    return candidate
            except OSError:
                pass
    return None


def find_whisper_model_dir(input_dir=None):
    """Find a faster-whisper CTranslate2 model directory in /kaggle/input."""
    root = input_dir or INPUT_DIR
    if not root or not os.path.isdir(root):
        return None
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames.sort()
        if "model.bin" in filenames and "config.json" in filenames:
            return dirpath
    return None


def ensure_model_asset(filename, out, label, min_bytes, url_base=RELEASE_BASE):
    """Reuse working copy, copy from an attached Kaggle Dataset, or download."""
    if os.path.exists(out) and os.path.getsize(out) > min_bytes:
        log(f"[setup] {label} reused ({os.path.getsize(out)} bytes)")
        return True, "working"
    src = find_input_file(filename)
    if src:
        try:
            os.makedirs(os.path.dirname(out), exist_ok=True)
            shutil.copyfile(src, out)
            log(f"[setup] {label} copied from dataset {src} ({os.path.getsize(out)} bytes)")
            return True, "dataset"
        except Exception as e:
            log(f"[setup] {label} dataset copy failed: {e}")
    ok, _ = download_asset(f"{url_base}/{filename}", out, label)
    return ok, "download"


def build_ssh_command(local_port, known_hosts_path):
    """Build the Serveo SSH command with pinned host-key verification."""
    return [
        "ssh", "-T",
        "-o", "StrictHostKeyChecking=yes",
        "-o", "UpdateHostKeys=no",
        "-o", f"UserKnownHostsFile={known_hosts_path}",
        "-o", "GlobalKnownHostsFile=/dev/null",
        "-o", "HostKeyAlgorithms=ssh-ed25519",
        "-o", "LogLevel=ERROR",
        "-o", "ConnectTimeout=15",
        "-o", "TCPKeepAlive=yes",
        "-o", "ServerAliveInterval=10",
        "-o", "ServerAliveCountMax=2",
        "-o", "ExitOnForwardFailure=yes",
        "-R", f"80:127.0.0.1:{local_port}",
        "serveo.net",
    ]


def write_known_hosts(path):
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        f.write(SERVEO_HOST_KEY + "\n")
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass
    return path


class Tunnel:
    def __init__(self, local_port):
        self.local_port = local_port
        self.url = None
        self.proc = None
        self.logf = None
        self.last_lines = []
        self.lock = threading.Lock()
        self._ready = threading.Event()
        self._reader = None

    def alive(self):
        return self.proc is not None and self.proc.poll() is None and bool(self.url)

    def stop(self):
        self.url = None
        self._ready.clear()
        old = self.proc
        self.proc = None
        if old is not None:
            try:
                if old.poll() is None:
                    old.terminate()
                    try:
                        old.wait(timeout=3)
                    except Exception:
                        old.kill()
            except Exception:
                pass
        try:
            if self.logf:
                self.logf.close()
        except Exception:
            pass
        self.logf = None

    def start(self, timeout=60):
        self.stop()
        logf = open(os.path.join(LOG_DIR, f"tunnel-{self.local_port}.log"), "a")
        self.logf = logf
        logf.write(f"\n--- start {time.strftime('%Y-%m-%d %H:%M:%S')} ---\n")
        logf.flush()
        cmd = build_ssh_command(self.local_port, os.path.join(LOG_DIR, "serveo_known_hosts"))
        write_known_hosts(os.path.join(LOG_DIR, "serveo_known_hosts"))
        proc = subprocess.Popen(cmd, stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                text=True, bufsize=1)
        self.proc = proc
        self.url = None
        self._ready.clear()

        def reader():
            try:
                for line in proc.stdout:
                    clean = re.sub(r"\x1b\[[0-9;]*m", "", line).strip()
                    if clean:
                        with self.lock:
                            self.last_lines.append(clean)
                            self.last_lines = self.last_lines[-60:]
                        try:
                            logf.write(clean + "\n")
                            logf.flush()
                        except Exception:
                            pass
                        m = TUNNEL_RE.search(clean)
                        if m and self.proc is proc and not self._ready.is_set():
                            if m.group(0).rstrip("/") != "https://serveo.net":
                                self.url = m.group(0)
                                self._ready.set()
            except Exception:
                pass

        self._reader = threading.Thread(target=reader, daemon=True)
        self._reader.start()
        deadline = time.time() + timeout
        while time.time() < deadline:
            if self._ready.wait(0.5):
                return self.url
            if proc.poll() is not None:
                time.sleep(0.3)
                break
        with self.lock:
            tail = "\n".join(self.last_lines[-15:])
        self.stop()
        raise RuntimeError(f"serveo tunnel port {self.local_port} did not produce URL\n{tail}")


TOKEN = secrets.token_hex(32)

# Periodically verify the public tunnel URL from inside the kernel so a stale
# Serveo route (HTTP 502 while the SSH process still looks alive) triggers a
# reconnect instead of silently breaking voice requests.
TUNNEL_PROBE_INTERVAL_SECONDS = float(
    os.environ.get("KAGGLE_VOICE_TUNNEL_PROBE_INTERVAL", "15") or "15"
)
TUNNEL_PROBE_FAILURES = max(1, int(
    os.environ.get("KAGGLE_VOICE_TUNNEL_PROBE_FAILURES", "3") or "3"
))


def constant_time_compare(a, b):
    return hashlib.sha256(str(a or "").encode()).digest() == hashlib.sha256(str(b or "").encode()).digest()


def probe_public_health(url, timeout=8):
    """End-to-end check that the public tunnel URL reaches this API."""
    if not url:
        return False, "no url"
    req = urllib.request.Request(
        str(url).rstrip("/") + "/health",
        headers={
            "Authorization": f"Bearer {TOKEN}",
            "User-Agent": "kaggle-voice-health-probe",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as res:
            status = getattr(res, "status", None) or res.getcode()
            body = res.read(4096)
        if status != 200:
            return False, f"HTTP {status}"
        data = json.loads(body.decode("utf-8", "replace"))
        if isinstance(data, dict) and data.get("ok") is True:
            return True, "ok"
        return False, "unexpected health payload"
    except urllib.error.HTTPError as e:
        try:
            e.close()
        except Exception:
            pass
        return False, f"HTTP {e.code}"
    except Exception as e:
        return False, type(e).__name__


# ---------- Jobs (async) ----------

jobs = {}
jobs_lock = threading.Lock()
executor = ThreadPoolExecutor(max_workers=2)


def _job_create():
    with jobs_lock:
        if len(jobs) >= MAX_JOBS:
            # drop oldest
            oldest = min(jobs, key=lambda k: jobs[k]["created_at"])
            del jobs[oldest]
        jid = uuid.uuid4().hex
        jobs[jid] = {"status": "queued", "created_at": time.time(),
                     "result": None, "error": None, "media_type": None}
        return jid


def _job_set(jid, status, result=None, error=None, media_type=None):
    with jobs_lock:
        j = jobs.get(jid)
        if not j:
            return
        j["status"] = status
        j["result"] = result
        j["error"] = error
        j["media_type"] = media_type


def decode_audio_to_pcm(in_path):
    out_path = in_path + ".pcm"
    r = run(["ffmpeg", "-y", "-i", in_path, "-ar", "16000", "-ac", "1",
             "-f", "s16le", out_path, "-loglevel", "error"], timeout=120)
    if r.returncode != 0 or not os.path.exists(out_path):
        raise RuntimeError("audio decode failed")
    try:
        with open(out_path, "rb") as f:
            pcm = f.read()
    finally:
        try:
            if os.path.exists(out_path):
                os.remove(out_path)
        except Exception:
            pass
    return pcm


def _run_stt_job(jid, in_path, language):
    try:
        import numpy as np
        pcm = decode_audio_to_pcm(in_path)
        audio = np.frombuffer(pcm, dtype=np.int16).astype(np.float32) / 32768.0
        import time as _t
        t0 = _t.time()
        whisper_model = G_STATE["whisper"]
        segments, info = whisper_model.transcribe(
            audio, beam_size=1, vad_filter=False, language=language or None)
        text = " ".join(seg.text for seg in segments).strip()
        dur = round(_t.time() - t0, 3)
        _job_set(jid, "done",
                 result={"text": text,
                         "language": getattr(info, "language", None) or "",
                         "duration": round(getattr(info, "duration", 0) or 0, 3),
                         "transcribe_seconds": dur})
    except Exception as e:
        _job_set(jid, "error", error=str(e)[:300])
    finally:
        try:
            if os.path.exists(in_path):
                os.remove(in_path)
        except Exception:
            pass


def _run_tts_job(jid, text, voice, speed, lang, fmt):
    try:
        import numpy as np
        kokoro = G_STATE["kokoro"]
        samples, sample_rate = kokoro.create(text, voice=voice, speed=speed, lang=lang)
        pcm = (np.clip(samples, -1.0, 1.0) * 32767).astype("<i2").tobytes()

        wav_path = os.path.join(LOG_DIR, f"tts_job_{jid}.wav")
        import wave
        with wave.open(wav_path, "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(int(sample_rate))
            w.writeframes(pcm)

        out_path = wav_path
        media_type = "audio/wav"
        if fmt == "ogg":
            out_path = wav_path + ".ogg"
            r = run(["ffmpeg", "-y", "-i", wav_path, "-c:a", "libopus", "-b:a", "32k",
                     "-ac", "1", "-ar", "48000", out_path, "-loglevel", "error"], timeout=120)
            if r.returncode != 0 or not os.path.exists(out_path):
                raise RuntimeError("ogg encode failed")
            media_type = "audio/ogg"
        elif fmt == "mp3":
            out_path = wav_path + ".mp3"
            r = run(["ffmpeg", "-y", "-i", wav_path, "-c:a", "libmp3lame", "-b:a", "64k",
                     out_path, "-loglevel", "error"], timeout=120)
            if r.returncode != 0 or not os.path.exists(out_path):
                raise RuntimeError("mp3 encode failed")
            media_type = "audio/mpeg"

        with open(out_path, "rb") as f:
            audio = f.read()
        _job_set(jid, "done", result={"audio": audio, "media_type": media_type,
                                      "format": fmt}, media_type=media_type)
    except Exception as e:
        _job_set(jid, "error", error=str(e)[:300])
    finally:
        for p in (os.path.join(LOG_DIR, f"tts_job_{jid}.wav"),
                  os.path.join(LOG_DIR, f"tts_job_{jid}.wav.ogg"),
                  os.path.join(LOG_DIR, f"tts_job_{jid}.wav.mp3")):
            try:
                if os.path.exists(p):
                    os.remove(p)
            except Exception:
                pass


def _idle_expired(last_activity, now, timeout_seconds):
    if timeout_seconds <= 0 or not last_activity:
        return False
    return (now - float(last_activity)) >= timeout_seconds


def _has_active_jobs():
    with jobs_lock:
        return any(j.get("status") in ("queued", "running") for j in jobs.values())


G_STATE = {}


def build_app(state):
    from fastapi import FastAPI, Request, UploadFile, File, Form
    from fastapi.responses import JSONResponse, Response

    app = FastAPI()

    @app.middleware("http")
    async def auth_middleware(request: Request, call_next):
        auth = request.headers.get("authorization", "")
        expected = f"Bearer {TOKEN}"
        if not constant_time_compare(auth, expected):
            return JSONResponse({"error": "unauthorized"}, status_code=401)
        # Health checks do not count as voice activity for idle shutdown.
        if request.url.path != "/health":
            state["last_activity"] = time.time()
        return await call_next(request)

    @app.get("/health")
    async def health():
        return {
            "ok": True,
            "tts_provider": "kokoro-onnx",
            "tts_model": state["kokoro_model"],
            "tts_threads": TTS_THREADS,
            "voices": state["voices"],
            "voices_count": len(state["voices"]),
            "stt_model": "faster-whisper-base",
            "models_dir": MODEL_DIR,
            "kokoro_loaded": state["kokoro"] is not None,
            "whisper_loaded": state["whisper"] is not None,
            "jobs_queued": sum(1 for j in jobs.values() if j["status"] in ("queued", "running")),
        }

    @app.post("/stt")
    async def stt(file: UploadFile = File(...), language: str | None = Form(None)):
        contents = await file.read()
        if len(contents) > MAX_STT_MB * 1024 * 1024:
            return JSONResponse({"error": f"file exceeds {MAX_STT_MB} MB cap"},
                                status_code=400)
        if not contents:
            return JSONResponse({"error": "empty file"}, status_code=400)
        jid = _job_create()
        in_path = os.path.join(LOG_DIR, f"stt_in_{jid}")
        with open(in_path, "wb") as f:
            f.write(contents)
        # mark running
        with jobs_lock:
            j = jobs.get(jid)
            if j:
                j["status"] = "running"
        loop = asyncio.get_event_loop()
        loop.run_in_executor(executor, _run_stt_job, jid, in_path, language)
        return JSONResponse({"job_id": jid, "status": "queued"}, status_code=202)

    @app.post("/tts")
    async def tts(request: Request):
        try:
            data = await request.json()
        except Exception:
            return JSONResponse({"error": "invalid JSON body"}, status_code=400)
        text = str(data.get("text", "")).strip()
        if not text:
            return JSONResponse({"error": "text is required"}, status_code=400)
        if len(text) > MAX_TTS_CHARS:
            return JSONResponse({"error": f"text exceeds {MAX_TTS_CHARS} char cap"},
                                status_code=400)
        voice = str(data.get("voice") or DEFAULT_VOICE).strip() or DEFAULT_VOICE
        try:
            speed = float(data.get("speed") or DEFAULT_SPEED)
        except Exception:
            speed = DEFAULT_SPEED
        lang = str(data.get("lang") or DEFAULT_LANG).strip() or DEFAULT_LANG
        fmt = str(data.get("format") or DEFAULT_FORMAT).strip().lower()
        if fmt not in ("wav", "ogg", "mp3"):
            return JSONResponse({"error": f"unsupported format: {fmt}"}, status_code=400)

        kokoro = state["kokoro"]
        if kokoro is None:
            return JSONResponse({"error": "TTS model not loaded"}, status_code=500)
        available = state["voices"] or []
        if voice not in available:
            voice = DEFAULT_VOICE if DEFAULT_VOICE in available else (available[0] if available else voice)

        jid = _job_create()
        with jobs_lock:
            j = jobs.get(jid)
            if j:
                j["status"] = "running"
        loop = asyncio.get_event_loop()
        loop.run_in_executor(executor, _run_tts_job, jid, text, voice, speed, lang, fmt)
        return JSONResponse({"job_id": jid, "status": "queued", "format": fmt}, status_code=202)

    @app.get("/jobs/{job_id}")
    async def job_status(job_id: str):
        with jobs_lock:
            j = jobs.get(job_id)
        if not j:
            return JSONResponse({"error": "unknown job"}, status_code=404)
        out = {"status": j["status"]}
        if j["status"] == "done":
            r = j["result"] or {}
            out["result"] = {k: v for k, v in r.items() if k != "audio"}
        if j["status"] == "error":
            out["error"] = j["error"]
        return out

    @app.get("/jobs/{job_id}/audio")
    async def job_audio(job_id: str):
        with jobs_lock:
            j = jobs.get(job_id)
        if not j:
            return JSONResponse({"error": "unknown job"}, status_code=404)
        if j["status"] != "done" or not j["result"]:
            return JSONResponse({"error": "audio not ready"}, status_code=409)
        res = j["result"]
        headers = {"X-Audio-Format": res.get("format", "ogg"),
                   "Content-Length": str(len(res["audio"]))}
        return Response(content=res["audio"], media_type=res["media_type"], headers=headers)

    return app


async def _wait_for_public_health(url, timeout):
    deadline = time.time() + max(0, timeout)
    reason = "not checked"
    while True:
        ok, reason = await asyncio.to_thread(probe_public_health, url)
        if ok:
            return True, reason
        if time.time() >= deadline:
            return False, reason
        await asyncio.sleep(2)


async def _start_verified_tunnel(tunnel, start_timeout=45, probe_timeout=30, attempts=3):
    last_err = "unknown"
    for attempt in range(1, attempts + 1):
        try:
            url = await asyncio.to_thread(tunnel.start, start_timeout)
            ok, reason = await _wait_for_public_health(url, probe_timeout)
            if ok:
                return url
            last_err = f"public health probe failed ({reason})"
        except Exception as e:
            last_err = str(e)[:200]
        log(f"[tunnel] start attempt {attempt}/{attempts} failed: {last_err}")
        try:
            tunnel.stop()
        except Exception:
            pass
        if attempt < attempts:
            await asyncio.sleep(min(5 * attempt, 15))
    raise RuntimeError(f"serveo tunnel port {tunnel.local_port} failed verification: {last_err}")


async def supervise_tunnel(tunnel):
    last_url = tunnel.url
    probe_failures = 0
    while True:
        await asyncio.sleep(TUNNEL_PROBE_INTERVAL_SECONDS)
        if tunnel.alive():
            ok, reason = await asyncio.to_thread(probe_public_health, tunnel.url)
            if ok:
                probe_failures = 0
                continue
            probe_failures += 1
            log(f"[tunnel] public health probe failed ({reason}) [{probe_failures}/{TUNNEL_PROBE_FAILURES}]")
            if probe_failures < TUNNEL_PROBE_FAILURES:
                continue
            log("[tunnel] tunnel unresponsive; restarting")
            probe_failures = 0
            tunnel.stop()
        else:
            log(f"[tunnel] port {tunnel.local_port} process exited; reconnecting")
        try:
            url = await _start_verified_tunnel(tunnel)
            log(f"[tunnel] port {tunnel.local_port} reconnected: {url}")
            if url != last_url:
                last_url = url
                log(f"VOICE_API_URL={url}")
        except Exception as e:
            log(f"[tunnel] reconnect failed: {str(e)[:200]}")


async def main():
    log("[setup] installing system packages (espeak-ng ffmpeg)")
    apt_install(["espeak-ng", "ffmpeg"])

    log("[setup] installing pip packages")
    pip_install(PIP_PACKAGES)

    models_preexisting = 0
    chosen_model = None
    # Env-pinned model first (if set), then the preference order, with fallback
    # if the pinned/download fails. Never duplicates the pinned model.
    if SELECTED_KOKORO_MODEL:
        preferred = [(SELECTED_KOKORO_MODEL, "env")]
    else:
        preferred = []
    models_to_try = preferred + [m for m in KOKORO_MODELS if m[0] != SELECTED_KOKORO_MODEL]
    for model_name, precision in models_to_try:
        out = os.path.join(KOKORO_DIR, model_name)
        ok, source = ensure_model_asset(model_name, out, model_name, 1_000_000)
        if source in ("working", "dataset"):
            models_preexisting += 1
        if ok:
            chosen_model = model_name
            break
    if chosen_model is None:
        raise RuntimeError("failed to download any kokoro model")

    vout = os.path.join(KOKORO_DIR, VOICES_FILE)
    vok, vsource = ensure_model_asset(VOICES_FILE, vout, VOICES_FILE, 100_000)
    if not vok or not (os.path.exists(vout) and os.path.getsize(vout) > 100_000):
        raise RuntimeError("failed to obtain kokoro voices file")
    if vsource in ("working", "dataset"):
        models_preexisting += 1

    log("[setup] loading kokoro-onnx + faster-whisper")
    from kokoro_onnx import Kokoro
    kokoro = Kokoro(os.path.join(KOKORO_DIR, chosen_model),
                    os.path.join(KOKORO_DIR, VOICES_FILE))
    try:
        voices = kokoro.get_voices() or []
    except Exception:
        voices = [DEFAULT_VOICE]

    from faster_whisper import WhisperModel
    whisper_model_dir = find_whisper_model_dir()
    if whisper_model_dir:
        log(f"[setup] faster-whisper model from dataset: {whisper_model_dir}")
        whisper = WhisperModel(whisper_model_dir, device="cpu", compute_type="int8",
                               cpu_threads=2, num_workers=1)
    else:
        whisper = WhisperModel("base", device="cpu", compute_type="int8",
                               download_root=WHISPER_DIR, cpu_threads=2,
                               num_workers=1)

    G_STATE["kokoro"] = kokoro
    G_STATE["whisper"] = whisper

    state = {"kokoro": kokoro, "whisper": whisper,
             "kokoro_model": chosen_model, "voices": voices,
             "last_activity": time.time()}
    app = build_app(state)

    import uvicorn
    config = uvicorn.Config(app, host=API_HOST, port=API_PORT,
                            log_level="warning", access_log=False)
    server = uvicorn.Server(config)
    api_task = asyncio.create_task(server.serve())
    deadline = time.time() + 30
    while time.time() < deadline:
        s = socket.socket()
        s.settimeout(0.5)
        try:
            s.connect((API_HOST, API_PORT))
            s.close()
            break
        except Exception:
            s.close()
            await asyncio.sleep(0.2)

    log("[setup] starting serveo tunnel")
    tunnel = Tunnel(API_PORT)
    url = await _start_verified_tunnel(tunnel, start_timeout=60, probe_timeout=45, attempts=3)
    log(f"VOICE_API_URL={url}")
    log(f"VOICE_API_TOKEN={TOKEN}")
    log(f"READY=1")
    log(f"MODELS_PREEXISTING={models_preexisting}")
    log(f"KOKORO_MODEL={chosen_model}")

    asyncio.create_task(supervise_tunnel(tunnel))

    while True:
        await asyncio.sleep(15)
        if api_task.done():
            try:
                api_task.result()
            except Exception as e:
                log("[server] uvicorn crashed:", str(e)[:300])
                api_task = asyncio.create_task(server.serve())
        if _idle_expired(state.get("last_activity", time.time()), time.time(), IDLE_TIMEOUT_SECONDS) and not _has_active_jobs():
            idle_for = round(time.time() - state.get("last_activity", time.time()), 1)
            log(f"IDLE_SHUTDOWN idle_for={idle_for}s timeout={IDLE_TIMEOUT_SECONDS}s")
            tunnel.stop()
            server.should_exit = True
            try:
                await asyncio.wait_for(api_task, timeout=10)
            except Exception:
                pass
            return


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except Exception as exc:
        import traceback
        traceback.print_exc()
        log("FATAL:", str(exc)[:1000])
        sys.exit(1)
