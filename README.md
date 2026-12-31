# opencode-telegram-voice

Keyless voice STT + TTS for the custom OpenCode Telegram bot: warm public Hugging Face Spaces by default, with a private CPU Kaggle kernel as automatic fallback.

- **STT (default):** public HF Space `https://openai-whisper.hf.space` (Whisper large-v3-turbo via Gradio API, answers in seconds; optional HF token from `~/.config/huggingface/token` adds ZeroGPU quota). Falls back automatically to the Kaggle kernel (`faster-whisper base`, int8, CPU) on any Space error/timeout.
- **TTS (default):** public HF Space `https://pendrokar-kokoro-tts.hf.space` (Kokoro, keyless; WAV → vendored LAME MP3). Falls back automatically to the Kaggle kernel (`kokoro-onnx` fp32 → int8 → fp16, default `af_heart`/`en-us`, OGG/Opus) on any Space error.
- **Optional API-key providers:** OpenAI / Groq / ElevenLabs / Deepgram are used first when configured (`STT_PROVIDER`/`TTS_PROVIDER` or config `voice.stt`/`voice.tts` + keys); with no keys, `auto` uses the HF Spaces above, then Kaggle as the last-resort fallback.
- **Kaggle fallback transport:** private CPU kernel (FastAPI/uvicorn, `enableGpu=false`, `enableTpu=false`, internet on) exposed through a Serveo SSH tunnel; async job pattern because Serveo caps single responses at ~5 s (`POST /stt|/tts` → `202 {job_id}`, `GET /jobs/{id}`, `GET /jobs/{id}/audio`). Kernel TTS: `kokoro-onnx` `kokoro-v1.0.onnx` + `voices-v1.0.bin`, threads `KAGGLE_VOICE_TTS_THREADS`/`TTS_THREADS` (default 2).
- **No API keys required.** `/health` also returns `voices` (array of 54 voice names), `voices_count`, `tts_threads`.
- **Telegram rate-limit resilience:** a `429` from Telegram (`parameters.retry_after`, which can be hours after a flagged edit loop) is never slept on inside a request. The bot records the flood deadline, fails fast, stops non-essential edits (cold-start view/dashboard), and queues final replies in `state.json` (last up to 5 per chat, mode 600) for ordered delivery once the limit clears. Runs release immediately instead of holding the per-chat lock for hours. The live dashboard auto-refreshes only while a session in its own family is active, at most every 15 s and 10 min total, skips unchanged text, and pauses on any 429 (`OPENCODE_TELEGRAM_DASH_REFRESH_MS`, `OPENCODE_TELEGRAM_DASH_MAX_TICKS`).
- **Cold-start live view:** when the idle-shut-down Kaggle kernel has to cold-start (or the voice tunnel is reconnecting), the bot keeps one Telegram message updated in place with a 5-step checklist (`Launch Kaggle kernel` → `Install packages` → `Load speech models` → `Open voice tunnel` → `Verify voice API`), percent, progress bar, and elapsed time. It finishes as `✅ Voice engine ready in m:ss` (auto-deleted after 10 s) or a failure message with the error; `/warm` and `/voice status` expose the same view/state. TTS replies, STT voice notes, and `/warm` all show it.
- **Safe defaults:** Telegram `autoApprove` defaults to `false`; kernel slug is configurable (no hardcoded username); health failures retry without stopping a running kernel; Serveo SSH host key is pinned; kernel self-exits when idle. No telephony.

## What it does

Incoming Telegram voice note → bot transcribes it (STT: HF Whisper Space, Kaggle fallback) → transcript runs through the same OpenCode session/queue as a text message → agent's answer is synthesized (TTS: HF Kokoro Space, Kaggle fallback; long replies chunked in order up to `maxVoiceChars`) and sent back as voice notes (`/voice on`, default on when TTS is configured). With `autoApprove` off, the bot first echoes `🎙 Heard: …` so you can see the transcription, and OpenCode runs without `--auto`. All provider API keys are optional; with none configured, STT and TTS use the HF Spaces and fall back to the private Kaggle CPU kernel only if a Space fails. Text messages that explicitly request a spoken reply (e.g. “explain everything in voice”, “send me a voice note”, “reply with a voice message”) are also answered with a synthesized voice note; plain status/fix messages that merely mention “voice” stay text replies.

## Architecture

```
Telegram user (voice note)
        │
        ▼
opencode-telegram-bot.mjs                 (host, Node built-ins only)
  /voice on|off|status, /model validation
  autoApprove: explicit `true` only -> passes --auto to `opencode run`
  STT provider auto: openai→groq→elevenlabs→deepgram (keyed, optional) → hf whisper space → kaggle fallback
  TTS provider auto: openai→elevenlabs→deepgram (keyed, optional) → kokoro HF space → kaggle fallback
        │  no keys = keyless HF Spaces primary, Kaggle automatic fallback
        ├──▶ HF Spaces: openai-whisper.hf.space (STT) · pendrokar-kokoro-tts.hf.space (TTS)
        ▼ (fallback only)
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
  TTS: kokoro-onnx (fp32 default; int8/fp16 fallback) → WAV → ffmpeg OGG (libopus 32k) / WAV / MP3 (64k); worker threads set by TTS_THREADS (default 2)
  Auth: bearer token, constant-time compare; 401 otherwise
  Jobs: POST → 202 {job_id}; worker threads (default 2, TTS_THREADS override); GET /jobs/{id}; GET /jobs/{id}/audio
  Idle shutdown configurable end-to-end (kernel default 1800 s; `--idle-timeout`, env `OPENCODE_KAGGLE_VOICE_IDLE_TIMEOUT_SECONDS`/`KAGGLE_VOICE_IDLE_TIMEOUT_SECONDS`, or bot config `voice.kaggle.idleTimeoutSeconds`; `/health` excluded; active jobs delay exit)
  Tunnel watchdog: kernel probes the public tunnel `/health` every 15 s; 3 consecutive failures restart Serveo, and a new URL must pass the public health probe before being logged/emitted; startup tunnel is verified the same way
  Markers: VOICE_API_URL, VOICE_API_TOKEN, READY=1, MODELS_PREEXISTING, KOKORO_MODEL
        ▼
Telegram sendVoice (OGG/Opus voice note) / plain text reply
```

## Verified live & known limitations

Verified live (Kaggle kernel + Serveo tunnel, branch `finish-voice-speedup`, 2026-12-26):
- Cold start 266.97 s (~4.4 min) with kokoro-v1.0.onnx fp32 (~325 MB downloaded in 3.5 s), voices 0.29 s, Serveo ready (`MODELS_PREEXISTING=0`; Kaggle scheduling dominates).
- Idle shutdown LIVE: `--idle-timeout 120` → `IDLE_SHUTDOWN idle_for=121.8s timeout=120s`, health 502; next cold start after idle 266.97 s.
- Warm STT short note: 3.11 s total, transcript matched exactly.
- Warm TTS fp32 2 threads: short 59 chars 4.53 s; medium 411 chars 19.11 s; long 1140 chars 56.09 s.
- Chunked long reply (1140 chars → 5 chunks): first chunk ready 16.37 s, all 5 done 65.56 s; first audio ≈ 40 s earlier than single long TTS.
- `/stop` cancels remaining chunks (no leftover voice notes, no full-text fallback after stop); chunk failure sends full reply text once (opt-in Kokoro fallback per failing chunk).
- End-to-end warm short voice reply before Telegram send ≈ 11.4 s (STT 3.11 + OpenCode 3.8 + TTS 4.53); ≈ 19.9 s before. Telegram send stage NOT TESTED live.
- Bot unit tests 204/204, helper 26/26 (MOCK); kernel tests 14/14 on Kaggle CPU with `fastapi`+`httpx` (LIVE, 0 skipped; baseline 11/11).

Known limitations:
- **Serveo caps any single response at ~5 s** (empty-body 502 above that), so job polling is required; the host polls every ~0.75 s (STT deadline 300 s, TTS 240 s).
- **Serveo is a third-party reverse proxy, not end-to-end private transport.** It terminates HTTPS, so it can observe decrypted API requests/responses (audio, text, bearer token). See [Security, privacy and terms](#security-privacy-and-terms).
- **Models are not persistent across fresh kernel sessions by default.** Each cold start downloads Kokoro fp32 ONNX (`kokoro-v1.0.onnx`, ~325 MB) + `voices-v1.0.bin` (~28 MB) from the GitHub release and faster-whisper `base` from Hugging Face into `/kaggle/working/voice_models`, reused only while the kernel stays alive (`MODELS_PREEXISTING=0` observed on a fresh session). Optionally attach a Kaggle Dataset of model files so startup copies from `/kaggle/input` instead of downloading.
- Kernel stops at its Kaggle session timeout (~12 h) and self-exits after idle (`KAGGLE_VOICE_IDLE_TIMEOUT_SECONDS`, default 1800 s in kernel; configurable end-to-end); the next voice request cold-starts it and shows the live cold-start view. If Kaggle reports the kernel alive (`RUNNING`) but the Serveo tunnel is temporarily unreachable, the helper waits up to 90 s (poll 4 s) for the kernel tunnel watchdog to reconnect, resyncing the tunnel URL from kernel logs, and shows a `Reconnecting voice engine…` view instead of failing mid-reply (`OPENCODE_KAGGLE_VOICE_RECOVERY_WAIT_MS` / `OPENCODE_KAGGLE_VOICE_RECOVERY_POLL_MS`; view tick/delete via `OPENCODE_TELEGRAM_COLD_VIEW_TICK_MS` / `OPENCODE_TELEGRAM_COLD_VIEW_DELETE_MS`).
- TTS capped at 5000 chars; STT capped at 25 MB. Long answers fall back to text per existing bot logic.
- Requires outbound SSH (Serveo) and internet on both host and kernel.
- No telephony; no phone calls.
- **Telegram `sendMessageDraft` streaming was NOT implemented:** `opencode run --format json` emits complete step text at the end of each step (no incremental token deltas), so there is no partial text to stream; the bot uses only final-answer text from the step whose `step_finish.reason` is `"stop"` (falls back to the last step). See "Streaming / progress" under [Security, privacy and terms](#security-privacy-and-terms).
- **Permission behavior (`autoApprove: false`):** live tests on OpenCode v2.6.7 with `opencode run --format json` and no `--auto` showed tested shell actions (in-workdir write, outside-workdir write, network curl, outside read) were allowed without a prompt or hang. Interactive permission prompts exist only in TUI/web, and no programmatic Approve/Deny endpoint for `run` was confirmed, so no Approve/Deny buttons were added. If a JSON event or stderr indicates a permission/approval request or denial, the bot stops the run and sends a clear warning message. When `autoApprove` is `true`, startup logs a `WARNING` and the online notice includes a warning line.
- **Two TTS jobs at once contend:** live on the fp32 kernel, two simultaneous TTS jobs slowed each other about 2× (medium 401 chars 17.3 s single → 32.6 s concurrent; 288-char chunk 14.2 s single → 32.5 s concurrent; both finished in 36.1 s wall). Voice chunks for one chat are generated in order; two chats requesting voice at the same time share the same 2-worker kernel and will slow each other.
- **Spoken text keeps short inline code names:** `toSpeakable()` now keeps single-line inline code spans of 40 characters or fewer (backticks stripped) instead of dropping them; longer inline code and fenced code blocks are still removed.
- **Telegram `sendMessage` send time live and `/stop` during a real Telegram reply: NOT TESTED.**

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
  "kaggle": { "slug": "", "dataset": "", "idleTimeoutSeconds": 1800 },
  "tts": { "provider": "auto", "kokoroFallback": false }
}
```

- `autoApprove` is `false` by default; the bot passes `--auto` to `opencode run` only when it is explicitly `true`.
- `voice.kaggle.slug` / `dataset` are optional (`""` means auto-resolve).
- With no API keys, `"auto"` uses the public HF Spaces first: STT audio goes to `https://openai-whisper.hf.space` and TTS reply text goes to `https://pendrokar-kokoro-tts.hf.space` (third-party processing; no other chat data is sent). If either Space fails, that request automatically falls back to the Kaggle kernel (which shows the cold-start view).
- `voice.tts.kokoroFallback` defaults to `false`; it only enables the reverse fallback when the explicit `provider: "kaggle"` path fails (sends reply text to the Kokoro HF Space). Not needed with `"auto"`, which already prefers Kokoro.
- `voice.kaggle.idleTimeoutSeconds` sets the kernel idle timeout in seconds (default `1800`; the kernel keeps 1800 s when unset). Host precedence: `--idle-timeout` flag > env `OPENCODE_KAGGLE_VOICE_IDLE_TIMEOUT_SECONDS` (alias `KAGGLE_VOICE_IDLE_TIMEOUT_SECONDS`) > this config value. The kernel exits after that many seconds without voice API activity (`/health` does not count; active jobs delay exit); the next voice request cold-starts it. In the kernel env, `<= 0` disables idle shutdown.
- **New Kaggle account with no kernels:** username auto-detection reads the cached `username` in `~/.kaggle/remote.json` (populated by `kaggle-remote auth`) or the owner of an existing kernel from Kaggle `ListKernels`. If neither exists (brand-new account, zero kernels, no cached username), the helper cannot guess the username and exits with instructions: set `voice.kaggle.slug` once (e.g. `"yourname/opencode-voice"`), or pass `--slug owner/slug` / set `OPENCODE_KAGGLE_VOICE_SLUG`.

## Key facts (state correctly)

| Item | Value |
|------|-------|
| Kernel | private Kaggle CPU kernel, Python 3.13, `enableGpu=false`, `enableTpu=false`, internet enabled |
| Kernel slug | configurable; default `<kaggle-username>/opencode-voice`; no hardcoded account |
| STT model | faster-whisper `base`, `device="cpu"`, `compute_type="int8"`, ffmpeg raw PCM → numpy float32 |
| TTS model | kokoro-onnx `kokoro-v1.0.onnx` (fp32, ~325 MB) + `voices-v1.0.bin`, fallback fp32 → int8 → fp16; default `af_heart` / `en-us` / 1.0x, default format `ogg`; threads default 2 (`KAGGLE_VOICE_TTS_THREADS`/`TTS_THREADS`) |
| Job pattern | `POST /stt|/tts` → HTTP 202 `{job_id}`; worker threads (default 2, `TTS_THREADS`); `GET /jobs/{id}` and `/jobs/{id}/audio` |
| /health fields | `ok`, `tts_provider`, `tts_model`, `stt_model`, `models_dir`, `kokoro_loaded`, `whisper_loaded`, `jobs_queued`, plus `voices` (54 names), `voices_count`, `tts_threads` (does not refresh idle timer) |
| Pinned kernel packages | `kokoro-onnx==0.7.0`, `onnxruntime==1.32.0`, `faster-whisper==1.2.1`, `fastapi==0.168.5`, `uvicorn==0.58.0`, `python-multipart==0.0.37`, `numpy==2.5.5` |
| Serveo | drops single responses >~5 s → polling required; HTTPS terminated by Serveo; SSH host key pinned |
| Serveo host key | `ssh-ed25519` fingerprint `SHA256:GnmVK+70U6GqbupoV+gg7LnHHUsW1IjrK0cLqvDJxIk` |
| Models dir | `/kaggle/working/voice_models`, reused while kernel alive; optional `/kaggle/input` dataset copy; not persistent across fresh sessions otherwise |
| Idle shutdown | configurable end-to-end (kernel default 1800 s; `--idle-timeout` on `start`/`ensure`/`/warm`, env `OPENCODE_KAGGLE_VOICE_IDLE_TIMEOUT_SECONDS`/`KAGGLE_VOICE_IDLE_TIMEOUT_SECONDS`, or bot config `voice.kaggle.idleTimeoutSeconds`; `/health` does not count as activity; active jobs block exit; <=0 disables) |
| Health recovery | retries with backoff (default 3 attempts, 500 ms base); relaunch only when Kaggle status is terminal; otherwise clear non-destructive error |
| Cold start | 266.97 s (~4.4 min) LIVE with fp32 model (~325 MB download); Kaggle scheduling dominates |
| Long TTS example | fp32 2 threads: short 59 chars 4.53 s; medium 411 chars 19.11 s; long 1140 chars 56.09 s (int8 278 chars was ~45 s, earlier run) |
| Auth | random bearer token per session; constant-time compare; 401 otherwise; emitted only as private kernel-log marker for host discovery (helper redacts it) |
| Session file | `~/.local/share/opencode-kaggle-voice/session.json` (mode 600) |
| Telegram `autoApprove` | default `false` (explicit `true` required for `--auto`); voice transcript echoed when off |
| API keys | none required for Kaggle keyless path; Kokoro fallback opt-in and keyless |
| Commands | `/voice on|off|status|name <voice>|speed <value>`; `/warm`; `/model` validates exact ref / shorthand (`hy4`) / unknown |
| Telegram reply | full replies voiced in sentence-boundary chunks (~300 target, max 400 chars, never mid-word) up to `maxVoiceChars` (default 12000, configurable); sent as separate voice notes in order; `/stop` cancels remaining chunks; voice notes via `sendVoice` (OGG/Opus from kaggle; MP3 from other providers); text fallback only when truncated beyond the cap or a chunk fails |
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
│   ├── voice-test.mjs                # isolated mock suite (204/204)
│   ├── kaggle-voice-extra-test.mjs   # isolated mock suite (26/26)
│   └── kernel_service_test.py        # Python unit tests (14/14 on Kaggle CPU with fastapi+httpx)
├── docs/
│   ├── kaggle-voice-verification.txt # live verification report (earlier pre-hardening run)
│   └── performance.md                # live performance numbers (before/after, LIVE/MOCK/NOT TESTED)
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
kaggle-voice start [--slug owner/slug] [--dataset owner/dataset] [--idle-timeout s] [--timeout s] [--start-timeout s]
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

Bot commands in Telegram: `/help`, `/new`, `/session`, `/status`, `/stop`, `/model provider/model|reset`, `/cd [path]`, `/voice on|off|status|name <voice>|speed <value>`, `/warm`.

## API endpoints (kernel, bearer auth)

- `GET /health` → `{ok, tts_provider, tts_model, stt_model, models_dir, voices_count, voices, kokoro_loaded, whisper_loaded, jobs_queued, tts_threads}` (does not refresh idle timer; `voices` is an array of 54 voice names)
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
- `OPENCODE_KAGGLE_VOICE_SLUG` / `KAGGLE_VOICE_SLUG`, `OPENCODE_KAGGLE_VOICE_DATASET` / `KAGGLE_VOICE_DATASET`, `KOKORO_TTS_FALLBACK` (`1`/`true` enables opt-in fallback), `OPENCODE_KAGGLE_VOICE_IDLE_TIMEOUT_SECONDS` / `KAGGLE_VOICE_IDLE_TIMEOUT_SECONDS` (idle timeout seconds forwarded to the kernel)
- Provider keys/overrides: `STT_API_KEY`, `TTS_API_KEY`, `OPENAI_API_KEY`, `GROQ_API_KEY`, `ELEVENLABS_API_KEY`, `DEEPGRAM_API_KEY`, `STT_PROVIDER`, `TTS_PROVIDER`, `STT_API_URL`, `TTS_API_URL`, `STT_MODEL`, `TTS_MODEL`, `STT_LANGUAGE`, `TTS_VOICE`, `KOKORO_TTS_API_URL`, `KOKORO_TTS_LANG`, `KOKORO_TTS_SPEED`
- Optional path overrides: `OPENCODE_TELEGRAM_VOICE_HELPER`, `OPENCODE_TELEGRAM_LAMEJS`

Kernel (`kernel_service.py`):
- `KAGGLE_VOICE_WORK` (default `/kaggle/working`), `KAGGLE_VOICE_INPUT_DIR` (default `/kaggle/input`), `KAGGLE_VOICE_LOG_DIR` (default `/tmp/kaggle-voice-logs`)
- `KAGGLE_VOICE_IDLE_TIMEOUT_SECONDS` (alias `VOICE_IDLE_TIMEOUT_SECONDS`; default `1800`; `<=0` disables idle shutdown; also settable end-to-end via `--idle-timeout`, env `OPENCODE_KAGGLE_VOICE_IDLE_TIMEOUT_SECONDS`/`KAGGLE_VOICE_IDLE_TIMEOUT_SECONDS`, or bot config `voice.kaggle.idleTimeoutSeconds`)
- `KAGGLE_VOICE_KOKORO_MODEL` (kernel env: pins a Kokoro model file such as `kokoro-v1.0.int8.onnx`; fallback fp32 → int8 → fp16 still applies if it fails), `KAGGLE_VOICE_TTS_THREADS` / `TTS_THREADS` (kernel env: TTS thread count, default 2)

## Testing

```bash
node tests/voice-test.mjs          # 270/270 pass
node tests/kaggle-voice-extra-test.mjs   # 26/26 pass
node --check bin/kaggle-voice.mjs bin/opencode-telegram-bot.mjs tests/voice-test.mjs tests/kaggle-voice-extra-test.mjs
python3 tests/kernel_service_test.py   # on Python 3.11+; install fastapi+httpx so endpoint tests are not skipped (18/18, 0 skipped; without fastapi/httpx: 13 pass, 5 skip)
```

`tests/voice-test.mjs` is isolated (temp config/session/state + Kaggle token fixture, mocked `fetch`; no live Kaggle/Telegram calls). It covers provider resolution, Telegram payloads, slug resolution, SaveKernel CPU-only/private/dataset/slug fields, health retries, resync, non-destructive errors, dead-kernel relaunch, `autoApprove` default/warning, opt-in Kokoro fallback, full-reply voice chunking up to `maxVoiceChars` (default 12000) + `/stop` cancellation + chunk-failure/over-cap full-text fallback, `/voice name`/`speed`, `/warm` with the live cold-start view, cold-start view rendering/finalize/error/reconnect states, helper progress events and setup-stage mapping, RUNNING-kernel tunnel recovery wait, long Telegram 429 fail-fast + queued reply drain, final-answer-only JSON extraction, text voice-reply detection/directive, and permission-signal handling.

`tests/kaggle-voice-extra-test.mjs` is isolated and mocks the same way; covers slug resolution (saved session, env, config, ListKernels discovery, zero-kernel error) and idle-timeout resolution/injection into the kernel source.

`tests/kernel_service_test.py` covers pinned package specs, Serveo known_hosts + SSH options, auth/idle/job helpers, dataset asset discovery, public tunnel health probing + verified tunnel-start retries, and FastAPI endpoint validation. Run it in a Python 3.11+ environment (e.g. a Kaggle CPU session) with `fastapi` + `httpx` installed so the endpoint tests are not skipped (18/18, 0 skipped; without `fastapi`/`httpx`, 13 pass and 5 endpoint tests skip).

## Security, privacy and terms

- **Not legal advice:** the following records publicly available terms/policy text and factual observations only (researched 2026-12-26); it does not interpret enforceability and is not permission from Kaggle or Serveo. Confirm current terms directly with each provider before relying on them.
- **Kaggle Terms of Use ([https://www.kaggle.com/terms](https://www.kaggle.com/terms), accessed 2026-12-26):** the Terms are silent on running a persistent API/STT-TTS server inside a Kaggle notebook kernel and on exposing a kernel via an SSH/Serveo reverse tunnel — no notebook/kernel/server/tunnel/API clause exists (a keyword scan found zero relevant matches). Constraints that do apply: personal/non-commercial use only (Section 3); prohibits crawling/scraping/automated access (Section 4 item 3) and cryptomining (Section 4 item 7); Kaggle may terminate or suspend access at its sole discretion, especially for breach (Section 13). Silent is not permission; using Kaggle resources as an always-on/public API backend may put your Kaggle account at risk (limits, suspension). Kaggle session/usage limits apply; this is not a production hosting service.
- **Serveo Terms ([https://serveo.net/terms/](https://serveo.net/terms/), accessed 2026-12-26):** Serveo explicitly provides a reverse-proxy/SSH tunnel service to "expose local servers and services to the internet" (homepage example `ssh -R 80:localhost:3000 serveo.net`), intended for "development, testing, receiving webhooks, and sharing demonstrations." It does not explicitly prohibit running a local FastAPI/STT-TTS server and tunneling it; acceptable-use prohibitions target unlawful content, fraud, malware, phishing, spam, DoS/port-scanning, and high-risk use. Serveo logs incoming HTTP request URLs and may manually access them for abuse review; it may retain a bounded sample of HTTP responses (normally ~7 days) for phishing/malware/abuse review, does not retain request bodies or decrypt encrypted raw TCP traffic, and exposes anonymous users' originating IP address in the subdomain/response header. Termination/suspension is at Serveo's "sole discretion … without prior notice or liability, for any reason whatsoever." Treat the tunnel URL/token and voice content as exposed to Serveo; check Serveo's terms before use. Do not send secrets or regulated data through this path.
- **SSH host-key verification is pinned:** `kernel_service.py` writes Serveo's published Ed25519 host key (`SHA256:GnmVK+70U6GqbupoV+gg7LnHHUsW1IjrK0cLqvDJxIk`) to `/tmp/kaggle-voice-logs/serveo_known_hosts` (mode 600) and runs SSH with `StrictHostKeyChecking=yes`, `HostKeyAlgorithms=ssh-ed25519`, `UpdateHostKeys=no`, and that `UserKnownHostsFile`. `GlobalKnownHostsFile=/dev/null` only ignores unrelated system keys; verification is not disabled. If Serveo rotates its host key, verify the new fingerprint in Serveo's docs before updating `SERVEO_HOST_KEY`.
- **Secrets:** Kaggle token (`~/.kaggle/access_token`, mode 600) is never logged or printed. The per-session voice API token is stored only in `session.json` (mode 600); the kernel emits it only as a private kernel-log marker (`VOICE_API_TOKEN=...`) for host discovery, and the host helper redacts both that marker and the saved token from CLI/error output (`kaggle-voice logs` included). Bot token and Telegram `file.bot...` download URLs are never logged. Keep config, session files, and logs private.
- **Optional Kokoro HF Space fallback:** default off; when enabled, reply text is sent to the public `pendrokar-kokoro-tts.hf.space` Gradio Space (subject to its own availability and privacy terms).
- **Costs:** no provider API keys are required for the default Kaggle path; models are free/public. Paid providers (OpenAI/Groq/ElevenLabs/Deepgram) are optional and billed by those providers when configured.
- **Streaming / progress:** Telegram `sendMessageDraft` streaming was not implemented. `opencode run --format json` emits complete step text at the end of each step (no incremental token deltas — short sample: `step_start → text (complete) → step_finish`), so there is no partial text to stream and it was not faked. The bot uses only final-answer text from the step whose `step_finish.reason` is `"stop"` (falls back to the last step), so intermediate notes/tool output are not sent or spoken.

## Troubleshooting

- **Health check fails transiently:** the helper retries `/health` with exponential backoff (3 attempts, 500 ms base by default), then resyncs tunnel markers from kernel logs and checks Kaggle status. A `RUNNING` kernel is never stopped/relaunched automatically; a clear error suggests `kaggle-voice sync` / `status` / `logs`. Only terminal Kaggle statuses (`COMPLETE`, `ERROR`, `CANCELLED`, etc.) trigger a relaunch.
- **Serveo reconnect/sync:** the kernel supervisor probes the public tunnel `/health` every 15 s; after 3 consecutive failures it restarts the tunnel, verifies the new URL with the public health probe, and re-emits `VOICE_API_URL`. Startup also verifies public health before logging `READY=1`. Run `kaggle-voice sync` to refresh a saved session's URL/token from the latest log markers; `kaggle-voice logs` shows the kernel log tail.
- **`Host key verification failed`:** Serveo may have rotated its SSH host key. Verify the new fingerprint from Serveo's official docs, then update `SERVEO_HOST_KEY` / `SERVEO_HOST_KEY_FINGERPRINT` in `kernel_service.py` and redeploy.
- **Slug error:** pass `--slug owner/slug`, set `OPENCODE_KAGGLE_VOICE_SLUG`, or set `voice.kaggle.slug` in the bot config. Invalid values must be `owner/slug`.
- **Cold start / idle shutdown:** first request after idle takes minutes (~4.4 min LIVE with fp32); subsequent requests reuse the warm kernel until idle timeout (kernel default 1800 s; configurable end-to-end) or Kaggle session timeout (~12 h).
- **401:** the saved `apiUrl`/`token` is stale; run `kaggle-voice sync` (resync from markers) or `kaggle-voice stop && kaggle-voice start`.
- **`/model hy4`:** shorthand resolves to a unique model list match (`opencode/hy4-flash-free`); ambiguous or unknown refs are rejected.
- **PyAV:** STT decodes audio with ffmpeg → raw PCM, bypassing `faster-whisper`'s PyAV `decode_audio` path.
- No telephony is supported.

## Third-party attribution

See `THIRD_PARTY_NOTICES.md` for kokoro-onnx (MIT), faster-whisper (MIT), `@breezystack/lamejs` v1.2.7 (LGPL-3.0, vendored), and model/voices download sources. Project code is MIT-licensed (see `LICENSE`); third-party components remain under their own licenses.

A historical live verification report from an earlier run (before the hardening follow-up) is in `docs/kaggle-voice-verification.txt`.
