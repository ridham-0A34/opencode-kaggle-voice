# opencode-kaggle-voice

CPU-only, keyless voice STT + TTS for the custom OpenCode Telegram bot, hosted on a private Kaggle kernel.

- **STT:** faster-whisper `base` (int8, CPU) — ffmpeg decodes voice notes to raw PCM → numpy.
- **TTS:** kokoro-onnx `kokoro-v1.0.int8.onnx` + `voices-v1.0.bin` (default voice `af_heart`, `en-us`) — WAV → OGG/Opus via ffmpeg.
- **Transport:** private Kaggle kernel (FastAPI/uvicorn, `enableGpu=false`, `enableTpu=false`, internet on) exposed through a Serveo SSH tunnel. Because Serveo drops single HTTP responses over ~5 s, STT/TTS use an **async job pattern**: `POST /stt|/tts` returns `202 {job_id}` immediately; the host polls `GET /jobs/{id}` and fetches audio from `GET /jobs/{id}/audio`.
- **No API keys required.** The Telegram bot auto-resolves to the Kaggle kernel when no provider keys are configured; OpenAI/Groq/ElevenLabs/Deepgram and a public Kokoro HF Space remain available as fallbacks. Voice notes → STT → OpenCode agent → spoken reply via Telegram `sendVoice`. No telephony.

## What it does

Incoming Telegram voice note → bot transcribes it (STT) → transcript runs through the same OpenCode session/queue as a text message → agent's answer is synthesized (TTS) and sent back as a voice note (`/voice on`, default on when TTS is configured). All provider API keys are optional; with none configured, STT and TTS both run on the private Kaggle CPU kernel.

## Architecture

```
Telegram user (voice note)
        │
        ▼
opencode-telegram-bot.mjs                 (host, Node built-ins only)
  /voice on|off|status, /model validation
  provider resolution: openai→groq→elevenlabs→deepgram→kaggle; kokoro fallback
        │  kaggle = default when no keys (keyless)
        ▼
kaggle-voice.mjs                          (host helper, Node built-ins only)
  ensureVoiceSession → lazy cold start (single-flight lock)
  ~/.local/share/opencode-kaggle-voice/session.json (mode 600):
    { slug, apiUrl, bearer token, startedAt, updatedAt }  (helper redacts token in output)
        │ POST /stt | /tts   (Authorization: Bearer <token>)
        ▼
Serveo SSH tunnel  (public HTTPS → 127.0.0.1:8000; response >~5 s → empty 502)
        ▼
kernel_service.py                         (Kaggle CPU kernel, Python 3.13)
  FastAPI + uvicorn on :8000, private, enableGpu=false, enableTpu=false, internet on
  STT: faster-whisper base int8 CPU; ffmpeg decode → s16le PCM → float32 → transcribe
  TTS: kokoro-onnx (int8 ONNX) → WAV → ffmpeg OGG (libopus 32k) / WAV / MP3 (64k)
  Auth: bearer token, constant-time compare; 401 otherwise
  Jobs: POST → 202 {job_id}; 2 worker threads; GET /jobs/{id}; GET /jobs/{id}/audio
  Markers: VOICE_API_URL, VOICE_API_TOKEN, READY=1, MODELS_PREEXISTING, KOKORO_MODEL
        ▼
Telegram sendVoice (OGG/Opus voice note) / plain text reply
```

## Verified live & known limitations

Verified live (Kaggle kernel + Serveo tunnel):
- Cold start wall time ~3–5 minutes, dominated by Kaggle scheduling; kernel setup itself ~30–40 s (`apt install espeak-ng ffmpeg`, pip install, ~142 MB model download).
- A 278-char TTS request took ~45 s end-to-end (synthesis + Serveo job polling).
- `kaggle-voice start` → `kaggle-voice tts` produces valid OggS audio; `kaggle-voice stt` returns a transcript; `kaggle-voice status` reports `kokoro-onnx` / `faster-whisper-base` loaded.

Known limitations:
- **Serveo caps any single response at ~5 s** (empty-body 502 above that), so job polling is required; the host polls every ~0.75 s (STT deadline 300 s, TTS 240 s).
- **Models are not persistent across fresh kernel sessions.** Each cold start downloads Kokoro int8 ONNX (~114 MB) + `voices-v1.0.bin` (~28 MB) from the GitHub release and faster-whisper `base` from Hugging Face into `/kaggle/working/voice_models`, reused only while the kernel stays alive (`MODELS_PREEXISTING=0` observed on a fresh session).
- Kernel stops at its Kaggle session timeout (~12 h); `kaggle-voice start` relaunches.
- TTS capped at 5000 chars; STT capped at 25 MB. Long answers fall back to text per existing bot logic.
- Requires outbound SSH (Serveo) and internet on both host and kernel.
- No telephony; no phone calls.

## Key facts (state correctly)

| Item | Value |
|------|-------|
| Kernel | private Kaggle CPU kernel, Python 3.13, `enableGpu=false`, `enableTpu=false`, internet enabled |
| STT model | faster-whisper `base`, `device="cpu"`, `compute_type="int8"`, ffmpeg raw PCM → numpy float32 |
| TTS model | kokoro-onnx `kokoro-v1.0.int8.onnx` + `voices-v1.0.bin`, default `af_heart` / `en-us` / 1.0x, default format `ogg` |
| Job pattern | `POST /stt|/tts` → HTTP 202 `{job_id}`; worker threads; `GET /jobs/{id}` and `/jobs/{id}/audio` |
| Serveo | drops single responses >~5 s → polling required |
| Models dir | `/kaggle/working/voice_models`, reused only while kernel alive; not persistent across fresh sessions |
| Cold start | ~3–5 min (Kaggle scheduling dominates; setup ~40 s) |
| Long TTS example | 278 chars took ~45 s |
| Auth | random bearer token per session; constant-time compare; 401 otherwise; emitted only as private kernel-log marker for host discovery (helper redacts it) |
| Session file | `~/.local/share/opencode-kaggle-voice/session.json` (mode 600) |
| API keys | none required for kaggle + kokoro fallback paths |
| Commands | `/voice on|off|status`; `/model` validates exact ref / shorthand (`hy4`) / unknown |
| Telegram reply | voice notes via `sendVoice` (OGG/Opus from kaggle; MP3 from other providers); text fallback |
| No telephony | correct |

## Repository tree

```
opencode-kaggle-voice/
├── README.md
├── config/
│   └── telegram-bot.example.json     # safe placeholder template (copy only if missing)
├── scripts/
│   └── install.sh                    # POSIX/bash installer (see below)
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
│   └── voice-test.mjs                # isolated mock suite (94/94)
├── THIRD_PARTY_NOTICES.md
└── .gitignore
```

## Requirements

- **Node.js 18+** (v26 tested on the host) — for `bin/` helpers, the bot, and tests (built-ins only; no npm install).
- **Kaggle kernel:** Python 3.13, `ffmpeg` (+ `espeak-ng`), pip packages `kokoro-onnx onnxruntime faster-whisper fastapi uvicorn python-multipart numpy` (installed by `kernel_service.py` at startup).
- **OpenCode CLI** (`opencode`) — required by `opencode-telegram` (`opencode run --format json`).
- **Kaggle account** + API token at `~/.kaggle/access_token` (mode 600).
- **Telegram bot token** (from @BotFather) and at least one allowed chat ID.
- Internet on the host and in the kernel (Serveo needs outbound SSH).
- No provider API keys required for the default keyless path.

## Install

### Via installer (`scripts/install.sh`)

```bash
cd ~/opencode-kaggle-voice
bash scripts/install.sh          # installs everything
bash scripts/install.sh --no-bot # skip Telegram bot files/config (kaggle-voice only)
```

The installer copies `bin/*` to `${HOME}/.local/bin`, `kernel_service.py` to
`${HOME}/.local/share/opencode-kaggle-voice/kernel_service.py`, skills to
`${HOME}/.config/opencode/skills/`, sets `755` on bin files and `600` on the kernel,
and copies `config/telegram-bot.example.json` to
`~/.config/opencode/telegram-bot.json` **only if missing** (mode 600) with a warning
to fill in the token/chat ID. It never overwrites existing config or session state,
and does not touch `~/.local/share/opencode-kaggle-voice/session.json`.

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
2. Edit `~/.config/opencode/telegram-bot.json`: set `token` and `allowedChats` (e.g. `[123456789]`). `workdir` defaults to `$HOME` (`"~"`).
3. Ensure `~/.kaggle/access_token` exists (mode 600) for the Kaggle kernel path.
4. Start the bot: `opencode-telegram start` (or `run` for foreground). Verify `opencode-telegram status` → running.
5. In Telegram: `/voice status` (STT/TTS resolve to `kaggle` with no keys), `/voice on`, then send a voice note. First voice request cold-starts the Kaggle kernel (~3–5 min).

## CLI usage

`kaggle-voice` (host helper for the Kaggle voice service):

```
kaggle-voice start [--slug owner/slug] [--timeout s] [--start-timeout s]
kaggle-voice ensure        # lazy warm/start, single-flight
kaggle-voice stop
kaggle-voice status
kaggle-voice sync          # refresh apiUrl/token from kernel log markers
kaggle-voice logs [lines]
kaggle-voice stt <file> [--language xx]
kaggle-voice tts <text> [--out file] [--format ogg|wav|mp3]
```

`opencode-telegram` (Telegram bot service manager):

```
opencode-telegram {start|stop|restart|status|logs [lines]|run}
```

Bot commands in Telegram: `/help`, `/new`, `/session`, `/status`, `/stop`, `/model provider/model|reset`, `/cd [path]`, `/voice on|off|status`.

## API endpoints (kernel, bearer auth)

- `GET /health` → `{ok, tts_provider, tts_model, stt_model, models_dir, voices_count, kokoro_loaded, whisper_loaded, jobs_queued}`
- `POST /stt` (multipart `file`, optional `language`, 25 MB cap) → `202 {job_id, status}`
- `POST /tts` (JSON `{text, voice?, speed?, lang?, format?}`, 5000 char cap, default `ogg`) → `202 {job_id, status, format}`
- `GET /jobs/{job_id}` → `{status: queued|running|done|error, result?, error?}`
- `GET /jobs/{job_id}/audio` → TTS audio body; headers `X-Audio-Format`, `Content-Length`

Auth header: `Authorization: Bearer <voice-api-token>` (from `session.json`; redacted by the host helper in logs/output).

## Environment variables

Host helper (`kaggle-voice.mjs`): `KAGGLE_ACCESS_TOKEN_FILE` (default `~/.kaggle/access_token`), `KAGGLE_API_TOKEN`, `OPENCODE_KAGGLE_VOICE_SESSION` (default `~/.local/share/opencode-kaggle-voice/session.json`), `OPENCODE_KAGGLE_VOICE_KERNEL`.

Telegram bot (`opencode-telegram-bot.mjs`): `OPENCODE_TELEGRAM_CONFIG` (default `~/.config/opencode/telegram-bot.json`), `OPENCODE_TELEGRAM_STATE_DIR`, plus STT/TTS keys `STT_API_KEY`, `TTS_API_KEY`, `OPENAI_API_KEY`, `GROQ_API_KEY`, `ELEVENLABS_API_KEY`, `DEEPGRAM_API_KEY`, `STT_PROVIDER`, `TTS_PROVIDER`, `STT_API_URL`, `TTS_API_URL`, `STT_MODEL`, `TTS_MODEL`, `STT_LANGUAGE`, `TTS_VOICE`, `KOKORO_TTS_API_URL`, `KOKORO_TTS_LANG`, `KOKORO_TTS_SPEED`.

## Testing

```bash
node tests/voice-test.mjs
```

Isolated mock suite (temp config/session/state + Kaggle token fixture, mocked `fetch`; no live Kaggle/Telegram calls): **94/94 pass**, exit 0. Also `node --check bin/*.mjs` passes.

## Security / privacy / cost

- Kaggle token (`~/.kaggle/access_token`, mode 600) is never logged or printed. The per-session voice API token is stored only in `session.json` (mode 600); the kernel emits it only as a private kernel-log marker (`VOICE_API_TOKEN=...`) for host discovery, and the host helper redacts both that marker and the saved token from all CLI/error output (`kaggle-voice logs` included). Errors are redacted.
- Kernel is private, CPU-only, internet-enabled. Bot token and Telegram `file.bot...` download URLs are never logged.
- Costs: free public models (kokoro-onnx + faster-whisper); no provider API keys required. Kaggle session limits apply (kernel stops at session timeout). Paid providers (OpenAI/Groq/ElevenLabs/Deepgram) and the public Kokoro HF Space are optional fallbacks subject to their own terms/rate limits.

## Troubleshooting

- **Serveo reconnect/sync:** the kernel supervisor auto-restarts the tunnel and re-emits `VOICE_API_URL`. Run `kaggle-voice sync` to refresh a saved session's URL/token from the latest log markers; `kaggle-voice logs` shows the kernel log tail.
- **Cold start:** first request takes minutes; subsequent requests reuse the warm kernel until its Kaggle timeout (~12 h).
- **401:** the saved `apiUrl`/`token` is stale; run `kaggle-voice sync` (resync from markers) or `kaggle-voice stop && kaggle-voice start`.
- **`/model hy4`:** shorthand resolves to a unique model list match (`opencode/hy4-flash-free`); ambiguous or unknown refs are rejected.
- **PyAV:** STT decodes audio with ffmpeg → raw PCM, bypassing `faster-whisper`'s PyAV `decode_audio` path.
- No telephony is supported.

## Third-party attribution

See `THIRD_PARTY_NOTICES.md` for kokoro-onnx (MIT), faster-whisper (MIT), `@breezystack/lamejs` v1.2.7 (LGPL-3.0, vendored), and model/voices download sources. This repo carries no `LICENSE` file; none is invented here.
