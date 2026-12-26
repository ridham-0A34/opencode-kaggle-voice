---
name: kaggle-voice
description: "Kaggle CPU-hosted STT+TTS voice service: host helper, Telegram bot integration, and skill docs. Triggers: kaggle-voice, voice STT/TTS, /voice command, Kaggle kernel."
---

# kaggle-voice — Kaggle CPU-hosted STT+TTS voice service

## What it does

Runs a private, CPU-only Kaggle kernel serving STT (faster-whisper) and TTS (kokoro-onnx ONNX) over HTTP, cold-started lazily on first voice request from the Termux host. The OpenCode Telegram bot routes STT/TTS through it when no provider keys are configured, so voice notes work end-to-end with no paid API keys.

## Architecture

```
Telegram user voice note
        │
        ▼
opencode-telegram-bot.mjs (host, Node)
        │ resolveVoiceConfig -> kaggle (default, keyless)
        ▼
kaggle-voice.mjs (host helper, Node built-ins only)
        │ ensureVoiceSession -> lazy cold start (single-flight)
        │ health retries -> resync markers -> relaunch only on dead Kaggle status
        │ POST /stt | /tts  (Authorization: Bearer <token>)
        ▼
Serveo SSH tunnel (public HTTPS terminated by Serveo -> 127.0.0.1:8000)
  SSH pins Serveo Ed25519 host key; StrictHostKeyChecking=yes
        ▼
kernel_service.py (Kaggle CPU kernel, Python 3.13)
   FastAPI + uvicorn on port 8000
   STT: faster-whisper base (int8, cpu), ffmpeg decode -> s16le PCM
          -> numpy float32 -> model.transcribe(array)  [bypasses PyAV decode_audio]
   TTS: kokoro-onnx (int8 ONNX, fp16/fp32 fallback) -> WAV -> ffmpeg OGG/MP3
   Auth: bearer token (constant-time compare), 401 otherwise
   Idle self-shutdown: 1800s default (health checks excluded; active jobs block exit)
   Markers: VOICE_API_URL, VOICE_API_TOKEN, READY=1, MODELS_PREEXISTING, KOKORO_MODEL
```

## Copied projects / model assets

- `thewh1teagle/kokoro-onnx` (MIT), release `model-files-v1.1`, assets downloaded into `/kaggle/working/voice_models/kokoro/` (or copied from an attached Kaggle Dataset under `/kaggle/input` first):
  - `kokoro-v1.0.int8.onnx` (114 MB, preferred), `kokoro-v1.0.fp16.onnx` (164 MB), `kokoro-v1.0.onnx` (326 MB) [fallback chain]
  - `voices-v1.0.bin` (28 MB, 54 voices incl. `af_heart`)
  - Download base: `https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.1/<asset>`
  - Usage copied from official example: `Kokoro(model_path, voices_path)` → `kokoro.create(text, voice="af_heart", speed=1.0, lang="en-us")`.
- `SYSTRAN/faster-whisper` (MIT): `WhisperModel("base", device="cpu", compute_type="int8", download_root=...)`; ffmpeg decodes audio to raw PCM → numpy float32 (bypasses PyAV). If `/kaggle/input` contains a CTranslate2 model dir (`model.bin` + `config.json`), it is loaded from there instead of downloading.
- Local `~/.local/bin/kaggle-browser.mjs` + kernel: SaveKernel/poll/log-SSE/tunnel-marker/session-persistence pattern; Serveo tunnel via `ssh -R 80:127.0.0.1:8000 serveo.net` with pinned host key; `KEY=value` markers with `flush=True`; supervisor auto-restarts tunnel and re-emits URL.

## Storage / caching

- Service code lives on host: helper `~/.local/bin/kaggle-voice*` and kernel source `~/.local/share/opencode-kaggle-voice/kernel_service.py`, pushed to Kaggle as a private CPU kernel on demand.
- Inside a running kernel, models are cached in `/kaggle/working/voice_models/{kokoro,faster-whisper}` and reused for every request while the kernel stays alive.
- Kaggle `/kaggle/working` does **not** survive a fresh kernel session (observed `MODELS_PREEXISTING=0`). Each cold start re-downloads Kokoro int8 ONNX (~114 MB) + voices (~28 MB) in ~2s from the GitHub release and faster-whisper base from HF; setup is ~30–40s, dominated by Kaggle scheduling (~3–5 min). Keeping the kernel running avoids cold starts until the idle timeout (30 min default) or Kaggle session timeout (~12h).
- Optional persistent model cache: attach a Kaggle Dataset containing `kokoro-v1.0.int8.onnx` (or fp16/fp32), `voices-v1.0.bin`, and optionally a faster-whisper CTranslate2 model directory. Configure `voice.kaggle.dataset` (bot config), `OPENCODE_KAGGLE_VOICE_DATASET` / `KAGGLE_VOICE_DATASET`, or `--dataset owner/dataset`. The helper sends it as `datasetDataSources` in `SaveKernel`; the kernel copies matching files from `/kaggle/input` into the working cache before falling back to downloads.
- Host session: `~/.local/share/opencode-kaggle-voice/session.json` (mode 600): `{slug, apiUrl, token, startedAt, updatedAt}`. The helper redacts the token from CLI/error output.
- Kernel logs: `/tmp/kaggle-voice-logs` inside the kernel (also holds pinned `serveo_known_hosts`, mode 600).
- Pinned kernel pip packages (PyPI metadata lists Python 3.13-compatible releases; unit-tested spec list): `kokoro-onnx==0.7.0`, `onnxruntime==1.32.0`, `faster-whisper==1.2.1`, `fastapi==0.168.5`, `uvicorn==0.58.0`, `python-multipart==0.0.37`, `numpy==2.5.5`.

## Kernel slug resolution

No hardcoded account/slug. First configured value wins:

1. CLI `--slug owner/slug` (`start`, `ensure`, `stt`, `tts`)
2. Env `OPENCODE_KAGGLE_VOICE_SLUG` / `KAGGLE_VOICE_SLUG`
3. Bot config `voice.kaggle.slug` (helper reads the same `OPENCODE_TELEGRAM_CONFIG`)
4. Saved session `slug`
5. `<kaggle-username>/opencode-voice`, username from `~/.kaggle/remote.json` or Kaggle `ListKernels`

Invalid slugs (`not owner/slug`) throw a clear error; unresolved slug errors with instructions. If explicit/env/config slug differs from the saved session's kernel, the helper ignores the old session and targets the configured slug without stopping the old kernel.

## Lazy cold start and recovery

- `ensureVoiceSession()` loads the saved session and checks `/health` with retries/exponential backoff (default attempts 3, base 500ms; env `OPENCODE_KAGGLE_VOICE_HEALTH_ATTEMPTS`, `OPENCODE_KAGGLE_VOICE_HEALTH_RETRY_MS`).
- If healthy, reuses it (warm path, no Kaggle call).
- If unhealthy: resyncs `apiUrl`/`token` from kernel log markers (tunnel supervisor re-emits `VOICE_API_URL`) and retries health. If still unhealthy, checks Kaggle status:
  - terminal/dead status (`COMPLETE`, `ERROR`, `CANCELLED`, `CANCELED`, `FAILED`, `STOPPED`, `KILLED`, `DEAD`, `TERMINATED`, etc.): stops/clears old session and relaunches with the target/saved slug;
  - `RUNNING`/alive/starting or unknown status: throws a clear non-destructive error and **never** stops/relaunches or clears the session;
  - status lookup failure: clear error, no relaunch.
- If absent: resolves slug, optionally passes `--dataset`, saves kernel source via `SaveKernel` (private, CPU-only, internet on, slug + `datasetDataSources`), polls status + log output until `VOICE_API_URL`/`VOICE_API_TOKEN`/`READY=1`, verifies `/health` with Bearer, saves session.
- Single-flight lock: concurrent calls share one launch/recovery. `onColdStart` (async) fires once when a launch begins.
- Cold start wall time is several minutes (Kaggle scheduling dominates; setup itself ~40s). Helper start timeout defaults to 900s (`--start-timeout`).
- Runtime `resyncOnce` after a failed voice request refreshes markers without stopping/restarting the kernel; persistent failure surfaces a recoverable error.

## Endpoints (kernel, bearer auth)

- `GET /health` → `{ok, tts_provider, tts_model, stt_model, models_dir, voices_count, kokoro_loaded, whisper_loaded, jobs_queued}`; does not refresh the idle timer.
- `POST /stt` multipart `file` (+ optional `language`), 25 MB cap → HTTP 202 `{job_id, status}`; transcription runs in a worker thread.
- `POST /tts` JSON `{text, voice?, speed?, lang?, format?}`, 5000 char cap, default `ogg` → HTTP 202 `{job_id, status, format}`; synthesis runs in a worker thread. Formats: `ogg` (libopus 32k), `wav`, `mp3` (libmp3lame 64k). Voice validated against available voices (fallback `af_heart`).
- `GET /jobs/{job_id}` → `{status: queued|running|done|error, result?}`; STT done result: `{text, language, duration, transcribe_seconds}`; TTS result metadata (format, media_type; audio excluded).
- `GET /jobs/{job_id}/audio` → TTS audio body; headers `X-Audio-Format`, `Content-Length`.
- Async job + polling is required because Serveo returns an empty 502 for any single HTTP response taking ~5s or longer; host helper polls every 0.75s (STT deadline 300s, TTS 240s).

## Host helper CLI (`~/.local/bin/kaggle-voice`)

Commands: `start [--slug owner/slug] [--dataset owner/dataset] [--timeout s] [--start-timeout s] | ensure | stop | status | sync | logs [--lines n] | stt <file> [--slug ...] [--dataset ...] [--language xx] | tts <text> [--slug ...] [--dataset ...] [--out file] [--format ogg|wav|mp3]`. Node built-ins only (fetch, FormData), Node v26. CPU-only (`enableGpu:false, enableTpu:false`, no machineShape), private, internet enabled.

Exports (for the bot): `ensureVoiceSession`, `voiceStt`, `voiceTts`, `voiceHealth`, `voiceStop`, `isVoiceWarm`, `loadSession`, `saveSession`, `resolveKernelSlug`, `normalizeKernelSlug`, `isDeadKernelStatus`.

## Bot integration (`opencode-telegram-bot.mjs`)

- `kaggle` is the keyless default for STT/TTS when no provider keys are configured; explicit `kaggle` supported.
- `resolveVoiceConfig()` exposes `kaggleSlug` / `kaggleDataset` (env or `voice.kaggle.*`); `transcribeVoiceBuffer` / `synthesizeSpeech` pass slug+dataset through to the helper so cold starts use bot config even if the helper's on-disk config differs.
- `ttsKaggle` calls `voiceTts(format:'ogg')` → returns `{buffer, mime:'audio/ogg', format:'ogg'}`.
- `sendVoiceNote(chatId, audioBuffer, opts)` default `{filename:'reply.mp3', mime:'audio/mpeg'}`; kaggle sends `reply.ogg`/`audio/ogg`. Existing providers keep MP3.
- `/voice` status shows `kaggle` when it is the resolved provider. `/voice on|off` unchanged. Cold-start notice sent once on first voice request; not repeated on warm path.
- Optional public Kokoro fallback is explicit opt-in: `voice.tts.kokoroFallback: true` or `KOKORO_TTS_FALLBACK=1`; off by default; only triggers when Kaggle TTS fails (sends speakable text to `pendrokar-kokoro-tts.hf.space`).
- `autoApprove` defaults to `false`; `--auto` is passed only when config `autoApprove === true`. Voice transcripts are echoed when auto-approve is off.

## Testing

- Mock suite: `tests/voice-test.mjs` (run from repo root: `node tests/voice-test.mjs`) — **148/148 pass**. Isolated: temp config/session/state + Kaggle token fixture, mocked `fetch`; no real Kaggle or Telegram calls; does not touch live state. Forces repo helper via `OPENCODE_TELEGRAM_VOICE_HELPER`.
- `node --check` passes for `bin/kaggle-voice.mjs`, `bin/opencode-telegram-bot.mjs`, `tests/voice-test.mjs`.
- Python unit tests: `tests/kernel_service_test.py` (helpers, pinned specs, SSH host-key options, dataset discovery, auth/idle/jobs, FastAPI endpoint validation). Host Termux has no Python; run on Python 3.11+ (e.g. Kaggle CPU) with `fastapi` + `httpx` for full endpoint tests.
- Live: `kaggle-voice start` → cold start (~3–5 min); `kaggle-voice tts` → verify OggS magic/size; `kaggle-voice stt` → verify transcript; timings recorded (a 278-char TTS request took ~45 s). Models re-download per fresh kernel session (`MODELS_PREEXISTING=0`) unless an attached dataset provides them; they are reused only while the kernel stays alive.

## Security / privacy / costs / terms

- Kaggle token (from `~/.kaggle/access_token`, mode 600) never logged or printed. The per-session voice API token is stored only in `session.json` (mode 600); the kernel emits it only in a private kernel-log marker for host discovery, and the helper redacts it (and `VOICE_API_TOKEN=...` markers) from CLI/error output. Errors redacted.
- Kernel is private, CPU-only, internet-enabled (Serveo needs outbound SSH).
- SSH host key verification: kernel writes Serveo's published Ed25519 key to `/tmp/kaggle-voice-logs/serveo_known_hosts` (mode 600) and uses `StrictHostKeyChecking=yes`, `HostKeyAlgorithms=ssh-ed25519`, `UpdateHostKeys=no`, `UserKnownHostsFile=<pinned file>`. Fingerprint: `SHA256:GnmVK+70U6GqbupoV+gg7LnHHUsW1IjrK0cLqvDJxIk`. Verify new fingerprint in Serveo docs before updating on rotation.
- **Serveo privacy:** Serveo terminates HTTPS and forwards requests, so it can observe decrypted audio/text/bearer token in transit. Its privacy policy logs incoming HTTP request URLs, may review them for abuse, and notes anonymous tunnel subdomains expose the connecting IP (the Kaggle kernel's egress IP here). This is not end-to-end private transport; do not send secrets through it.
- **Kaggle ToS:** verify current Kaggle Terms of Use before relying on a tunneled notebook API server; persistent/external service use may violate Kaggle terms and risk account limits/suspension.
- Optional Kokoro HF Space fallback (off by default) sends reply text to a public third-party Space.
- Costs: free public models (kokoro-onnx + faster-whisper), no provider API keys required. Kaggle session/idle limits apply; idle self-shutdown defaults to 1800s (`KAGGLE_VOICE_IDLE_TIMEOUT_SECONDS`, `<=0` disables).
- First cold start takes minutes; long TTS answers (>5000 chars) rejected; long voice files (>25 MB) rejected; long answers get text fallback per existing bot logic.
