# Third-party notices

This package bundles or downloads the following third-party components.

## kokoro-onnx — MIT
- Project: `thewh1teagle/kokoro-onnx` (https://github.com/thewh1teagle/kokoro-onnx)
- License: MIT
- Used by: `kernel_service.py` (TTS). Runtime model/voice assets are downloaded at kernel startup from the `model-files-v1.1` release into `/kaggle/working/voice_models/kokoro/` (reused only while the kernel stays alive; not persistent across fresh sessions):
  - `kokoro-v1.0.int8.onnx` (int8, preferred)
  - `kokoro-v1.0.fp16.onnx` (fp16 fallback)
  - `kokoro-v1.0.onnx` (fp32 fallback)
  - `voices-v1.0.bin` (54 voices incl. `af_heart`)
- Download base: `https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.1/<asset>`
- Usage pattern copied from the official example: `Kokoro(model_path, voices_path)` → `kokoro.create(text, voice=..., speed=..., lang=...)`.

## faster-whisper — MIT
- Project: `SYSTRAN/faster-whisper` (https://github.com/SYSTRAN/faster-whisper)
- License: MIT
- Used by: `kernel_service.py` (STT). `WhisperModel("base", device="cpu", compute_type="int8")`; audio decoded to raw PCM by ffmpeg → numpy float32 (bypasses PyAV `decode_audio`).

## @breezystack/lamejs v1.2.7 — LGPL-3.0
- Project: `@breezystack/lamejs` (LAME MP3 encoder ported to JavaScript)
- License: LGPL-3.0
- Vendored copy: `skills/telegram-voice/scripts/lamejs.js` (source included in this repo).
- Used by: `opencode-telegram-bot.mjs` to transcode Kokoro WAV (24 kHz mono 16-bit PCM) to MP3 for Telegram `sendVoice`. No npm runtime dependency; imported at runtime via `fileURLToPath`.
- LGPL notice: the vendored source is provided under LGPL-3.0; if you modify it, recipients must be able to relink against a modified version.

## Models / voices download source
- `thewh1teagle/kokoro-onnx` release `model-files-v1.1` (see kokoro-onnx entry above).
- faster-whisper `base` model is fetched from Hugging Face (SYSTRAN/faster-whisper) at kernel startup into `/kaggle/working/voice_models/faster-whisper/`.

## Runtime dependencies (not bundled)
- `onnxruntime`, `fastapi`, `uvicorn`, `python-multipart`, `numpy` (kernel, installed by pip at startup); `ffmpeg` + `espeak-ng` (kernel, apt-installed at startup). Each carries its own license; not redistributed here.

## Repository license
This repository carries no `LICENSE` file; none is invented or assumed here. Third-party components remain under their respective licenses listed above.
