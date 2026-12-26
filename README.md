# opencode-telegram-voice

CPU-only, keyless voice STT + TTS for the custom OpenCode Telegram bot, hosted on a private Kaggle kernel.

- **STT:** faster-whisper `base` (int8, CPU) — ffmpeg decodes voice notes to raw PCM → numpy.
- **TTS:** kokoro-onnx `kokoro-v1.0.int8.onnx` + `voices-v1.0.bin` (default voice `af_heart`, `en-us`) — WAV → OGG/Opus via ffmpeg.
- **Transport:** private Kaggle kernel (FastAPI/uvicorn, `enableGpu=false`, `enableTpu=false`, internet on) exposed through a Serveo SSH tunnel. Because Serveo drops single HTTP responses over ~5 s, STT/TTS use an **async job pattern**: `POST /stt|/tts` returns `202 {job_id}` immediately; the host polls `GET /jobs/{id}` and fetches audio from `GET /jobs/{id}/audio`.
- **No API keys required.** The Telegram bot auto-resolves to the Kaggle kernel when no provider keys are configured; OpenAI/Groq/ElevenLabs/Deepgram remain available when keyed, and an opt-in public Kokoro HF Space fallback exists (default off; see privacy note).
- **Safe defaults:** Telegram `autoApprove` defaults to `false`; kernel slug is configurable (no hardcoded username); health failures retry without stopping a running kernel; Serveo SSH host key is pinned; kernel self-exits when idle. No telephony.

## What it does

Incoming Telegram voice note → bot transcribes it (STT) → transcript runs through the same OpenCode session/queue as a text message → agent's answer is synthesized (TTS) and sent back as a voice note (`/voice on`, default on when TTS is configured). With `autoApprove` off, the bot first echoes `🎙 Heard: …` so you can see the transcription, and OpenCode runs without `--auto`. All provider API keys are optional; with none configured, STT and TTS both run on the private Kaggle CPU kernel.

## Architecture

```
Telegram user (voice note)
        │
        ▼
opencode-telegram-bot.mjs                 (host, Node built-ins only)
  /voice on|off|status, /model validation
  autoApprove: explicit `true` only -> passes --auto to `opencode run`
  provider resolution: openai→groq→elevenlabs→deepgram→kaggle; optional opt-in Kokoro fallback
        │  kaggle = default when no keys (keyless)
        ▼
kaggle-voice.mjs                          (host helper, Node built-ins only)
  slug: --slug → env → bot config → saved session → Kaggle username/opencode-voice
  ensureVoiceSession → health retries → resync log markers → relaunch only if Kaggle says kernel is dead
  ~/.local/share/opencode-kaggle-voice/session.json (mode 600):
    { slug, apiUrl, bearer token, startedAt, updatedAt }  (helper redacts token in output)
        │ POST /stt | /tts   (Authorization: Bearer <token>)
        ▼
Serveo SSH tunnel  (public HTTPS terminated by Serveo → 127.0.0.1:8000; response >~5 s → empty 502)
  SSH client pins Serveo's Ed25519 host key (known_hosts mode 600, StrictHostKeyChecking=yes)
        ▼
kernel_service.py                         (Kaggle CPU kernel, Python 3.13)
  FastAPI + uvicorn on :8000, private, enableGpu=false, enableTpu=false, internet on
  Pinned pip packages; optional model cache copied from attached Kaggle Dataset (/kaggle/input)
  STT: faster-whisper base int8 CPU; ffmpeg decode → s16le PCM → float32 → transcribe
  TTS: kokoro-onnx (int8 ONNX) → WAV → ffmpeg OGG (libopus 32k) / WAV / MP3 (64k)
  Auth: bearer token, constant-time compare; 401 otherwise
  Jobs: POST → 202 {job_id}; 2 worker threads; GET /jobs/{id}; GET /jobs/{id}/audio
  Idle shutdown after 1800 s without API activity (/health excluded; active jobs delay exit)
  Markers: VOICE_API_URL, VOICE_API_TOKEN, READY=1, MODELS_PREEXISTING, KOKORO_MODEL
        ▼
Telegram sendVoice (OGG/Opus voice note) / plain text reply
```

## Verified live & known limitations

Verified live (Kaggle kernel + Serveo tunnel, before the review follow-up pins/cache):
- Cold start wall time ~3–5 minutes, dominated by Kaggle scheduling; kernel setup itself ~30–40 s (`apt install espeak-ng ffmpeg`, pip install, ~142 MB model download).
- A 278-char TTS request took ~45 s end-to-end (synthesis + Serveo job polling).
- `kaggle-voice start` → `kaggle-voice tts` produces valid OggS audio; `kaggle-voice stt` returns a transcript; `kaggle-voice status` reports `kokoro-onnx` / `faster-whisper-base` loaded.

Review follow-up changes (unit-tested with mocks; a fresh live cold start is recommended before relying on them):
- Pinned pip versions; dataset model reuse; idle shutdown; pinned Serveo host key; health retries and non-destructive recovery; configurable slug/dataset; `autoApprove: false` default; opt-in Kokoro fallback.

Known limitations:
- **Serveo caps any single response at ~5 s** (empty-body 502 above that), so job polling is required; the host polls every ~0.75 s (STT deadline 300 s, TTS 240 s).
- **Serveo is a third-party reverse proxy, not end-to-end private transport.** It terminates HTTPS, so it can observe decrypted API requests/responses (audio, text, bearer token). See [Security, privacy and terms](#security-privacy-and-terms).
- **Models are not persistent across fresh kernel sessions by default.** Each cold start downloads Kokoro int8 ONNX (~114 MB) + `voices-v1.0.bin` (~28 MB) from the GitHub release and faster-whisper `base` from Hugging Face into `/kaggle/working/voice_models`, reused only while the kernel stays alive (`MODELS_PREEXISTING=0` observed on a fresh session). Optionally attach a Kaggle Dataset of model files so startup copies from `/kaggle/input` instead of downloading.
- Kernel stops at its Kaggle session timeout (~12 h) and self-exits after 30 min idle by default (`KAGGLE_VOICE_IDLE_TIMEOUT_SECONDS`); the next voice request cold-starts it.
- TTS capped at 5000 chars; STT capped at 25 MB. Long answers fall back to text per existing bot logic.
- Requires outbound SSH (Serveo) and internet on both host and kernel.
- No telephony; no phone calls.

## Configuration

### Kernel slug and optional model dataset

Kernel slug is never hardcoded. Resolution order (first configured value wins):

1. CLI `--slug owner/slug` (on `start`, `ensure`, `stt`, `tts`)
2. Env `OPENCODE_KAGGLE_VOICE_SLUG` (or alias `KAGGLE_VOICE_SLUG`)
3. Bot config `voice.kaggle.slug` (the helper reads the same `OPENCODE_TELEGRAM_CONFIG` file)
4. Saved session `slug` in `~/.local/share/opencode-kaggle-voice/session.json`
5. `<kaggle-username>/opencode-voice`, where the username comes from `~/.kaggle/remote.json` or Kaggle `ListKernels`

If an explicit/env/config slug differs from the saved session's kernel, the helper targets the configured slug and leaves the old kernel alone. If no slug can be resolved, it errors with instructions rather than falling back to any hardcoded account.

Optional model dataset (for faster/offline cold starts):

- Set `voice.kaggle.dataset` in the bot config, env `OPENCODE_KAGGLE_VOICE_DATASET` (or `KAGGLE_VOICE_DATASET`), or CLI `--dataset owner/dataset`.
- Sent to Kaggle `SaveKernel` in `datasetDataSources: ["owner/dataset"]`.
- Put `kokoro-v1.0.int8.onnx` (or fp16/fp32), `voices-v1.0.bin`, and optionally a faster-whisper CTranslate2 model directory (`model.bin`, `config.json`, tokenizer files) anywhere in the dataset. At startup the kernel searches `/kaggle/input`, copies matching files into `/kaggle/working/voice_models`, and falls back to downloading anything missing. Attach only model files you trust.

### Telegram bot config

Copy `config/telegram-bot.example.json` (installer copies it only if missing) and edit `token` + `allowedChats` (mode 600). Key voice settings:

```json
"autoApprove": false,
"voice": {
  "enabled": true,
  "replyWithVoice": true,
  "kaggle": { "slug": "", "dataset": "" },
  "tts": { "provider": "auto", "kokoroFallback": false }
}
```

- `autoApprove` is `false` by default; the bot passes `--auto` to `opencode run` only when it is explicitly `true`.
- `voice.kaggle.slug` / `dataset` are optional (`""` means auto-resolve).
- `voice.tts.kokoroFallback` defaults to `false`. When explicitly `true` (or `KOKORO_TTS_FALLBACK=1`), a failed Kaggle TTS call sends the speakable reply text to the public Kokoro HF Space (`pendrokar-kokoro-tts.hf.space`) and returns its MP3 — only enable if you accept sending reply text to that third party.

## Key facts (state correctly)

| Item | Value |
|------|-------|
| Kernel | private Kaggle CPU kernel, Python 3.13, `enableGpu=false`, `enableTpu=false`, internet enabled |
| Kernel slug | configurable; default `<kaggle-username>/opencode-voice`; no hardcoded account |
| STT model | faster-whisper `base`, `device="cpu"`, `compute_type="int8"`, ffmpeg raw PCM → numpy float32 |
| TTS model | kokoro-onnx `kokoro-v1.0.int8.onnx` + `voices-v1.0.bin`, default `af_heart` / `en-us` / 1.0x, default format `ogg` |
| Job pattern | `POST /stt|/tts` → HTTP 202 `{job_id}`; worker threads; `GET /jobs/{id}` and `/jobs/{id}/audio` |
| Pinned kernel packages | `kokoro-onnx==0.7.0`, `onnxruntime==1.32.0`, `faster-whisper==1.2.1`, `fastapi==0.168.5`, `uvicorn==0.58.0`, `python-multipart==0.0.37`, `numpy==2.5.5` |
| Serveo | drops single responses >~5 s → polling required; HTTPS terminated by Serveo; SSH host key pinned |
| Serveo host key | `ssh-ed25519` fingerprint `SHA256:GnmVK+70U6GqbupoV+gg7LnHHUsW1IjrK0cLqvDJxIk` |
| Models dir | `/kaggle/working/voice_models`, reused while kernel alive; optional `/kaggle/input` dataset copy; not persistent across fresh sessions otherwise |
| Idle shutdown | `IDLE_TIMEOUT_SECONDS` default 1800 s; `/health` does not count as activity; active jobs block exit; env `KAGGLE_VOICE_IDLE_TIMEOUT_SECONDS` (<=0 disables) |
| Health recovery | retries with backoff (default 3 attempts, 500 ms base); relaunch only when Kaggle status is terminal; otherwise clear non-destructive error |
| Cold start | ~3–5 min (Kaggle scheduling dominates; setup ~40 s) |
| Long TTS example | 278 chars took ~45 s |
| Auth | random bearer token per session; constant-time compare; 401 otherwise; emitted only as private kernel-log marker for host discovery (helper redacts it) |
| Session file | `~/.local/share/opencode-kaggle-voice/session.json` (mode 600) |
| Telegram `autoApprove` | default `false` (explicit `true` required for `--auto`); voice transcript echoed when off |
| API keys | none required for Kaggle keyless path; Kokoro fallback opt-in and keyless |
| Commands | `/voice on|off|status`; `/model` validates exact ref / shorthand (`hy4`) / unknown |
| Telegram reply | voice notes via `sendVoice` (OGG/Opus from kaggle; MP3 from other providers); text fallback |
| No telephony | correct |

## Repository tree

```
opencode-telegram-voice/
├── LICENSE                           # MIT (project code; third-party notices below)
├── README.md
├── config/
│   └── telegram-bot.example.json     # safe placeholder template (autoApprove false)
├── scripts/
│   └── install.sh                    # portable installer with backups (see below)
├── bin/
│   ├── kaggle-voice                  # bash wrapper (755)
│   ├── kaggle-voice.mjs              # Node host helper / library (755)
│   ├── opencode-telegram             # bash service wrapper (755)
│   └── opencode-telegram-bot.mjs     # Node Telegram bot (755)
├── kernel_service.py                 # Kaggle CPU kernel source (600)
├── skills/
│   ├── kaggle-voice/
│   │   └── SKILL.md
│   └── telegram-voice/
│       ├── SKILL.md
│       └── scripts/
│           └── lamejs.js             # vendored @breezystack/lamejs v1.2.7 (LGPL-3.0)
├── tests/
│   ├── voice-test.mjs                # isolated mock suite (148/148)
│   └── kernel_service_test.py        # Python unit tests (no models/network)
├── docs/
│   └── kaggle-voice-verification.txt # live verification report (earlier pre-hardening run)
├── THIRD_PARTY_NOTICES.md
└── .gitignore
```

## Requirements

- **Node.js 18+** (v26 tested on the host) — for `bin/` helpers, the bot, and tests (built-ins only; no npm install).
- **Kaggle kernel:** Python 3.13, `ffmpeg` (+ `espeak-ng`), pinned pip packages below (installed by `kernel_service.py` at startup):
  `kokoro-onnx==0.7.0`, `onnxruntime==1.32.0`, `faster-whisper==1.2.1`, `fastapi==0.168.5`, `uvicorn==0.58.0`, `python-multipart==0.0.37`, `numpy==2.5.5`.
- **OpenCode CLI** (`opencode`) — required by `opencode-telegram` (`opencode run --format json`).
- **Kaggle account** + API token at `~/.kaggle/access_token` (mode 600).
- **Telegram bot token** (from @BotFather) and at least one allowed chat ID.
- Internet on the host and in the kernel (Serveo needs outbound SSH; optional dataset avoids model downloads).
- No provider API keys required for the default keyless path.

## Install

### Via installer (`scripts/install.sh`)

```bash
cd ~/opencode-telegram-voice
bash scripts/install.sh          # installs everything
bash scripts/install.sh --no-bot # skip Telegram bot files/config (kaggle-voice only)
```

The installer copies `bin/*` to `${HOME}/.local/bin`, `kernel_service.py` to
`${HOME}/.local/share/opencode-kaggle-voice/kernel_service.py`, skills to
`${HOME}/.config/opencode/skills/`, sets `755` on bin files and `600` on the kernel
and skill files, and copies `config/telegram-bot.example.json` to
`~/.config/opencode/telegram-bot.json` **only if missing** (mode 600) with a warning
to fill in the token/chat ID. Existing files that would change are first backed up
as `<file>.bak.<timestamp>` (same-second runs share a suffix). It never overwrites
existing config or session state, and does not touch
`~/.local/share/opencode-kaggle-voice/session.json`.

### Manual

```bash
mkdir -p ~/.local/bin ~/.local/share/opencode-kaggle-voice ~/.config/opencode/skills
cp bin/kaggle-voice bin/kaggle-voice.mjs bin/opencode-telegram bin/opencode-telegram-bot.mjs ~/.local/bin/
chmod 755 ~/.local/bin/kaggle-voice ~/.local/bin/kaggle-voice.mjs \
         ~/.local/bin/opencode-telegram ~/.local/bin/opencode-telegram-bot.mjs
cp kernel_service.py ~/.local/share/opencode-kaggle-voice/kernel_service.py
chmod 600 ~/.local/share/opencode-kaggle-voice/kernel_service.py
cp -r skills/kaggle-voice skills/telegram-voice ~/.config/opencode/skills/
# only if missing; then edit token + allowedChats:
[ -f ~/.config/opencode/telegram-bot.json ] || cp config/telegram-bot.example.json ~/.config/opencode/telegram-bot.json
chmod 600 ~/.config/opencode/telegram-bot.json
```

## Setup / config

1. Get a Telegram bot token from @BotFather and note your chat ID (e.g. via @userinfobot).
2. Edit `~/.config/opencode/telegram-bot.json`: set `token` and `allowedChats` (e.g. `[123456789]`). `workdir` defaults to `$HOME` (`"~"`). `autoApprove` is `false` unless you explicitly set it `true`.
3. Optionally set `voice.kaggle.slug` / `voice.kaggle.dataset`; otherwise the slug derives from your Kaggle account.
4. Ensure `~/.kaggle/access_token` exists (mode 600) for the Kaggle kernel path.
5. Start the bot: `opencode-telegram start` (or `run` for foreground). Verify `opencode-telegram status` → running.
6. In Telegram: `/voice status` (STT/TTS resolve to `kaggle` with no keys), `/voice on`, then send a voice note. First voice request cold-starts the Kaggle kernel (~3–5 min).

## CLI usage

`kaggle-voice` (host helper for the Kaggle voice service):

```
kaggle-voice start [--slug owner/slug] [--dataset owner/dataset] [--timeout s] [--start-timeout s]
kaggle-voice ensure        # lazy warm/start, single-flight
kaggle-voice stop
kaggle-voice status
kaggle-voice sync          # refresh apiUrl/token from kernel log markers
kaggle-voice logs [--lines n]
kaggle-voice stt <file> [--slug owner/slug] [--dataset owner/dataset] [--language xx]
kaggle-voice tts <text> [--slug owner/slug] [--dataset owner/dataset] [--out file] [--format ogg|wav|mp3]
```

`opencode-telegram` (Telegram bot service manager):

```
opencode-telegram {start|stop|restart|status|logs [lines]|run}
```

Bot commands in Telegram: `/help`, `/new`, `/session`, `/status`, `/stop`, `/model provider/model|reset`, `/cd [path]`, `/voice on|off|status`.

## API endpoints (kernel, bearer auth)

- `GET /health` → `{ok, tts_provider, tts_model, stt_model, models_dir, voices_count, kokoro_loaded, whisper_loaded, jobs_queued}` (does not refresh idle timer)
- `POST /stt` (multipart `file`, optional `language`, 25 MB cap) → `202 {job_id, status}`
- `POST /tts` (JSON `{text, voice?, speed?, lang?, format?}`, 5000 char cap, default `ogg`) → `202 {job_id, status, format}`
- `GET /jobs/{job_id}` → `{status: queued|running|done|error, result?, error?}`
- `GET /jobs/{job_id}/audio` → TTS audio body; headers `X-Audio-Format`, `Content-Length`

Auth header: `Authorization: Bearer <voice-api-token>` (from `session.json`; redacted by the host helper in logs/output).

## Environment variables

Host helper (`kaggle-voice.mjs`):
- `KAGGLE_ACCESS_TOKEN_FILE` (default `~/.kaggle/access_token`), `KAGGLE_API_TOKEN`
- `OPENCODE_KAGGLE_VOICE_SESSION` (default `~/.local/share/opencode-kaggle-voice/session.json`)
- `OPENCODE_KAGGLE_VOICE_KERNEL`, `OPENCODE_KAGGLE_REMOTE_CONFIG`, `OPENCODE_TELEGRAM_CONFIG`
- `OPENCODE_KAGGLE_VOICE_SLUG` / `KAGGLE_VOICE_SLUG`, `OPENCODE_KAGGLE_VOICE_DATASET` / `KAGGLE_VOICE_DATASET`
- `OPENCODE_KAGGLE_VOICE_HEALTH_ATTEMPTS` (default `3`), `OPENCODE_KAGGLE_VOICE_HEALTH_RETRY_MS` (default `500`)

Telegram bot (`opencode-telegram-bot.mjs`):
- `OPENCODE_TELEGRAM_CONFIG` (default `~/.config/opencode/telegram-bot.json`), `OPENCODE_TELEGRAM_STATE_DIR`
- `OPENCODE_KAGGLE_VOICE_SLUG` / `KAGGLE_VOICE_SLUG`, `OPENCODE_KAGGLE_VOICE_DATASET` / `KAGGLE_VOICE_DATASET`, `KOKORO_TTS_FALLBACK` (`1`/`true` enables opt-in fallback)
- Provider keys/overrides: `STT_API_KEY`, `TTS_API_KEY`, `OPENAI_API_KEY`, `GROQ_API_KEY`, `ELEVENLABS_API_KEY`, `DEEPGRAM_API_KEY`, `STT_PROVIDER`, `TTS_PROVIDER`, `STT_API_URL`, `TTS_API_URL`, `STT_MODEL`, `TTS_MODEL`, `STT_LANGUAGE`, `TTS_VOICE`, `KOKORO_TTS_API_URL`, `KOKORO_TTS_LANG`, `KOKORO_TTS_SPEED`
- Optional path overrides: `OPENCODE_TELEGRAM_VOICE_HELPER`, `OPENCODE_TELEGRAM_LAMEJS`

Kernel (`kernel_service.py`):
- `KAGGLE_VOICE_WORK` (default `/kaggle/working`), `KAGGLE_VOICE_INPUT_DIR` (default `/kaggle/input`), `KAGGLE_VOICE_LOG_DIR` (default `/tmp/kaggle-voice-logs`)
- `KAGGLE_VOICE_IDLE_TIMEOUT_SECONDS` (alias `VOICE_IDLE_TIMEOUT_SECONDS`; default `1800`; `<=0` disables idle shutdown)

## Testing

```bash
node tests/voice-test.mjs          # 148/148 pass
node --check bin/kaggle-voice.mjs bin/opencode-telegram-bot.mjs tests/voice-test.mjs
python3 tests/kernel_service_test.py   # on Python 3.11+ (fastapi/httpx optional)
```

`tests/voice-test.mjs` is isolated (temp config/session/state + Kaggle token fixture, mocked `fetch`; no live Kaggle/Telegram calls). It covers provider resolution, Telegram payloads, slug resolution, SaveKernel CPU-only/private/dataset/slug fields, health retries, resync, non-destructive errors, dead-kernel relaunch, `autoApprove` default, and opt-in Kokoro fallback.

`tests/kernel_service_test.py` covers pinned package specs, Serveo known_hosts + SSH options, auth/idle/job helpers, dataset asset discovery, and FastAPI endpoint validation (FastAPI `TestClient` tests skip automatically if unavailable). The Termux host has no Python; run it in a Python 3.11+ environment (e.g. a Kaggle CPU session) with `fastapi` + `httpx` for the endpoint tests.

## Security, privacy and terms

- **Kaggle Terms of Service:** this project runs a persistent HTTP API server inside a Kaggle kernel and exposes it via a tunnel. Verify the current [Kaggle Terms of Use](https://www.kaggle.com/terms) before using it beyond personal experimentation; using Kaggle resources as an always-on/public API backend may violate Kaggle's terms and put your Kaggle account at risk (limits, suspension). Kaggle session/usage limits apply; this is not a production hosting service.
- **Serveo is a third-party reverse proxy (no end-to-end privacy):** Serveo terminates HTTPS and forwards HTTP to the kernel, so it can observe decrypted API requests and responses — voice audio, transcript/TTS text, and the bearer token. Per Serveo's privacy policy, it logs incoming HTTP request URLs and may manually access them for abuse review (and notes that anonymous tunnel subdomains expose the connecting IP address; here that is the Kaggle kernel's egress IP). Treat the tunnel URL/token and voice content as exposed to Serveo; check Serveo's terms before use. Do not send secrets or regulated data through this path.
- **SSH host-key verification is pinned:** `kernel_service.py` writes Serveo's published Ed25519 host key (`SHA256:GnmVK+70U6GqbupoV+gg7LnHHUsW1IjrK0cLqvDJxIk`) to `/tmp/kaggle-voice-logs/serveo_known_hosts` (mode 600) and runs SSH with `StrictHostKeyChecking=yes`, `HostKeyAlgorithms=ssh-ed25519`, `UpdateHostKeys=no`, and that `UserKnownHostsFile`. `GlobalKnownHostsFile=/dev/null` only ignores unrelated system keys; verification is not disabled. If Serveo rotates its host key, verify the new fingerprint in Serveo's docs before updating `SERVEO_HOST_KEY`.
- **Secrets:** Kaggle token (`~/.kaggle/access_token`, mode 600) is never logged or printed. The per-session voice API token is stored only in `session.json` (mode 600); the kernel emits it only as a private kernel-log marker (`VOICE_API_TOKEN=...`) for host discovery, and the host helper redacts both that marker and the saved token from CLI/error output (`kaggle-voice logs` included). Bot token and Telegram `file.bot...` download URLs are never logged. Keep config, session files, and logs private.
- **Optional Kokoro HF Space fallback:** default off; when enabled, reply text is sent to the public `pendrokar-kokoro-tts.hf.space` Gradio Space (subject to its own availability and privacy terms).
- **Costs:** no provider API keys are required for the default Kaggle path; models are free/public. Paid providers (OpenAI/Groq/ElevenLabs/Deepgram) are optional and billed by those providers when configured.

## Troubleshooting

- **Health check fails transiently:** the helper retries `/health` with exponential backoff (3 attempts, 500 ms base by default), then resyncs tunnel markers from kernel logs and checks Kaggle status. A `RUNNING` kernel is never stopped/relaunched automatically; a clear error suggests `kaggle-voice sync` / `status` / `logs`. Only terminal Kaggle statuses (`COMPLETE`, `ERROR`, `CANCELLED`, etc.) trigger a relaunch.
- **Serveo reconnect/sync:** the kernel supervisor auto-restarts the tunnel and re-emits `VOICE_API_URL`. Run `kaggle-voice sync` to refresh a saved session's URL/token from the latest log markers; `kaggle-voice logs` shows the kernel log tail.
- **`Host key verification failed`:** Serveo may have rotated its SSH host key. Verify the new fingerprint from Serveo's official docs, then update `SERVEO_HOST_KEY` / `SERVEO_HOST_KEY_FINGERPRINT` in `kernel_service.py` and redeploy.
- **Slug error:** pass `--slug owner/slug`, set `OPENCODE_KAGGLE_VOICE_SLUG`, or set `voice.kaggle.slug` in the bot config. Invalid values must be `owner/slug`.
- **Cold start / idle shutdown:** first request after idle takes minutes; subsequent requests reuse the warm kernel until idle timeout (30 min default) or Kaggle session timeout (~12 h).
- **401:** the saved `apiUrl`/`token` is stale; run `kaggle-voice sync` (resync from markers) or `kaggle-voice stop && kaggle-voice start`.
- **`/model hy4`:** shorthand resolves to a unique model list match (`opencode/hy4-flash-free`); ambiguous or unknown refs are rejected.
- **PyAV:** STT decodes audio with ffmpeg → raw PCM, bypassing `faster-whisper`'s PyAV `decode_audio` path.
- No telephony is supported.

## Third-party attribution

See `THIRD_PARTY_NOTICES.md` for kokoro-onnx (MIT), faster-whisper (MIT), `@breezystack/lamejs` v1.2.7 (LGPL-3.0, vendored), and model/voices download sources. Project code is MIT-licensed (see `LICENSE`); third-party components remain under their own licenses.

A historical live verification report from an earlier run (before the hardening follow-up) is in `docs/kaggle-voice-verification.txt`.
