# opencode-kaggle-voice performance

**Date:** 2026-12-26
**Branch:** `finish-voice-speedup`
**Environment:** Termux Android arm64 host (Node.js v26); Kaggle private CPU kernel (4 cores, Python 3.13, `enableGpu=false`, `enableTpu=false`, internet on); Serveo SSH tunnel to the kernel FastAPI service.

## Method

All numbers are real wall-clock measurements unless labeled MOCK or NOT TESTED. "LIVE" = measured against a real Kaggle kernel over Serveo (host side) or inside the kernel (TTS synthesis). "MOCK" = unit tests with mocked `fetch`/Telegram (no live Kaggle/Telegram calls). "NOT TESTED" = not measured in this run. Timings are rounded to 2 decimals where they come from logs; TTS totals include submit + synth/poll + audio download unless noted.

Raw evidence files live under `~/.local/share/opencode-research/agent-task/` (see "Raw evidence" below).

## Before (baseline, earlier live runs)

| Scenario | Result | Label |
|---|---|---|
| Cold start | ~3–5 min wall; kernel setup ~40 s; Kaggle scheduling dominates | LIVE (earlier run) |
| Warm STT, short voice note | 5.95 s | LIVE (docs/kaggle-voice-verification.txt) |
| Warm TTS int8, short line | 8.6 s | LIVE (earlier doc) |
| Warm TTS int8, 278-char reply (66 KB OGG) | 45.5 s | LIVE (earlier doc) |
| OpenCode reply, short 59 chars (`opencode run --format json`) | 5.37 s | LIVE (host) |
| OpenCode reply, medium 411 chars | 5.66 s | LIVE (host) |
| OpenCode reply, long 1140 chars | 8.70 s | LIVE (host) |
| Telegram `sendMessage` send time | not measured | NOT TESTED |

## After (branch, live on this run)

| Scenario | Result | Label |
|---|---|---|
| Cold start, kokoro-v1.0.onnx fp32 (325,505,369 bytes downloaded in 3.5 s), voices 0.29 s, Serveo ready | 266.97 s (~4.4 min) via `kaggle-voice start --slug mxffgamer/opencode-voice --idle-timeout 900 --start-timeout 800`; `MODELS_PREEXISTING=0`; Kaggle scheduling dominates | LIVE |
| Idle shutdown (`--idle-timeout 120`) | `IDLE_SHUTDOWN idle_for=121.8s timeout=120s`; tunnel/health 502; next cold start after idle 266.97 s | LIVE (restart after idle) |
| Warm STT, short note ("The quick brown fox..."), transcript matched exactly | 3.11 s total (submit 0.64 s + poll 2.47 s) | LIVE |
| Warm TTS fp32 2 threads, short 59 chars (14,509 bytes valid OggS) | 4.53 s (submit 0.46 + synth+poll 3.14 + download 0.93) | LIVE |
| Warm TTS fp32 2 threads, medium 411 chars (90,864 bytes) | 19.11 s (submit 0.53 + synth 17.32 + download 1.26) | LIVE |
| Warm TTS fp32 2 threads, long 1140 chars (289,260 bytes) | 56.09 s (submit 0.45 + synth 53.54 + download 2.11) | LIVE |
| Chunked long reply 1140 chars → 5 chunks (288/207/164/221/256) | first chunk ready 16.37 s; all 5 done 65.56 s (chunk totals 16.37/12.53/10.15/12.01/14.50 s) | LIVE |
| OpenCode reply after changes, short 59 chars (same command/path) | 3.78 s | LIVE (host; variance only, no code speedup claimed) |
| OpenCode reply after changes, medium 401 chars | 4.44 s | LIVE (host) |
| OpenCode reply after changes, long 1183 chars | 9.58 s | LIVE (host) |
| End-to-end warm short voice reply before Telegram send (~3.11 + 3.8 + 4.53) | ≈ 11.4 s (before ≈ 5.95 + 5.37 + 8.6 ≈ 19.9 s) | LIVE components; Telegram send NOT TESTED |
| End-to-end long reply first voice note (~3.11 + 9.58 + 16.37) | ≈ 29 s (before ≈ 5.95 + 8.70 + ~158 s extrapolated int8 for 1140 chars; or 45.5 s actual int8 for 278 chars) | extrapolation labeled |
| Telegram `sendMessage` send time (live) | not measured | NOT TESTED |
| `/stop` during a real Telegram reply | not measured | NOT TESTED |

## Chunking

Long replies are split into sentence-boundary chunks (~300 char target, max 400 chars, never mid-word, whole reply voiced up to `maxVoiceChars`, default 12000) and sent as separate voice notes as soon as each chunk is ready, so the first audio note arrives early. For the 1140-char long reply (5 chunks), the first chunk was ready at 16.37 s versus 56.09 s for a single long TTS call — first audio ≈ 40 s earlier, at ≈ 9.5 s extra total synthesis overhead.

`/stop` cancels remaining chunks (no leftover voice notes and no full-text fallback after stop). If any chunk fails (TTS or send), chunking stops and the full reply text is sent once; the opt-in Kokoro HF Space fallback still applies per failing chunk.

## Benchmark: int8 vs fp32, threads, concurrency

Separate LIVE Kaggle CPU benchmark (4 cores, voice `af_heart`, synthesis after warmup; texts 44 / 359 / 1799 chars). Outputs valid WAV.

| Config | 44 chars | 359 chars | 1799 chars |
|---|---|---|---|
| int8, 2 threads | 6.91 s | 50.04 s | 249.08 s |
| int8, 4 threads | 6.90 s | 49.98 s | 249.44 s |
| fp32, 2 threads | 1.91 s | 13.85 s | 67.95 s |
| fp32, 4 threads | 1.88 s | 13.80 s | 68.04 s |

Conclusion: fp32 is ~35× faster than int8; 2 vs 4 threads shows no measurable difference on fp32 (default kept at 2 threads, overridable via `KAGGLE_VOICE_TTS_THREADS`/`TTS_THREADS`).

Concurrency (two int8 jobs at once): each job slowed ~1.2–2× (2 threads: medium 50.04→101.7 s, long 249.08→361.8 s, wall 361.8 s; 4 threads: medium 95.4 s, long 309.4 s, wall 309.4 s).

Concurrency on the live fp32 service (two simultaneous TTS jobs, 2 threads, 4-core Kaggle CPU): the jobs slowed each other about 2× — 401-char medium job 32.65 s synth+poll (single 411-char call was 17.32 s), 288-char job 32.51 s synth+poll (single 288-char chunk was 14.17 s), both finished in 36.11 s wall; both returned valid OggS audio. Label: LIVE (`live-concurrent-fp32.json`).

## LIVE / MOCK / NOT TESTED

- **LIVE:** cold start (266.97 s), idle shutdown + restart after idle, warm STT (3.11 s), warm TTS single short/medium/long, chunked long reply, two concurrent TTS jobs on fp32, OpenCode reply before/after, kernel unit tests on Kaggle CPU (14/14 with `fastapi`+`httpx`, 0 skipped; baseline 11/11).
- **MOCK:** bot unit tests 204/204 (`tests/voice-test.mjs`), helper unit tests 26/26 (`tests/kaggle-voice-extra-test.mjs`).
- **NOT TESTED:** live Telegram `sendMessage` time, `/stop` during a real Telegram reply, end-to-end int8 vs fp32 after the switch (int8 numbers are from the separate benchmark above).

## What could not be measured

- Telegram `sendMessage` send time live: earlier verification sent voice notes successfully; unit tests mock Telegram.
- `/stop` mid-reply on a real Telegram conversation: cancellation logic is unit-tested, not measured end-to-end live.

## Raw evidence

Under `~/.local/share/opencode-research/agent-task/`:
- `kernel-bench.md` — int8 vs fp32, threads, and concurrency benchmark
- `live-perf-after.json` — after warm TTS/STT timings
- `live-concurrent-fp32.json` — two simultaneous TTS jobs on the live fp32 kernel
- `live-coldstart.log` — first cold start with `--idle-timeout 120` (reached READY; kernel then idle-shutdown; helper health check timed out before Serveo became reachable)
- `live-coldstart2.log` — restart after idle with `--idle-timeout 900 --start-timeout 800` (ready in 266.97 s)
- `opencode-reply-baseline.txt` — OpenCode reply baseline (before)
- `opencode-reply-after.txt` — OpenCode reply after changes
- `kernel-tests-after.txt` — kernel unit test run (14/14)

## 2026-12-30 follow-up (live outage + response latency)

- **Incident:** the live Serveo URL returned HTTP 502 while the Kaggle SSH tunnel process still appeared alive; the old kernel supervisor only restarted on process exit, so the dead route persisted. The host helper correctly refused to relaunch a `RUNNING` kernel and could not reach the API.
- **Fix:** `kernel_service.py` now probes the public tunnel `/health` every 15 s; after 3 consecutive failures it restarts Serveo, and a new URL must pass the public health probe before it is logged/emitted (`VOICE_API_URL`). Startup tunnel creation is verified the same way before `READY=1`.
- **Tests:** JS mock `tests/voice-test.mjs` 221/221, `tests/kaggle-voice-extra-test.mjs` 26/26; `tests/kernel_service_test.py` 13 pass + 5 FastAPI endpoint tests skipped locally (no `fastapi`/`httpx` installed); new tunnel probe/verified-start tests pass.
- **Deployed live:** private CPU kernel `mxffgamer/opencode-voice-v2` (latest kernel code, fp32 Kokoro) reached READY in 317 s; warm TTS short 6.55 s; warm STT 7.91 s with exact transcript match.
- **Latency finding:** the Telegram chat was using a ~95.5 h session (~2,712 stored messages / ~23k sequence entries); recent model steps took 5–15 s each, and one interrupted tool call ran 1,108.8 s. After clearing the chat's `sessionId` (old session kept in DB), a fresh `opencode run --format json` on the same model replied in 5.88 s. Host helper/bot were updated and restarted; explicit text voice-reply requests now trigger bot-side TTS with a directive preventing manual model-side voice/Telegram tool sends.

## 2026-12-30 follow-up: full long replies voiced

- `maxVoiceChars` default raised 1200 → 12000 (live config set to 12000): replies up to 12k chars are now voiced completely in ~300–400 char chunks instead of stopping after the first 1200 chars (4–5 chunks). Text beyond 12000 chars still triggers the full-text fallback.
- Regression test 69 verifies a 2090-char reply (> old 1200 cap) is synthesized across all chunks with no dropped sentences and no text fallback; `tests/voice-test.mjs` 229/229 pass.

## 2026-12-30 follow-up: cold-start live view + tunnel recovery

- **Observed timeline:** `mxffgamer/opencode-voice-v2` cold-started at 19:10:30Z (READY ~19:12Z). During a 14-chunk voice reply, chunk 14 failed at 19:41:56Z with `reports status=RUNNING but the voice API is unreachable` while the kernel was still alive — treated as a transient Serveo tunnel outage (kernel tunnel watchdog reconnects after 3 failed public probes). After that reply ended, the kernel idled out (~30 min after last voice activity) and was COMPLETE by 21:49Z. A new voice-reply request at 21:49:18Z relaunched the kernel at ~21:50:16Z and reached READY at 21:53:22Z (**186 s** cold start). The TTS path previously sent no cold-start message at all, so ~3 min of silence looked like voice had stopped again.
- **Live cold-start view (bot):** one self-updating Telegram message per chat with a 5-step checklist (`Launch Kaggle kernel`, `Install packages`, `Load speech models`, `Open voice tunnel`, `Verify voice API`), percent, 10-cell bar, elapsed time and kernel slug; edits in place every 5 s from helper progress events; finishes `✅ Voice engine ready in m:ss` (auto-delete after 10 s) or shows `❌ Voice engine cold-start failed after m:ss` with the error. Used by STT voice notes, TTS replies (including text-requested voice replies), and `/warm`; `/warm` now validates actual health via `voiceHealth()` instead of trusting a saved session; `/voice status` adds a `Kernel: warm / cold / cold-starting (stage)` line. A separate `🔄 Reconnecting voice engine…` view appears during tunnel recovery.
- **Helper resilience:** when Kaggle reports `RUNNING` but the API/tunnel is unreachable, `recoverExistingSession` now waits up to **90 s** (poll 4 s, single health check + log-marker resync + status check per cycle) for the in-kernel tunnel watchdog to reconnect, instead of failing after ~2–3 s; if Kaggle flips to a dead status during the wait it relaunches cleanly. Progress events (`preparing`, `launching/queued`, setup stages derived from kernel log lines, `verifying`, `ready`; `recovering`/`reconnected`; multi-flight listeners share one single-flight launch) are delivered via `onProgress` callbacks. Env overrides: `OPENCODE_KAGGLE_VOICE_RECOVERY_WAIT_MS`, `OPENCODE_KAGGLE_VOICE_RECOVERY_POLL_MS`, `OPENCODE_TELEGRAM_COLD_VIEW_TICK_MS`, `OPENCODE_TELEGRAM_COLD_VIEW_DELETE_MS`.
- **Tests (MOCK, local):** `node tests/voice-test.mjs` **263/263 pass**; `node tests/kaggle-voice-extra-test.mjs` **26/26 pass**; `python3 tests/kernel_service_test.py` **13 pass, 5 FastAPI endpoint tests skipped** (no `fastapi`/`httpx` on host). New tests cover view states (stage updates, ready, error, reconnect lazy start), STT/TTS helper progress events and stage mapping, TTS cold-start view integration, `/warm` view flow, and RUNNING-kernel recovery wait with `recovering`/`reconnected` events and no relaunch/stop.
- **Deployed live:** updated `~/.local/bin/kaggle-voice.mjs` and patched `~/.local/bin/opencode-telegram-bot.mjs` (dashboard/steering additions preserved; mode-600 backups `.bak.coldview`), bot restarted; kernel `mxffgamer/opencode-voice-v2` is RUNNING and healthy with fp32 Kokoro.

## 2026-12-30 22:37Z: Telegram flood wait (dashboard edit loop) + reply-lock fix

- **Incident:** at 22:37:17Z the live dashboard auto-refresh got `429 Too Many Requests: retry after 8737` from `editMessageText`; at 22:40:52Z `sendVoice` got `retry after 8522`; 23:05:57Z/23:06:30Z dashboard refreshes got 7017/6984. All deadlines point to the same expiry: **~01:02:54Z**. While the ban was active, the user's "Why you Stop?" at 23:05:45Z was handled via steer but its reply was never delivered, and the earlier 22:40 voice reply was stuck.
- **Root cause:** live-only dashboard auto-refresh edited the same message every **3 s**, up to **600 ticks** (30 min). `anyActive` was computed from *all* global OpenCode active sessions (`/api/session/active`) instead of the dashboard's own session family, so it kept refreshing while an unrelated long session was running. 600 edits in 30 min tripped Telegram's long flood wait (~2.4 h). Then the bot's 429 handling slept `retry_after` seconds *inside* `editOne`/`sendMessageWithRetry`, holding `runPrompt`'s `runs` lock for hours (blocking normal message handling and causing the apparent "stop"). `sendVoiceNote` had no 429 handling at all.
- **Fix (bot, repo + live):** new global Telegram flood gate (`tgFloodUntil`) for send/edit methods; `tg` fails fast with `floodGate` while active and records `parameters.retry_after` on any 429. Inline retries only wait when `retry_after` is short (<= 8 s); long waits throw immediately. Failed final replies (text/voice fallback) are queued in `state.pendingReplies` (last 5, mode 600) and drained in order once the gate clears; `runPrompt` always releases `runs` in `finally` and delivery errors are caught. `sendVoiceNote` now parses 429 and retries only short waits. Cold-start view renders are skipped during the gate (final state re-rendered after). Added test 74 (long 429 fails fast in ~13 ms, queues reply, drain respects gate then delivers after reset) → `270/270` voice tests.
- **Fix (live dashboard):** `anyActive` now only true for a session in the dashboard's family; auto-refresh interval **3 s → 15 s**, max ticks **600 → 40** (10 min); skip `editMessageText` when dashboard text is unchanged; any 429 pauses auto-refresh and stops the timer; manual refresh during the gate answers the callback with an alert instead of calling Telegram; `/dashboard` during the gate is skipped quietly. Env overrides: `OPENCODE_TELEGRAM_DASH_REFRESH_MS`, `OPENCODE_TELEGRAM_DASH_MAX_TICKS`.
- **Deployed live:** live bot patched (backup `.bak.ratefix`, dashboard/steering preserved), restarted pid 3765 at 23:26Z. On startup the online notice hit the same 429 (retry after 5780 s → until 01:02:54Z); the bot recorded the gate without sleeping and kept polling/event stream connected. Any replies attempted before 01:02:54Z are queued and will auto-drain after the gate expires. Voice kernel `mxffgamer/opencode-voice-v2` is RUNNING/healthy (Tunnel refreshed 23:20:53Z).
