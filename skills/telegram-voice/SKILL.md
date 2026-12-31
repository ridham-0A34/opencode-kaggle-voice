---
name: telegram-voice
description: "Adds Telegram voice-note/voice-chat (STT + TTS) support to the custom OpenCode Telegram bot. Triggers: voice note, voice message, speech-to-text, text-to-speech, /voice command."
---

# telegram-voice — Telegram voice notes / voice chat for the OpenCode bot

## What it does

Extends the custom Telegram bot (`~/.local/bin/opencode-telegram-bot.mjs`) to accept incoming Telegram voice notes (and audio messages) in allowed chats, transcribe them (STT), and feed the transcript into the **same** OpenCode agent/session/queue flow as a text message. When `/voice` replies are on, the agent's final answer to a voice-originated prompt is synthesized (TTS) and sent back as a Telegram voice note via `sendVoice`.

No telephony. Node built-ins only (fetch, FormData, Blob); no ffmpeg/sox/opusenc/python and no new npm runtime deps.

## Architecture / pipeline

Inbound voice (`msg.voice`, or `msg.audio` with an `audio/*` mime):

1. Reject if `file_size > 20 MB` (Telegram cloud download limit) with a short text reply.
2. `sendChatAction record_voice` while working.
3. Download via Telegram `getFile` + `https://api.telegram.org/file/bot<token>/<file_path>` (the URL embeds the bot token — **never logged**).
4. Transcribe with the configured STT provider (multipart or raw body per provider).
5. On success, enqueue the transcript as a text message from that chat (`enqueueMessage(chatId, transcript, { voiceOriginated: true })`) — same `state.chats[chatId].sessionId`, queue, model/agent/autoApprove semantics as normal text, so conversation context continues. When `autoApprove` is off (the default), the bot first echoes `🎙 Heard: …` so the user can confirm what was transcribed.
6. On STT not configured or failure: concise text reply ("Voice transcription is not configured/failed"), no stack traces, no secrets, bot stays alive.

Outbound voice reply (only for voice-originated prompts, when `/voice` is on and TTS configured):

1. Strip markdown/code fences/links/URLs to speakable plain text (`toSpeakable`).
2. Cap at `maxVoiceChars` (default 1200).
3. Synthesize audio via the configured TTS provider and `sendVoice` (Kaggle returns OGG/Opus `reply.ogg`/`audio/ogg`; Kokoro/other providers return MP3 `reply.mp3`/`audio/mpeg`).
4. If text was truncated OR `replyTextAlso` is true, also send the full text via the existing text delivery path. If TTS not configured/fails, fall back to normal text reply. Optional public Kokoro fallback for Kaggle failures is opt-in (`kokoroFallback: true` / `KOKORO_TTS_FALLBACK=1`), default off.

Text-triggered messages always keep normal text replies even when `/voice` is on.

## Config (`~/.config/opencode/telegram-bot.json`, mode 600)

A `voice` block was added (empty keys, no secrets). Bot works if the block is absent:

```json
"autoApprove": false,
"voice": {
  "enabled": true,
  "replyWithVoice": true,
  "maxVoiceChars": 1200,
  "replyTextAlso": false,
  "kaggle": { "slug": "", "dataset": "" },
  "stt": { "provider": "auto", "apiKey": "", "apiUrl": "", "model": "", "language": "" },
  "tts": {
    "provider": "auto",
    "apiUrl": "",
    "model": "",
    "voice": "",
    "kokoroFallback": false,
    "kokoro": { "apiUrl": "", "lang": "en-us", "speed": 1 }
  }
}
```

API key precedence: config `apiKey` if non-empty, else env `STT_API_KEY`/`TTS_API_KEY`, else provider-specific env key. Kokoro is keyless and needs no API key. `autoApprove` is `false` by default; `--auto` is passed only when explicitly `true`. `voice.kaggle.slug`/`dataset` are optional (`""` = auto-resolve / no dataset). `voice.tts.kokoroFallback` is default `false`.

## Environment variables

| Purpose | Vars |
|---|---|
| STT provider | `STT_PROVIDER` (alias), `STT_API_KEY`, `STT_API_URL`, `STT_MODEL`, `STT_LANGUAGE` |
| TTS provider | `TTS_PROVIDER` (alias), `TTS_API_KEY`, `TTS_API_URL`, `TTS_MODEL`, `TTS_VOICE` |
| Kokoro (keyless) | `KOKORO_TTS_API_URL`, `KOKORO_TTS_LANG`, `KOKORO_TTS_SPEED`, `KOKORO_TTS_FALLBACK` (`1`/`true` enables opt-in fallback) |
| Kaggle kernel | `OPENCODE_KAGGLE_VOICE_SLUG` / `KAGGLE_VOICE_SLUG`, `OPENCODE_KAGGLE_VOICE_DATASET` / `KAGGLE_VOICE_DATASET` (also bot config `voice.kaggle.slug`/`dataset`) |
| Provider keys | `OPENAI_API_KEY`, `GROQ_API_KEY`, `ELEVENLABS_API_KEY`, `DEEPGRAM_API_KEY` |
| Config / overrides | `OPENCODE_TELEGRAM_CONFIG`, `OPENCODE_TELEGRAM_VOICE_HELPER` (repo tests point this at repo helper), `OPENCODE_TELEGRAM_LAMEJS` |

## Providers

STT (`voice.stt.provider` / auto order `[openai, groq, elevenlabs, deepgram, hf, kaggle]`):

| Provider | Endpoint | Auth | Default model | Response |
|---|---|---|---|---|
| openai | `${apiUrl\|https://api.openai.com/v1}/audio/transcriptions` | Bearer | `gpt-4o-transcribe` | `{text}` multipart |
| groq | `${apiUrl\|https://api.groq.com/openai/v1}/audio/transcriptions` | Bearer | `whisper-large-v3-turbo` | `{text}` multipart |
| elevenlabs | `https://api.elevenlabs.io/v1/speech-to-text` | `xi-api-key` | `scribe_v2` | `{text}` multipart |
| deepgram | `https://api.deepgram.com/v1/listen?model=nova-3&smart_format=true` | `Authorization: Token` | nova-3 | `results.channels[0].alternatives[0].transcript`, raw body |
| hf | `https://openai-whisper.hf.space` (public Gradio Space: `/gradio_api/upload` → `/gradio_api/call/predict` → SSE) | none; optional HF token from `~/.config/huggingface/token` adds ZeroGPU quota | whisper large-v3-turbo | transcript string; failures auto-fall back to `kaggle` |
| kaggle | Kaggle CPU kernel via `~/.local/bin/kaggle-voice` (Serveo tunnel) | Bearer (local token) | `faster-whisper-base` | `{text}` multipart, OGG/Opus via ffmpeg |

TTS (`voice.tts.provider` / auto: keyed providers `[openai, elevenlabs, deepgram]`, else `kokoro` with automatic `kaggle` fallback):

| Provider | Endpoint | Auth | Default model/voice | Output |
|---|---|---|---|---|
| openai | `${apiUrl\|https://api.openai.com/v1}/audio/speech` | Bearer | `gpt-4o-mini-tts`, `alloy` | MP3 binary |
| elevenlabs | `https://api.elevenlabs.io/v1/text-to-speech/{voiceId}?output_format=mp3_44100_128` | `xi-api-key` | `21m00Tcm4TlvDq8ikWAM` | MP3 binary |
| deepgram | `https://api.deepgram.com/v1/speak?model=aura-asteria-en` | `Authorization: Token` | `aura-asteria-en` | MP3 binary |
| kaggle | Kaggle CPU kernel via `~/.local/bin/kaggle-voice` (Serveo tunnel) | Bearer (local token) | `kokoro-v1.0.int8.onnx`, `af_heart` | OGG/Opus directly (`reply.ogg`, `audio/ogg`) |
| kokoro | `https://pendrokar-kokoro-tts.hf.space` (Gradio `/generate_first`) | none (keyless) | `af_heart`, `en-us`, speed 1 | WAV 24kHz mono → MP3 |

Provider selection: explicit name, or `"auto"`/omitted → for STT, keyed providers `[openai, groq, elevenlabs, deepgram]` are tried first, then the keyless public HF Whisper Space (`hf`), then `kaggle` as automatic fallback; for TTS, keyed providers `[openai, elevenlabs, deepgram]` first, then the public Kokoro HF Space (`kokoro`), then `kaggle` as automatic fallback. HF Space calls answer in seconds (no Kaggle cold start); Kaggle is only cold-started if the Space fails. Explicit `kokoro`/`kaggle` work even when other keys are set. `voice.tts.kokoroFallback: true` (`KOKORO_TTS_FALLBACK=1`) still enables the reverse opt-in fallback when the explicit `kaggle` provider fails.

## Kaggle TTS (keyless fallback, Kaggle CPU kernel)

With no TTS keys configured, `"auto"` resolves to `kokoro` (public HF Space) and falls back to `kaggle` on failure. TTS on the Kaggle path is synthesized on a private Kaggle CPU kernel via kokoro-onnx (ONNX int8 model) and returned as OGG/Opus (`reply.ogg`, `audio/ogg`) — sent directly via `sendVoice` with no MP3 transcoding needed. The kernel slug resolves from `voice.kaggle.slug`/env/helper default; an optional dataset (`voice.kaggle.dataset`) can provide cached models instead of downloading them. The kernel is cold-started on first use (takes a few minutes; a `⏳ Cold-starting…` notice is sent once) and models live at `/kaggle/working/voice_models` while it stays alive (idle self-shutdown after 30 min by default). Health failures retry without stopping a running kernel. See the `kaggle-voice` skill for full details, CLI, and limits.

## Kokoro TTS (keyless, default public HF Space)

Kokoro returns RIFF/WAVE audio (24 kHz mono, 16-bit PCM), which Telegram's `sendVoice` does not accept, so it is transcoded to MP3 with a vendored pure-JS LAME encoder (`@breezystack/lamejs` v1.2.7, vendored at `~/.config/opencode/skills/telegram-voice/scripts/lamejs.js`, imported at runtime via `pathToFileURL` — **no npm runtime dependency**). MP3 is encoded at ~64 kbps mono at the input sample rate (24 kHz is natively supported). The Kokoro 5000-char call limit is guarded (the bot caps speakable input at `maxVoiceChars`, default 1200).

`"auto"` now resolves to Kokoro (public HF Space) when no TTS API keys are configured; if the Space errors, the bot automatically falls back to the Kaggle kernel. **Privacy:** the Kokoro path sends the speakable reply text to the public HF Space `https://pendrokar-kokoro-tts.hf.space` (third party) and the `hf` STT path sends the voice audio to the public Space `https://openai-whisper.hf.space`; no credentials or other chat data are sent (an optional HF token from `~/.config/huggingface/token` is sent as a Bearer header for ZeroGPU quota).

## Commands

- `/voice` — status: STT provider/model configured?, TTS provider/voice configured?, voice replies on/off, maxVoiceChars, replyTextAlso. No keys printed.
- `/voice on` — enable voice replies (persisted per chat in `state.json` via `saveState`).
- `/voice off` — disable voice replies.

Existing commands (`/help`, `/new`, `/session`, `/status`, `/stop`, `/model`, `/cd`) are unchanged; `/voice` added to `setMyCommands`.

## How to enable

1. No API keys are required: with empty keys, `"auto"` resolves STT/TTS to the keyless Kaggle path. Optionally add a provider API key in config (`voice.stt.apiKey` / `voice.tts.apiKey`) or env (`STT_API_KEY`/`TTS_API_KEY` or a provider-specific key) to use paid providers instead; Kokoro explicit/fallback needs no key.
2. Ensure `~/.kaggle/access_token` exists (mode 600), optionally set `voice.kaggle.slug`/`dataset`, and keep `autoApprove` `false` unless you explicitly want `opencode run --auto`.
3. For voice replies, ensure TTS is configured and `/voice on` (default on if TTS configured).
4. Restart: `~/.local/bin/opencode-telegram restart`; verify `~/.local/bin/opencode-telegram status` → running.

## Testing

Mock test script: `tests/voice-test.mjs` in the `opencode-kaggle-voice` repo.
- Local HTTP mock servers via a mocked `globalThis.fetch`; no real provider calls, no Telegram messages; temp config/state/session and fake Kaggle token; points `OPENCODE_TELEGRAM_VOICE_HELPER` at the repo helper.
- Validates multipart fields/headers, response parsing, error paths, provider auto-selection via env/config, markdown stripping/truncation, `sendVoice` multipart shape, `autoApprove` default false, slug/dataset propagation, health retry/resync/non-destructive recovery, opt-in Kokoro fallback.
- Result: **148/148 pass** (`node tests/voice-test.mjs`), exit 0.
- Kernel unit tests: `tests/kernel_service_test.py` (run on Python 3.11+ with fastapi/httpx for full coverage; host Termux has no Python).
- Also: `node --check bin/opencode-telegram-bot.mjs bin/kaggle-voice.mjs tests/voice-test.mjs` passes.

## Troubleshooting

- Bot won't start / no `bot connected`: check `tail -n 30 ~/.local/share/opencode-telegram-bot/bot.log` (startup errors), config token/allowedChats, and that no other process holds the webhook/polling lock (409).
- Voice replies "not configured": set a STT/TTS API key in config or env.
- Voice file ">20 MB": rejected before download.
- STT/TTS failure: concise reply, bot stays alive; check `bot.log` for redacted provider errors (no keys/URLs).
- `/voice` unknown: ensure bot restarted after the update.

## Limits

- Inbound voice/audio: ≤20 MB (Telegram cloud download limit).
- Outbound voice note: ≤50 MB (MP3/OGG/M4A accepted).
- TTS input: `maxVoiceChars` default 1200; long answers also sent as full text (or always if `replyTextAlso`).
- No telephony; no phone calls.

## Privacy

- Bot token and `file.bot...` download URLs are never logged; token is redacted in all logs/errors (`redact()`).
- Voice notes/replies on the Kaggle path transit a Serveo HTTPS tunnel. Serveo terminates TLS and can observe decrypted requests/responses (audio, text, bearer token); per its privacy policy it logs incoming request URLs and may review them for abuse. This is third-party transport, not end-to-end private.
- `autoApprove` defaults to `false`; voice transcription is echoed (`🎙 Heard: …`) when auto-approve is off.
- Public Kokoro HF Space fallback is opt-in and off by default; when enabled, reply text is sent to that third party.
- No secrets printed in tests or reports.

## Costs

- Default Kaggle path: free (Kaggle CPU quota/session limits apply; Kaggle ToS still govern use — verify them before using a tunneled notebook API server).
- Optional paid STT/TTS provider APIs (OpenAI/Groq/ElevenLabs/Deepgram): review each provider's pricing before enabling.
- Kokoro TTS: free public Hugging Face Space (explicit or opt-in fallback); subject to the Space's availability, rate limits, and privacy terms.

## Host

- Runs on the Termux host (Node v26.15.1, stdlib only) — **not** Kaggle. Lightweight HTTP only.
