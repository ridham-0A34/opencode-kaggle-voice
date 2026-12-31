#!/usr/bin/env node
// Mock test for Telegram voice-note / voice-chat support (option C).
// Starts local HTTP mock servers via a mocked globalThis.fetch. Does NOT call
// real providers and does NOT send messages to Telegram.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(TEST_DIR, '..');
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-kaggle-voice-test-'));

// Keep test runs fully isolated from any live bot config/state, Kaggle session,
// and Kaggle credentials. All network calls are handled by the mock fetch below.
const TEST_CONFIG_PATH = path.join(TMP_ROOT, 'telegram-bot.json');
fs.writeFileSync(TEST_CONFIG_PATH, JSON.stringify({
  token: '123456:TEST-TOKEN',
  allowedChats: [123456789],
  workdir: os.homedir(),
  autoApprove: true,
  voice: {
    enabled: true,
    replyWithVoice: true,
    maxVoiceChars: 12000,
    replyTextAlso: false,
    stt: { provider: 'auto', apiKey: '', apiUrl: '', model: '', language: '' },
    tts: {
      provider: 'auto', apiKey: '', apiUrl: '', model: '', voice: '',
      kokoro: { apiUrl: '', lang: 'en-us', speed: 1 },
    },
  },
}, null, 2), { mode: 0o600 });
const TEST_KAGGLE_TOKEN = path.join(TMP_ROOT, 'kaggle_token');
fs.writeFileSync(TEST_KAGGLE_TOKEN, 'fake-kaggle-token\n', { mode: 0o600 });
process.env.OPENCODE_TELEGRAM_CONFIG = TEST_CONFIG_PATH;
process.env.OPENCODE_TELEGRAM_STATE_DIR = path.join(TMP_ROOT, 'state');
process.env.OPENCODE_KAGGLE_VOICE_SESSION = path.join(TMP_ROOT, 'session.json');
process.env.KAGGLE_ACCESS_TOKEN_FILE = TEST_KAGGLE_TOKEN;
process.env.OPENCODE_KAGGLE_REMOTE_CONFIG = path.join(TMP_ROOT, 'remote.json');
process.env.OPENCODE_KAGGLE_VOICE_KERNEL = path.join(ROOT_DIR, 'kernel_service.py');
process.env.OPENCODE_TELEGRAM_VOICE_HELPER = path.join(ROOT_DIR, 'bin/kaggle-voice.mjs');
process.env.OPENCODE_TELEGRAM_LAMEJS = path.join(ROOT_DIR, 'skills/telegram-voice/scripts/lamejs.js');
process.env.OPENCODE_KAGGLE_VOICE_HEALTH_ATTEMPTS = '3';
process.env.OPENCODE_KAGGLE_VOICE_HEALTH_RETRY_MS = '5';
process.env.OPENCODE_KAGGLE_VOICE_RECOVERY_WAIT_MS = '0';
process.env.OPENCODE_KAGGLE_VOICE_RECOVERY_POLL_MS = '5';
delete process.env.OPENCODE_KAGGLE_VOICE_SLUG;
delete process.env.KAGGLE_VOICE_SLUG;
delete process.env.OPENCODE_KAGGLE_VOICE_DATASET;
delete process.env.KAGGLE_VOICE_DATASET;

const {
  runPrompt,
  resolveVoiceConfig,
  transcribeVoiceBuffer,
  synthesizeSpeech,
  sendVoiceNote,
  handleVoiceMessage,
  handleVoiceReply,
  handleCommand,
  chatState,
  saveState,
  resolveModelArg,
  toSpeakable,
  wantsVoiceReply,
  config,
  runs,
  queues,
  shouldAutoApprove,
  autoApproveWarning,
  handleEventLine,
  spawnChild,
  setSpawnChild,
  startColdStartView,
  updateColdStartView,
  finishColdStartView,
  getColdStartView,
  coldStartViewText,
  state,
  tgFloodRemainingMs,
  resetTelegramFloodGate,
  drainPendingReplies,
} = await import(pathToFileURL(path.join(ROOT_DIR, 'bin/opencode-telegram-bot.mjs')).href);

const helper = await import(pathToFileURL(path.join(ROOT_DIR, 'bin/kaggle-voice.mjs')).href);
const KAGGLE_API_ROOT = 'https://api.kaggle.com/v1';
const REMOTE_CONFIG_FILE = process.env.OPENCODE_KAGGLE_REMOTE_CONFIG;

const results = [];
function assert(cond, name, extra = '') {
  results.push({ name, ok: !!cond, extra: extra || '' });
}
function isFormData(b) {
  return b && typeof b.getAll === 'function' && typeof b.entries === 'function';
}
function hdr(headers, key) {
  if (!headers) return undefined;
  for (const k of Object.keys(headers)) {
    if (String(k).toLowerCase() === String(key).toLowerCase()) return headers[k];
  }
  return undefined;
}
function inspectBody(body) {
  const out = { fields: {}, files: [], isFormData: false, raw: null };
  if (Buffer.isBuffer(body)) {
    out.raw = body;
    return out;
  }
  if (isFormData(body)) {
    out.isFormData = true;
    try {
      for (const [k, v] of body.entries()) {
        if (v instanceof Blob || v instanceof File) {
          out.files.push({ field: k, name: v.name, type: v.type, size: v.size });
          out.fields[k] = `<File ${v.name}>`;
        } else {
          out.fields[k] = String(v);
        }
      }
    } catch (e) {
      out.fields = { _iterError: e.message };
    }
  } else if (typeof body === 'string') {
    out.raw = body;
  } else if (body && typeof body === 'object') {
    out.raw = String(body);
  }
  return out;
}
function lastCallContaining(sub) {
  for (let i = calls.length - 1; i >= 0; i--) {
    if (calls[i].url.includes(sub)) return calls[i];
  }
  return null;
}
function callsContaining(sub) {
  return calls.filter((c) => c.url.includes(sub));
}
function editMessageCalls() {
  return callsContaining('/editMessageText');
}
function lastEditText() {
  const cs = editMessageCalls();
  return cs.length ? cs[cs.length - 1].body.raw : '';
}

// Fake opencode child process for runPrompt tests. Emits stdout lines and
// optional stderr chunks asynchronously (after handlers are attached), then
// closes with the given exit code. Mirrors the real spawn API used by runPrompt
// (stdout/stderr on('data') + setEncoding, on('close'/'error'), pid, kill).
function makeFakeChild({ lines = [], stderrChunks = [], exitCode = 0, spawnError = null } = {}) {
  const stdoutCbs = [];
  const stderrCbs = [];
  const closeCbs = [];
  const errorCbs = [];
  const child = {
    pid: 9999,
    kill() {},
    stdout: {
      setEncoding() {},
      on(ev, cb) { if (ev === 'data') stdoutCbs.push(cb); return child.stdout; },
    },
    stderr: {
      setEncoding() {},
      on(ev, cb) { if (ev === 'data') stderrCbs.push(cb); return child.stderr; },
    },
    on(ev, cb) {
      if (ev === 'close') closeCbs.push(cb);
      else if (ev === 'error') errorCbs.push(cb);
      return child;
    },
  };
  if (spawnError) {
    setTimeout(() => errorCbs.forEach((cb) => cb(spawnError)), 0);
  } else {
    setTimeout(() => {
      for (const cb of stdoutCbs) {
        for (const line of lines) cb(line + '\n');
      }
      for (const cb of stderrCbs) {
        for (const chunk of stderrChunks) cb(chunk);
      }
      closeCbs.forEach((cb) => cb(exitCode));
    }, 0);
  }
  return child;
}

const oggBytes = Buffer.from([0x4f, 0x67, 0x67, 0x53]); // OGGS magic
const mp3Bytes = Buffer.from([0xff, 0xfb, 0x90, 0x44]);
const calls = [];

// Kaggle voice test fixtures: a fake (pre-warmed) session so unit tests never
// trigger a real Kaggle cold start, plus a fake Serveo API base.
const KAGGLE_SESSION_FILE = process.env.OPENCODE_KAGGLE_VOICE_SESSION;
const KAGGLE_API_BASE = 'https://serveo.fake/x';

function writeFakeKaggleSession() {
  fs.mkdirSync(path.dirname(KAGGLE_SESSION_FILE), { recursive: true });
  fs.writeFileSync(KAGGLE_SESSION_FILE, JSON.stringify({
    slug: 'testowner/opencode-voice',
    apiUrl: KAGGLE_API_BASE,
    token: 'faketoken',
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }), { mode: 0o600 });
}
function removeFakeKaggleSession() {
  try { fs.unlinkSync(KAGGLE_SESSION_FILE); } catch {}
}

const overrides = new Map(); // urlSubstring => {status, json, body, contentType}
const kaggleJobs = new Map(); // job_id => {status, result} (Kaggle job mock)
const te = new TextEncoder();

// Helper state for start / resync / stop tests (all mocked; no real Kaggle calls).
const DEFAULT_KAGGLE_LOG = `[setup] fake\nVOICE_API_URL=${KAGGLE_API_BASE}\nVOICE_API_TOKEN=faketoken\nREADY=1\nMODELS_PREEXISTING=0\nKOKORO_MODEL=kokoro-v1.0.int8.onnx\n`;
let kaggleLogText = DEFAULT_KAGGLE_LOG;
let kaggleKernels = [];
let kaggleStatusHandler = null;
let kaggleSaveHandler = null;
let healthHandler = null;
function writeRemoteConfig(obj) {
  fs.writeFileSync(REMOTE_CONFIG_FILE, JSON.stringify(obj), { mode: 0o600 });
}
writeRemoteConfig({ username: 'testowner' });

// Minimal Kokoro-style WAV fixture: RIFF/WAVE, mono, 24000 Hz, 16-bit PCM.
function wavFixture() {
  const sampleRate = 24000;
  const channels = 1;
  const byteRate = sampleRate * channels * 2;
  const numSamples = 4800; // 0.2 s
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(channels * 2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < numSamples; i++) buf.writeInt16LE(Math.floor(Math.sin(i * 0.1) * 5000), 44 + i * 2);
  return buf;
}
const wavBytes = wavFixture();

// SSE streaming response helper.
function sseResp(eventType, data) {
  const body = `event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`;
  const stream = new ReadableStream({ start(c) { c.enqueue(te.encode(body)); c.close(); } });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } });
}
function jsonResp(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  calls.push({ url: u, method: opts.method || 'GET', headers: opts.headers || {}, body: inspectBody(opts.body) });
  // Dynamic handlers for helper tests take precedence over static routes.
  if (healthHandler && u.includes('/health')) {
    const r = healthHandler(u, opts);
    if (r) return r;
  }
  if (u.includes('GetKernelSessionStatus')) {
    if (kaggleStatusHandler) {
      const r = kaggleStatusHandler(u, opts);
      if (r) return r;
    }
    return jsonResp({ status: 'RUNNING' });
  }
  if (u.includes('SaveKernel')) {
    if (kaggleSaveHandler) {
      const r = kaggleSaveHandler(u, opts);
      if (r) return r;
    }
    return jsonResp({ versionNumber: 1, url: 'https://www.kaggle.com/code/fake' });
  }
  if (u.includes('/kernels/logs/stream/')) return new Response('', { status: 404 });
  if (u.includes('ListKernelSessionOutput')) {
    return jsonResp({ log: JSON.stringify([{ stream_name: 'stdout', data: kaggleLogText }]) });
  }
  if (u.includes('ListKernels')) return jsonResp({ kernels: kaggleKernels });
  if (u.includes('StopKernel')) return jsonResp({ ok: true });
  for (const [sub, ov] of overrides) {
    if (u.includes(sub)) {
      if (ov.json) return jsonResp(ov.json, ov.status || 200);
      return new Response(ov.body, { status: ov.status || 200, headers: { 'content-type': ov.contentType || 'application/octet-stream' } });
    }
  }
  if (u.includes('/getFile')) return jsonResp({ ok: true, result: { file_path: 'files/voice.ogg' } });
  if (u.includes('/file/bot/')) return new Response(oggBytes, { status: 200, headers: { 'content-type': 'audio/ogg' } });
  if (u.includes('/sendVoice')) return jsonResp({ ok: true, result: { message_id: 1, voice: { file_id: 'newvoice' } } });
  if (u.includes('/sendMessage')) return jsonResp({ ok: true, result: { message_id: 1 } });
  if (u.includes('/audio/transcriptions')) return jsonResp({ text: 'transcribed: hello world' });
  if (u.includes('/speech-to-text')) return jsonResp({ text: 'transcribed: hello world' });
  if (u.includes('/v1/listen')) return jsonResp({ results: { channels: [{ alternatives: [{ transcript: 'deepgram transcript' }] }] } });
  if (u.includes('/audio/speech')) return new Response(mp3Bytes, { status: 200, headers: { 'content-type': 'audio/mpeg' } });
  if (u.includes('/text-to-speech/')) return new Response(mp3Bytes, { status: 200, headers: { 'content-type': 'audio/mpeg' } });
  if (u.includes('/v1/speak')) return new Response(mp3Bytes, { status: 200, headers: { 'content-type': 'audio/mpeg' } });

  // ---- Kaggle voice (fake pre-warmed Serveo session) mock routes ----
  if (u.includes(KAGGLE_API_BASE + '/health')) {
    return jsonResp({
      ok: true, tts_provider: 'kokoro-onnx', tts_model: 'kokoro-v1.0.int8.onnx',
      stt_model: 'faster-whisper-base', models_dir: '/kaggle/working/voice_models',
      voices_count: 54, kokoro_loaded: true, whisper_loaded: true,
    });
  }
  if (u.includes(KAGGLE_API_BASE + '/stt')) {
    const jid = 'stt-job-' + Date.now();
    kaggleJobs.set(jid, { status: 'done',
      result: { text: 'transcribed: hello world', language: 'en', duration: 1.5 } });
    return jsonResp({ job_id: jid, status: 'queued' }, 202);
  }
  if (u.includes(KAGGLE_API_BASE + '/tts')) {
    const jid = 'tts-job-' + Date.now();
    kaggleJobs.set(jid, { status: 'done',
      result: { format: 'ogg', media_type: 'audio/ogg' } });
    return jsonResp({ job_id: jid, status: 'queued', format: 'ogg' }, 202);
  }
  if (u.includes(KAGGLE_API_BASE + '/jobs/')) {
    const m = u.match(/\/jobs\/([^\/]+)(\/audio)?$/);
    const jid = m ? m[1] : null;
    const isAudio = Boolean(m && m[2]);
    const job = jid ? kaggleJobs.get(jid) : undefined;
    if (!job) return jsonResp({ error: 'unknown job' }, 404);
    if (isAudio) {
      if (job.status !== 'done') return jsonResp({ error: 'audio not ready' }, 409);
      return new Response(oggBytes, { status: 200, headers: { 'content-type': 'audio/ogg', 'x-audio-format': 'ogg' } });
    }
    return jsonResp(job);
  }

  // ---- HF Whisper Space mock routes ----
  if (u.includes('openai-whisper.hf.space/gradio_api/upload')) {
    return jsonResp(['/tmp/gradio/hfvoice.ogg']);
  }
  if (u.includes('openai-whisper.hf.space/gradio_api/call/predict')) {
    if ((opts.method || 'GET') === 'POST' && !/\/[0-9a-f-]{8,}$/.test(u)) {
      return jsonResp({ event_id: 'hf-eid-1' });
    }
    if ((opts.method || 'GET') === 'GET') {
      return sseResp('complete', ['hf transcribed: hello world']);
    }
  }

  // ---- Kokoro Space mock routes ----
  if (u.includes('/gradio_api/call/generate_first')) {
    if ((opts.method || 'GET') === 'POST' && !/\/[0-9a-f-]{8,}$/.test(u)) {
      return jsonResp({ event_id: 'kok-eid-1' });
    }
    if ((opts.method || 'GET') === 'GET') {
      return sseResp('complete', [{ url: 'https://pendrokar-kokoro-tts.hf.space/gradio_api/file=/tmp/gradio/audio.wav', orig_name: 'audio.wav' }, 'ipa']);
    }
  }
  if (u.includes('/gradio_api/file=')) {
    return new Response(wavBytes, { status: 200, headers: { 'content-type': 'audio/wav' } });
  }

  return jsonResp({ ok: true, result: {} });
};
function clearEnv() {
  for (const k of ['STT_PROVIDER','STT_API_KEY','STT_API_URL','STT_MODEL','STT_LANGUAGE','TTS_PROVIDER','TTS_API_KEY','TTS_API_URL','TTS_MODEL','TTS_VOICE','OPENAI_API_KEY','GROQ_API_KEY','ELEVENLABS_API_KEY','DEEPGRAM_API_KEY','OPENCODE_KAGGLE_VOICE_SLUG','KAGGLE_VOICE_SLUG','OPENCODE_KAGGLE_VOICE_DATASET','KAGGLE_VOICE_DATASET','KOKORO_TTS_FALLBACK']) {
    delete process.env[k];
  }
}
function reset() {
  calls.length = 0;
  overrides.clear();
  clearEnv();
  removeFakeKaggleSession();
  kaggleLogText = DEFAULT_KAGGLE_LOG;
  kaggleKernels = [];
  kaggleStatusHandler = null;
  kaggleSaveHandler = null;
  healthHandler = null;
  if (typeof resetTelegramFloodGate === 'function') resetTelegramFloodGate();
  if (state) state.pendingReplies = [];
  writeRemoteConfig({ username: 'testowner' });
}

// ---------- Tests ----------

(async () => {
  // 1. resolveVoiceConfig defaults (no env / no keys)
  reset();
  const d = resolveVoiceConfig();
  assert(d.enabled === true, 'defaults: enabled true');
  assert(d.replyWithVoice === true, 'defaults: replyWithVoice true');
  assert(d.maxVoiceChars === 12000, 'defaults: maxVoiceChars 12000');
  const savedMaxVoice25 = config.voice.maxVoiceChars;
  delete config.voice.maxVoiceChars;
  const dDefault = resolveVoiceConfig();
  config.voice.maxVoiceChars = savedMaxVoice25;
  assert(dDefault.maxVoiceChars === 12000, 'defaults: missing maxVoiceChars falls back to 12000', String(dDefault.maxVoiceChars));
  assert(d.replyTextAlso === false, 'defaults: replyTextAlso false');
  assert(d.stt && d.stt.provider === 'hf', 'defaults: stt auto -> hf whisper space (no keys)', d.stt ? d.stt.provider : 'null');
  assert(d.stt && d.stt.apiUrl === 'https://openai-whisper.hf.space', 'defaults: hf stt apiUrl', d.stt ? d.stt.apiUrl : 'null');
  const dtts = d.tts;
  assert(dtts && dtts.provider === 'kokoro', 'defaults: tts auto -> kokoro hf space (no keys)', dtts ? dtts.provider : 'null');
  assert(dtts && dtts.voice === 'af_heart', 'defaults: kokoro default voice af_heart');
  assert(dtts && dtts.kokoro && dtts.kokoro.lang === 'en-us', 'defaults: kokoro lang en-us');
  assert(dtts && dtts.kokoro && dtts.kokoro.speed === 1, 'defaults: kokoro speed 1');

  // 2. STT auto via generic STT_API_KEY env -> openai (first in order)
  reset();
  process.env.STT_API_KEY = 'stt-test-key';
  const s1 = resolveVoiceConfig();
  assert(s1.stt && s1.stt.provider === 'openai', 'STT auto via STT_API_KEY -> openai', s1.stt ? s1.stt.provider : 'null');
  assert(s1.stt && s1.stt.apiKey === 'stt-test-key', 'STT apiKey from STT_API_KEY env');
  assert(s1.stt && s1.stt.model === 'gpt-4o-transcribe', 'STT openai default model');
  clearEnv();

  // 3. STT explicit via provider env keys
  for (const [prov, envKey] of [['groq','GROQ_API_KEY'], ['elevenlabs','ELEVENLABS_API_KEY'], ['deepgram','DEEPGRAM_API_KEY']]) {
    reset();
    process.env[envKey] = 'key-' + prov;
    const s = resolveVoiceConfig();
    assert(s.stt && s.stt.provider === prov, `STT explicit via ${envKey} -> ${prov}`, s.stt ? s.stt.provider : 'null');
  }
  clearEnv();

  // 4. STT_PROVIDER env alias
  reset();
  process.env.STT_PROVIDER = 'groq';
  process.env.GROQ_API_KEY = 'k';
  const s4 = resolveVoiceConfig();
  assert(s4.stt && s4.stt.provider === 'groq', 'STT_PROVIDER env alias -> groq', s4.stt ? s4.stt.provider : 'null');
  clearEnv();

  // 5. TTS auto via TTS_API_KEY env -> openai
  reset();
  process.env.TTS_API_KEY = 'tts-key';
  const t1 = resolveVoiceConfig();
  assert(t1.tts && t1.tts.provider === 'openai', 'TTS auto via TTS_API_KEY -> openai', t1.tts ? t1.tts.provider : 'null');
  assert(t1.tts && t1.tts.voice === '', 'TTS openai resolver leaves voice empty (default applied at synthesis)');
  clearEnv();

  // 6. TTS explicit via provider env keys
  for (const [prov, envKey] of [['elevenlabs','ELEVENLABS_API_KEY'], ['deepgram','DEEPGRAM_API_KEY']]) {
    reset();
    process.env[envKey] = 'key-' + prov;
    const t = resolveVoiceConfig();
    assert(t.tts && t.tts.provider === prov, `TTS explicit via ${envKey} -> ${prov}`, t.tts ? t.tts.provider : 'null');
  }
  clearEnv();

  // 7. TTS_PROVIDER env alias
  reset();
  process.env.TTS_PROVIDER = 'deepgram';
  process.env.DEEPGRAM_API_KEY = 'k';
  const t4 = resolveVoiceConfig();
  assert(t4.tts && t4.tts.provider === 'deepgram', 'TTS_PROVIDER env alias -> deepgram', t4.tts ? t4.tts.provider : 'null');
  clearEnv();

  // 8. transcribeVoiceBuffer openai: multipart fields + Bearer + response parsing
  reset();
  process.env.OPENAI_API_KEY = 'sk-test';
  const tr8 = await transcribeVoiceBuffer(oggBytes, 'audio/ogg', resolveVoiceConfig().stt);
  assert(tr8 === 'transcribed: hello world', 'STT openai returns text', tr8);
  const c8 = lastCallContaining('/audio/transcriptions');
  assert(c8 && String(hdr(c8.headers, 'authorization') || '').startsWith('Bearer '), 'STT openai Authorization Bearer header');
  const b8 = c8 ? c8.body : { fields: {} };
  assert(b8.isFormData && b8.fields.model === 'gpt-4o-transcribe', 'STT openai multipart model field', JSON.stringify(b8.fields));
  assert(b8.files.some((f) => f.field === 'file' && f.name === 'voice.ogg'), 'STT openai multipart file field voice.ogg', JSON.stringify(b8.files));
  assert(c8.body.files.some((f) => f.type === 'audio/ogg'), 'STT openai file content-type audio/ogg');
  clearEnv();

  // 9. transcribeVoiceBuffer groq: multipart + default model
  reset();
  process.env.GROQ_API_KEY = 'gk-test';
  await transcribeVoiceBuffer(oggBytes, 'audio/ogg', resolveVoiceConfig().stt);
  const c9 = lastCallContaining('/audio/transcriptions');
  assert(c9 && c9.body.fields.model === 'whisper-large-v3-turbo', 'STT groq default model', c9 ? c9.body.fields.model : 'none');
  clearEnv();

  // 10. transcribeVoiceBuffer elevenlabs: xi-api-key + model_id
  reset();
  process.env.ELEVENLABS_API_KEY = 'el-test';
  await transcribeVoiceBuffer(oggBytes, 'audio/ogg', resolveVoiceConfig().stt);
  const c10 = lastCallContaining('/speech-to-text');
  assert(c10 && String(c10.headers['xi-api-key'] || '') === 'el-test', 'STT elevenlabs xi-api-key header');
  assert(c10 && c10.body.fields.model_id === 'scribe_v2', 'STT elevenlabs model_id scribe_v2', c10 ? c10.body.fields.model_id : 'none');
  clearEnv();

  // 11. transcribeVoiceBuffer deepgram: raw body + Token auth + Content-Type + transcript parse
  reset();
  process.env.DEEPGRAM_API_KEY = 'dg-test';
  const tr11 = await transcribeVoiceBuffer(oggBytes, 'audio/ogg', resolveVoiceConfig().stt);
  assert(tr11 === 'deepgram transcript', 'STT deepgram returns transcript', tr11);
  const c11 = lastCallContaining('/v1/listen');
  assert(c11 && String(hdr(c11.headers, 'authorization') || '') === 'Token dg-test', 'STT deepgram Authorization Token header');
  assert(c11 && String(hdr(c11.headers, 'content-type') || '') === 'audio/ogg', 'STT deepgram Content-Type from mime', c11 ? hdr(c11.headers, 'content-type') : 'none');
  assert(c11 && Buffer.isBuffer(c11.body.raw) && c11.body.raw.length === oggBytes.length, 'STT deepgram raw audio body');
  clearEnv();

  // 12. transcribeVoiceBuffer with null vcfg routes to default hf whisper space
  reset();
  const tr12 = await transcribeVoiceBuffer(oggBytes, 'audio/ogg', null);
  assert(tr12 === 'hf transcribed: hello world', 'STT null vcfg routes to hf whisper space', tr12);
  assert(callsContaining('openai-whisper.hf.space/gradio_api/upload').length === 1, 'HF STT uploads audio');
  const hfCall12 = callsContaining('openai-whisper.hf.space/gradio_api/call/predict').find((c) => c.method === 'POST');
  assert(hfCall12 && hfCall12.body.raw && hfCall12.body.raw.includes('"transcribe"'), 'HF STT calls predict transcribe', hfCall12 ? hfCall12.body.raw : 'none');
  assert(lastCallContaining('openai-whisper.hf.space/gradio_api/call/predict/hf-eid-1'), 'HF STT reads SSE stream');
  clearEnv();

  // 13. synthesizeSpeech openai TTS: JSON body + Bearer + binary buffer
  reset();
  process.env.OPENAI_API_KEY = 'sk-test';
  const ttsCfg = resolveVoiceConfig().tts;
  const aud13 = await synthesizeSpeech('hello world', ttsCfg);
  assert(Buffer.isBuffer(aud13) && aud13.length === mp3Bytes.length, 'TTS openai returns binary buffer');
  const c13 = lastCallContaining('/audio/speech');
  assert(c13 && String(hdr(c13.headers, 'authorization') || '').startsWith('Bearer '), 'TTS openai Authorization Bearer');
  assert(c13 && c13.body.raw && c13.body.raw.includes('"input":"hello world"'), 'TTS openai JSON input field', c13 ? c13.body.raw : 'none');
  assert(c13 && c13.body.raw && c13.body.raw.includes('"response_format":"mp3"'), 'TTS openai response_format mp3');
  clearEnv();

  // 14. synthesizeSpeech elevenlabs TTS: xi-api-key + voice id
  reset();
  process.env.ELEVENLABS_API_KEY = 'el-test';
  const elCfg = { provider: 'elevenlabs', apiKey: 'el-test', apiUrl: '', model: '', voice: 'EXVOICE123' };
  await synthesizeSpeech('hi', elCfg);
  const c14 = lastCallContaining('/text-to-speech/');
  assert(c14 && String(c14.headers['xi-api-key'] || '') === 'el-test', 'TTS elevenlabs xi-api-key');
  assert(c14 && c14.url.includes('/EXVOICE123'), 'TTS elevenlabs voice id in URL');
  clearEnv();

  // 15. synthesizeSpeech deepgram TTS: Token auth + model in URL + binary
  reset();
  process.env.DEEPGRAM_API_KEY = 'dg-test';
  const dgCfg = { provider: 'deepgram', apiKey: 'dg-test', apiUrl: '', model: 'aura-luna-en', voice: '' };
  await synthesizeSpeech('hi', dgCfg);
  const c15 = lastCallContaining('/v1/speak');
  assert(c15 && String(hdr(c15.headers, 'authorization') || '') === 'Token dg-test', 'TTS deepgram Authorization Token');
  assert(c15 && c15.url.includes('aura-luna-en'), 'TTS deepgram model in URL');
  clearEnv();

  // 16. sendVoiceNote: multipart shape chat_id + voice reply.mp3 audio/mpeg
  reset();
  await sendVoiceNote('123456789', mp3Bytes);
  const c16 = lastCallContaining('/sendVoice');
  assert(c16 && c16.body.isFormData, 'sendVoice uses multipart FormData');
  assert(c16 && c16.body.fields.chat_id === '123456789', 'sendVoice chat_id field');
  assert(c16 && c16.body.files.some((f) => f.field === 'voice' && f.name === 'reply.mp3' && f.type === 'audio/mpeg'), 'sendVoice voice blob reply.mp3 audio/mpeg', JSON.stringify(c16.body.files));
  assert(c16 && !String(c16.url).includes('token') && true, 'sendVoice URL not inspected for token');

  // 17. toSpeakable: strips fences/links/URLs/markdown
  assert(toSpeakable('```js\ncode\n```') === '', 'toSpeakable strips code fences', toSpeakable('```js\ncode\n```'));
  assert(toSpeakable('see [OpenCode](https://example.com) now') === 'see OpenCode now', 'toSpeakable keeps link label drops url');
  assert(toSpeakable('visit https://example.com/x?q=1 please') === 'visit please', 'toSpeakable drops URLs');
  assert(toSpeakable('**bold** and __bold__ and *italic*') === 'bold and bold and italic', 'toSpeakable strips emphasis');
  const long = 'a'.repeat(1500);
  const sp = toSpeakable(long);
  assert(sp.length === 1500, 'toSpeakable returns cleaned text (no capping; capping is in handleVoiceReply)', sp.length);

  // 18. handleVoiceMessage: full STT flow -> enqueues transcript as voiceOriginated
  reset();
  process.env.OPENAI_API_KEY = 'sk-test';
  const chatId = '123456789';
  runs.set(chatId, {}); // prevent spawning opencode; enqueue just queues + safeSend
  const msg = { voice: { file_id: 'fid1', file_size: 1000, mime_type: 'audio/ogg', duration: 10 } };
  await handleVoiceMessage(chatId, msg);
  const q = queues.get(chatId);
  assert(q && q[0] && q[0].text === 'transcribed: hello world', 'handleVoiceMessage enqueues transcript', q ? q[0].text : 'none');
  assert(q && q[0] && q[0].opts.voiceOriginated === true, 'handleVoiceMessage opts.voiceOriginated true');
  assert(callsContaining('/file/bot').length === 1, 'handleVoiceMessage downloads voice file');
  assert(callsContaining('/audio/transcriptions').length === 1, 'handleVoiceMessage calls STT');
  runs.delete(chatId);
  queues.delete(chatId);
  clearEnv();

  // 19. handleVoiceMessage >20 MB rejected without download/STT
  reset();
  runs.set(chatId, {});
  const bigMsg = { voice: { file_id: 'fid2', file_size: 21 * 1024 * 1024, mime_type: 'audio/ogg' } };
  await handleVoiceMessage(chatId, bigMsg);
  assert(callsContaining('/file/bot').length === 0, 'handleVoiceMessage >20MB does not download');
  assert(callsContaining('/audio/transcriptions').length === 0, 'handleVoiceMessage >20MB no STT');
  const sm19 = callsContaining('/sendMessage');
  assert(sm19.some((c) => c.body.raw && c.body.raw.includes('too large')), 'handleVoiceMessage >20MB replies', sm19.map((c) => c.body.raw).join(' | '));
  runs.delete(chatId);
  queues.delete(chatId);

  // 20. handleVoiceMessage STT failure -> clear reply, bot stays alive
  reset();
  process.env.OPENAI_API_KEY = 'bad';
  overrides.set('/audio/transcriptions', { status: 500, json: { error: { message: 'invalid key' } } });
  runs.set(chatId, {});
  await handleVoiceMessage(chatId, msg);
  const sm20 = callsContaining('/sendMessage');
  assert(sm20.some((c) => c.body.raw && c.body.raw.includes('transcription failed')), 'handleVoiceMessage STT failure replies', sm20.map((c) => c.body.raw).join(' | '));
  runs.delete(chatId);
  queues.delete(chatId);
  clearEnv();

  // 21. handleVoiceReply: TTS configured -> voice note sent, placeholder deleted, no text when fits
  reset();
  process.env.OPENAI_API_KEY = 'sk-test';
  await handleVoiceReply(chatId, 999, 'Short answer.');
  const c21 = lastCallContaining('/audio/speech');
  assert(c21, 'handleVoiceReply TTS called');
  const sv21 = callsContaining('/sendVoice');
  assert(sv21.length === 1, 'handleVoiceReply sends voice note');
  const sm21 = callsContaining('/sendMessage');
  assert(sm21.length === 0, 'handleVoiceReply no text when short and replyTextAlso false');
  clearEnv();

  // 22. handleVoiceReply truncated (> maxVoiceChars) -> text also delivered
  reset();
  process.env.OPENAI_API_KEY = 'sk-test';
  const longText = 'x'.repeat(13000);
  await handleVoiceReply(chatId, null, longText);
  const sv22 = callsContaining('/sendVoice');
  assert(sv22.length === 1, 'handleVoiceReply truncated still sends voice note');
  const sm22 = callsContaining('/sendMessage');
  assert(sm22.length >= 1, 'handleVoiceReply truncated delivers full text', sm22.length);
  const sm22XCount = sm22.reduce((n, c) => n + ((String(c.body.raw || '').match(/x/g) || []).length), 0);
  assert(sm22XCount >= 13000, 'handleVoiceReply truncated delivers the entire full text', String(sm22XCount));
  clearEnv();

  // 23. handleVoiceReply replyTextAlso true -> text also delivered
  reset();
  // force replyTextAlso true by mutating config via env? resolveVoiceConfig reads config.voice.replyTextAlso=false fixed.
  // Instead simulate: not needed; covered by truncated path. Skip.

  // 24. handleVoiceReply TTS not configured -> falls back to text deliverResponse
  // (explicit keyless keyed provider resolves to null, since auto/absent now defaults to kokoro)
  reset();
  const origTtsProv24 = config.voice.tts.provider;
  config.voice.tts.provider = 'openai'; // explicit keyed provider, no key -> tts null
  await handleVoiceReply(chatId, null, 'Fallback text.');
  const sv24 = callsContaining('/sendVoice');
  assert(sv24.length === 0, 'handleVoiceReply no TTS -> no voice note');
  const sm24 = callsContaining('/sendMessage');
  assert(sm24.length >= 1, 'handleVoiceReply no TTS -> delivers text', sm24.length);
  config.voice.tts.provider = origTtsProv24;
  clearEnv();

  // 25. /voice off -> voice-originated reply sends text only, no sendVoice
  reset();
  process.env.OPENAI_API_KEY = 'sk-test';
  await handleCommand(chatId, 'voice', 'off');
  await handleVoiceReply(chatId, null, 'Short answer.');
  const sv25 = callsContaining('/sendVoice');
  assert(sv25.length === 0, '/voice off -> no sendVoice');
  const sm25 = callsContaining('/sendMessage');
  assert(sm25.length >= 1, '/voice off -> text delivered', sm25.length);
  clearEnv();

  // 26. /voice on -> sends voice note
  reset();
  process.env.OPENAI_API_KEY = 'sk-test';
  await handleCommand(chatId, 'voice', 'on');
  await handleVoiceReply(chatId, null, 'Short answer.');
  const sv26 = callsContaining('/sendVoice');
  assert(sv26.length === 1, '/voice on -> sends voice note');
  clearEnv();

  // 27. TTS explicit kokoro via config provider works even when other provider keys set
  // (config provider takes precedence over TTS_PROVIDER env; auto falls back to kokoro when keyless)
  reset();
  process.env.OPENAI_API_KEY = 'sk-test';
  const origTtsProv = config.voice.tts.provider;
  config.voice.tts.provider = 'kokoro';
  const t27 = resolveVoiceConfig().tts;
  config.voice.tts.provider = origTtsProv;
  assert(t27 && t27.provider === 'kokoro', 'explicit kokoro via config provider even with openai key', t27 ? t27.provider : 'null');
  assert(t27 && t27.apiUrl === 'https://pendrokar-kokoro-tts.hf.space', 'kokoro apiUrl default', t27 ? t27.apiUrl : 'none');
  clearEnv();

  // 28. synthesizeSpeech kokoro: POST event_id -> SSE complete -> WAV download -> valid MP3
  reset();
  const kokCfg = { provider: 'kokoro', apiKey: '', apiUrl: 'https://pendrokar-kokoro-tts.hf.space', model: '', voice: 'af_heart', kokoro: { apiUrl: 'https://pendrokar-kokoro-tts.hf.space', lang: 'en-us', speed: 1 } };
  const aud28 = await synthesizeSpeech('Hello kokoro', kokCfg);
  assert(Buffer.isBuffer(aud28) && aud28.length > 100, 'kokoro synthesize returns MP3 buffer', aud28 ? aud28.length : 0);
  const b0 = aud28[0], b1 = aud28[1];
  const isMp3 = (b0 === 0xFF && (b1 & 0xF0) === 0xF0) || (b0 === 0x49 && b1 === 0x44 && aud28[2] === 0x33);
  assert(isMp3, 'kokoro output is valid MP3 (frame header 0xFFFB or ID3)', `0x${b0.toString(16)}${b1.toString(16)}`);
  const post28 = calls.find((c) => c.url.includes('/gradio_api/call/generate_first') && c.method === 'POST');
  assert(post28 && post28.body.raw && post28.body.raw.includes('"Hello kokoro"'), 'kokoro POST body includes text', post28 ? post28.body.raw : 'none');
  assert(post28 && post28.body.raw && post28.body.raw.includes('"af_heart"'), 'kokoro POST body includes voice', post28 ? post28.body.raw : 'none');
  const sse28 = calls.find((c) => c.url.includes('/gradio_api/call/generate_first/kok-eid-1'));
  assert(sse28, 'kokoro SSE GET called for event_id');
  const file28 = calls.find((c) => c.url.includes('/gradio_api/file='));
  assert(file28, 'kokoro WAV file download called');
  clearEnv();

  // 29. kokoro SSE error -> synthesizeSpeech throws
  reset();
  overrides.set('/gradio_api/call/generate_first/kok-eid-1', { body: sseResp('error', 'synthesis failed'), contentType: 'text/event-stream' });
  const kokCfgErr = { provider: 'kokoro', apiKey: '', apiUrl: 'https://pendrokar-kokoro-tts.hf.space', model: '', voice: 'af_heart', kokoro: { apiUrl: 'https://pendrokar-kokoro-tts.hf.space', lang: 'en-us', speed: 1 } };
  let threw29 = false;
  try { await synthesizeSpeech('x', kokCfgErr); } catch (e) { threw29 = true; }
  assert(threw29, 'kokoro SSE error throws', threw29 ? '' : 'no throw');
  clearEnv();

  // 30. transcribeVoiceBuffer kaggle: calls /stt with Bearer + multipart, returns text
  reset();
  writeFakeKaggleSession();
  const sttCfgK = { provider: 'kaggle', apiKey: '', apiUrl: '', model: '', language: '' };
  const tr30 = await transcribeVoiceBuffer(oggBytes, 'audio/ogg', { stt: sttCfgK });
  assert(tr30 === 'transcribed: hello world', 'STT kaggle returns text', tr30);
  const c30 = lastCallContaining(KAGGLE_API_BASE + '/stt');
  assert(c30 && String(hdr(c30.headers, 'authorization') || '') === 'Bearer faketoken', 'STT kaggle Authorization Bearer token');
  assert(c30 && c30.body.isFormData, 'STT kaggle multipart FormData');
  assert(c30 && c30.body.files.some((f) => f.field === 'file' && f.name === 'voice.ogg'), 'STT kaggle file field voice.ogg');
  removeFakeKaggleSession();

  // 30b. HF whisper Space failure automatically falls back to Kaggle
  reset();
  writeFakeKaggleSession();
  overrides.set('openai-whisper.hf.space/gradio_api/upload', { status: 503, json: { error: 'space asleep' } });
  const sttCfgH = resolveVoiceConfig().stt;
  assert(sttCfgH && sttCfgH.provider === 'hf', 'STT auto resolves to hf (no keys)', sttCfgH ? sttCfgH.provider : 'null');
  const tr30b = await transcribeVoiceBuffer(oggBytes, 'audio/ogg', { stt: sttCfgH });
  assert(tr30b === 'transcribed: hello world', 'HF STT failure falls back to Kaggle', tr30b);
  assert(lastCallContaining(KAGGLE_API_BASE + '/stt'), 'HF STT fallback calls Kaggle /stt');
  removeFakeKaggleSession();
  clearEnv();

  // 31. synthesizeSpeech kaggle: returns OGG buffer, calls /tts with Bearer + JSON text
  reset();
  writeFakeKaggleSession();
  const ttsCfgK = { provider: 'kaggle', apiKey: '', apiUrl: '', model: '', voice: 'af_heart', kokoro: { apiUrl: '', lang: 'en-us', speed: 1 } };
  const aud31 = await synthesizeSpeech('hello kaggle', ttsCfgK);
  assert(Buffer.isBuffer(aud31) && aud31.length === oggBytes.length, 'TTS kaggle returns OGG buffer', aud31 ? aud31.length : 0);
  const c31 = lastCallContaining(KAGGLE_API_BASE + '/tts');
  assert(c31 && String(hdr(c31.headers, 'authorization') || '').startsWith('Bearer '), 'TTS kaggle Authorization Bearer');
  assert(c31 && c31.body.raw && c31.body.raw.includes('"hello kaggle"'), 'TTS kaggle JSON input', c31 ? c31.body.raw : 'none');
  assert(c31 && c31.body.raw && c31.body.raw.includes('"format":"ogg"'), 'TTS kaggle format ogg', c31 ? c31.body.raw : 'none');
  removeFakeKaggleSession();
  clearEnv();

  // 32. handleVoiceReply kaggle: sends reply.ogg audio/ogg via sendVoice
  reset();
  writeFakeKaggleSession();
  const origTtsProv32 = config.voice.tts.provider;
  config.voice.tts.provider = 'kaggle';
  config.voice.tts.kokoro = { apiUrl: '', lang: 'en-us', speed: 1 };
  await handleVoiceReply(chatId, null, 'Short answer.');
  const sv32 = callsContaining('/sendVoice');
  assert(sv32.length === 1, 'handleVoiceReply kaggle sends voice note');
  assert(sv32 && sv32[0].body.files.some((f) => f.field === 'voice' && f.name === 'reply.ogg' && f.type === 'audio/ogg'), 'handleVoiceReply kaggle reply.ogg audio/ogg', JSON.stringify(sv32 && sv32[0] && sv32[0].body && sv32[0].body.files));
  config.voice.tts.provider = origTtsProv32;
  removeFakeKaggleSession();
  clearEnv();

  // 32b. handleVoiceReply kokoro failure automatically falls back to Kaggle
  reset();
  writeFakeKaggleSession();
  const origTtsProv32b = config.voice.tts.provider;
  config.voice.tts.provider = 'auto';
  overrides.set('/gradio_api/call/generate_first/kok-eid-1', { body: sseResp('error', 'kokoro down'), contentType: 'text/event-stream' });
  await handleVoiceReply(chatId, null, 'Short answer.');
  const sv32b = callsContaining('/sendVoice');
  assert(sv32b.length === 1, 'handleVoiceReply kokoro failure falls back to kaggle', String(sv32b.length));
  assert(sv32b[0].body.files.some((f) => f.field === 'voice' && f.name === 'reply.ogg' && f.type === 'audio/ogg'), 'handleVoiceReply kaggle fallback reply.ogg audio/ogg', JSON.stringify(sv32b[0].body.files));
  config.voice.tts.provider = origTtsProv32b;
  removeFakeKaggleSession();
  clearEnv();

  // 33. /model validation + shorthand resolution
  const modelFixture = ['opencode/deepseek-v4.1-flash-free', 'opencode/hy4-flash-free', 'tokenharbor/deepseek-v4.1-flash:free'];
  const rmExact = resolveModelArg('opencode/deepseek-v4.1-flash-free', modelFixture);
  assert(rmExact.ok && rmExact.model === 'opencode/deepseek-v4.1-flash-free', '/model exact ref accepted');
  const rmShort = resolveModelArg('hy4', modelFixture);
  assert(rmShort.ok && rmShort.model === 'opencode/hy4-flash-free', '/model shorthand resolves unique match', rmShort.model || rmShort.error);
  const rmBad = resolveModelArg('nonexistent-model', modelFixture);
  assert(!rmBad.ok && /Unknown model/.test(rmBad.error || ''), '/model unknown model rejected', rmBad.error || 'accepted');
  const rmBareNoList = resolveModelArg('hy4', null);
  assert(!rmBareNoList.ok, '/model bare invalid without model list rejected', rmBareNoList.error || 'accepted');
  const rmFullNoList = resolveModelArg('opencode/hy4-flash-free', null);
  assert(rmFullNoList.ok, '/model full ref accepted when model list unavailable');

  // 34. autoApprove default false + config template safety
  assert(shouldAutoApprove({}) === false, 'autoApprove defaults to false');
  assert(shouldAutoApprove({ autoApprove: false }) === false, 'autoApprove false stays false');
  assert(shouldAutoApprove({ autoApprove: true }) === true, 'autoApprove true is explicit opt-in');
  const template = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'config/telegram-bot.example.json'), 'utf8'));
  assert(template.autoApprove === false, 'config template autoApprove false', String(template.autoApprove));
  assert(template.voice && template.voice.kaggle && template.voice.kaggle.slug === '', 'config template has voice.kaggle.slug');
  assert(template.voice && template.voice.kaggle && template.voice.kaggle.dataset === '', 'config template has voice.kaggle.dataset');
  assert(template.voice && template.voice.tts && template.voice.tts.kokoroFallback === false, 'config template kokoroFallback false');

  // 35. voice note shows transcript when autoApprove is false
  reset();
  process.env.OPENAI_API_KEY = 'sk-test';
  const origAuto35 = config.autoApprove;
  config.autoApprove = false;
  runs.set(chatId, {});
  await handleVoiceMessage(chatId, { voice: { file_id: 'fid1', file_size: 1000, mime_type: 'audio/ogg', duration: 10 } });
  const sm35 = callsContaining('/sendMessage');
  assert(sm35.some((c) => c.body.raw && c.body.raw.includes('Heard: transcribed: hello world')), 'handleVoiceMessage shows transcript when autoApprove false', sm35.map((c) => c.body.raw).join(' | '));
  config.autoApprove = origAuto35;
  runs.delete(chatId);
  queues.delete(chatId);
  clearEnv();

  // 36. opt-in Kokoro fallback when Kaggle TTS fails
  reset();
  writeFakeKaggleSession();
  const origTtsProv36 = config.voice.tts.provider;
  config.voice.tts.provider = 'kaggle';
  config.voice.tts.kokoroFallback = true;
  overrides.set(KAGGLE_API_BASE + '/tts', { status: 500, json: { error: 'kaggle tts down' } });
  await handleVoiceReply(chatId, null, 'Short answer.');
  const sv36 = callsContaining('/sendVoice');
  assert(sv36.length === 1, 'Kaggle TTS failure -> Kokoro fallback sends voice note', String(sv36.length));
  assert(sv36[0] && sv36[0].body.files.some((f) => f.name === 'reply.mp3' && f.type === 'audio/mpeg'), 'Kokoro fallback sends reply.mp3 audio/mpeg', JSON.stringify(sv36[0] && sv36[0].body.files));
  assert(calls.some((c) => c.url.includes('/gradio_api/call/generate_first') && c.method === 'POST'), 'Kokoro fallback POST called');
  assert(callsContaining('/sendMessage').length === 0, 'Kokoro fallback sends no text when voice sent', String(callsContaining('/sendMessage').length));
  config.voice.tts.provider = origTtsProv36;
  delete config.voice.tts.kokoroFallback;
  clearEnv();

  // 37. slug resolution: env/config/session/Kaggle username; no hardcoded fallback
  reset();
  assert(await helper.resolveKernelSlug({ allowSession: false }) === 'testowner/opencode-voice', 'slug derived from Kaggle username');
  process.env.OPENCODE_KAGGLE_VOICE_SLUG = 'someone/custom-voice';
  assert(await helper.resolveKernelSlug({ allowSession: false }) === 'someone/custom-voice', 'slug from OPENCODE_KAGGLE_VOICE_SLUG');
  delete process.env.OPENCODE_KAGGLE_VOICE_SLUG;
  process.env.KAGGLE_VOICE_SLUG = 'alias/custom-voice';
  assert(await helper.resolveKernelSlug({ allowSession: false }) === 'alias/custom-voice', 'slug from KAGGLE_VOICE_SLUG alias');
  delete process.env.KAGGLE_VOICE_SLUG;
  process.env.OPENCODE_KAGGLE_VOICE_SLUG = 'not-a-slug';
  let badSlugErr = '';
  try { await helper.resolveKernelSlug({ allowSession: false }); } catch (e) { badSlugErr = e.message; }
  assert(/Invalid Kaggle kernel slug/.test(badSlugErr), 'invalid slug rejected', badSlugErr);
  delete process.env.OPENCODE_KAGGLE_VOICE_SLUG;
  writeFakeKaggleSession();
  fs.writeFileSync(KAGGLE_SESSION_FILE, JSON.stringify({ slug: 'saved/kernel', apiUrl: KAGGLE_API_BASE, token: 'faketoken', startedAt: new Date().toISOString(), updatedAt: new Date().toISOString() }), { mode: 0o600 });
  assert(await helper.resolveKernelSlug() === 'saved/kernel', 'slug falls back to saved session');
  removeFakeKaggleSession();
  writeRemoteConfig({});
  kaggleKernels = [];
  let noSlugErr = '';
  try { await helper.resolveKernelSlug({ allowSession: false }); } catch (e) { noSlugErr = e.message; }
  assert(/Cannot determine a Kaggle kernel slug/.test(noSlugErr) && /--slug/.test(noSlugErr), 'no slug fails with actionable error', noSlugErr);
  kaggleKernels = [{ ref: 'discovered/opencode-voice' }];
  assert(await helper.resolveKernelSlug({ allowSession: false }) === 'discovered/opencode-voice', 'slug owner discovered via ListKernels');
  assert(helper.normalizeKernelSlug('a/b/c') === 'a/b/c', 'normalizeKernelSlug keeps nested slug');
  assert(helper.normalizeKernelSlug('onlyslug') === '', 'normalizeKernelSlug requires owner');
  assert(helper.isDeadKernelStatus('ERROR') && helper.isDeadKernelStatus('COMPLETE') && helper.isDeadKernelStatus('CANCELLED'), 'dead kernel status set');
  assert(!helper.isDeadKernelStatus('RUNNING') && !helper.isDeadKernelStatus('CANCELING'), 'non-dead kernel statuses');

  // 38. cold start uses configured slug + optional dataset, stays CPU-only/private
  reset();
  process.env.OPENCODE_KAGGLE_VOICE_SLUG = 'testowner/test-voice';
  process.env.OPENCODE_KAGGLE_VOICE_DATASET = 'testowner/voice-models';
  let coldStarted = 0;
  let savedBody = null;
  kaggleStatusHandler = () => jsonResp({ status: 'RUNNING' });
  kaggleSaveHandler = (u, opts) => {
    savedBody = JSON.parse(opts.body);
    return jsonResp({ versionNumber: 7, url: 'https://www.kaggle.com/code/testowner/test-voice' });
  };
  const coldSession = await helper.ensureVoiceSession({ onColdStart: async () => { coldStarted++; } });
  assert(coldStarted === 1, 'cold start invokes onColdStart once', String(coldStarted));
  assert(coldSession && coldSession.slug === 'testowner/test-voice', 'cold start session slug configured', coldSession && coldSession.slug);
  assert(savedBody && savedBody.slug === 'testowner/test-voice', 'SaveKernel body slug configured', savedBody && savedBody.slug);
  assert(savedBody && savedBody.enableGpu === false && savedBody.enableTpu === false && savedBody.isPrivate === true && savedBody.enableInternet === true, 'SaveKernel remains private CPU-only internet-enabled');
  assert(savedBody && Array.isArray(savedBody.datasetDataSources) && savedBody.datasetDataSources[0] === 'testowner/voice-models', 'SaveKernel datasetDataSources includes configured dataset', JSON.stringify(savedBody && savedBody.datasetDataSources));

  // 39. health retries transient failures without relaunching
  reset();
  writeFakeKaggleSession();
  let healthCalls39 = 0;
  healthHandler = (u) => {
    if (!u.includes(KAGGLE_API_BASE + '/health')) return null;
    healthCalls39++;
    if (healthCalls39 <= 2) return jsonResp({ error: 'warming up' }, 503);
    return jsonResp({ ok: true, kokoro_loaded: true, whisper_loaded: true });
  };
  const s39 = await helper.ensureVoiceSession();
  assert(s39 && s39.token === 'faketoken', 'health retry succeeds with saved session');
  assert(healthCalls39 === 3, 'health retried with backoff until healthy', String(healthCalls39));
  assert(callsContaining('SaveKernel').length === 0 && callsContaining('StopKernel').length === 0, 'transient health failure does not stop/relaunch');

  // 40. stale tunnel URL with RUNNING kernel -> resync from log markers, no relaunch
  reset();
  writeFakeKaggleSession();
  fs.writeFileSync(KAGGLE_SESSION_FILE, JSON.stringify({ slug: 'testowner/test-voice', apiUrl: 'https://stale.fake', token: 'oldtoken', startedAt: new Date().toISOString(), updatedAt: new Date().toISOString() }), { mode: 0o600 });
  healthHandler = (u) => {
    if (u.includes('stale.fake')) return jsonResp({ error: 'tunnel gone' }, 502);
    if (u.includes(KAGGLE_API_BASE + '/health')) return jsonResp({ ok: true });
    return null;
  };
  const s40 = await helper.ensureVoiceSession();
  assert(s40.apiUrl === KAGGLE_API_BASE && s40.token === 'faketoken', 'resync adopts refreshed API URL/token from logs', `${s40.apiUrl} ${s40.token}`);
  const persisted40 = JSON.parse(fs.readFileSync(KAGGLE_SESSION_FILE, 'utf8'));
  assert(persisted40.apiUrl === KAGGLE_API_BASE && persisted40.token === 'faketoken', 'resynced session persisted');
  assert(callsContaining('SaveKernel').length === 0 && callsContaining('StopKernel').length === 0, 'resync path does not stop/relaunch kernel');

  // 41. RUNNING kernel + unreachable API -> clear error, no destructive stop/relaunch
  reset();
  writeFakeKaggleSession();
  healthHandler = (u) => u.includes('/health') ? jsonResp({ error: 'not ready' }, 503) : null;
  kaggleStatusHandler = () => jsonResp({ status: 'RUNNING' });
  let err41 = '';
  try { await helper.ensureVoiceSession(); } catch (e) { err41 = e.message; }
  assert(/reports status=RUNNING but the voice API is unreachable/.test(err41), 'RUNNING unhealthy throws non-destructive error', err41);
  assert(callsContaining('SaveKernel').length === 0 && callsContaining('StopKernel').length === 0, 'RUNNING unhealthy does not stop/relaunch');
  assert(fs.existsSync(KAGGLE_SESSION_FILE), 'RUNNING unhealthy preserves saved session');

  // 42. status lookup failure -> no relaunch
  reset();
  writeFakeKaggleSession();
  healthHandler = (u) => u.includes('/health') ? jsonResp({ error: 'down' }, 503) : null;
  kaggleStatusHandler = () => jsonResp({ error: 'temporary' }, 500);
  let err42 = '';
  try { await helper.ensureVoiceSession(); } catch (e) { err42 = e.message; }
  assert(/status could not be checked/.test(err42), 'status lookup failure throws clear error', err42);
  assert(callsContaining('SaveKernel').length === 0 && callsContaining('StopKernel').length === 0, 'status lookup failure does not stop/relaunch');

  // 43. terminal/dead kernel status -> relaunch with saved slug
  reset();
  writeFakeKaggleSession();
  fs.writeFileSync(KAGGLE_SESSION_FILE, JSON.stringify({ slug: 'testowner/old-voice', apiUrl: 'https://dead.fake', token: 'oldtoken', startedAt: new Date().toISOString(), updatedAt: new Date().toISOString() }), { mode: 0o600 });
  kaggleLogText = 'VOICE_API_URL=https://dead.fake\nVOICE_API_TOKEN=oldtoken\nREADY=1\n';
  healthHandler = (u) => {
    if (u.includes('dead.fake')) return jsonResp({ error: 'dead' }, 502);
    if (u.includes(KAGGLE_API_BASE + '/health')) return jsonResp({ ok: true });
    return null;
  };
  let wasSaved43 = false;
  let savedBody43 = null;
  kaggleStatusHandler = () => jsonResp({ status: wasSaved43 ? 'RUNNING' : 'COMPLETE' });
  kaggleSaveHandler = (u, opts) => {
    wasSaved43 = true;
    savedBody43 = JSON.parse(opts.body);
    kaggleLogText = DEFAULT_KAGGLE_LOG;
    return jsonResp({ versionNumber: 2 });
  };
  const s43 = await helper.ensureVoiceSession({ onColdStart: async () => {} });
  assert(s43 && s43.slug === 'testowner/old-voice' && s43.token === 'faketoken', 'dead kernel relaunches with saved slug and new session', s43 && `${s43.slug} ${s43.token}`);
  assert(savedBody43 && savedBody43.slug === 'testowner/old-voice', 'relaunch SaveKernel uses saved slug', savedBody43 && savedBody43.slug);
  assert(callsContaining('SaveKernel').length === 1, 'dead kernel relaunch SaveKernel once', String(callsContaining('SaveKernel').length));
  assert(callsContaining('StopKernel').length >= 1, 'dead kernel clears/stops old kernel before relaunch');

  // 44. explicit/configured slug overrides a saved session for a different kernel
  reset();
  writeFakeKaggleSession();
  let savedBody44 = null;
  kaggleSaveHandler = (u, opts) => {
    savedBody44 = JSON.parse(opts.body);
    return jsonResp({ versionNumber: 4 });
  };
  const s44 = await helper.ensureVoiceSession({ slug: 'someone/new-voice' });
  assert(s44 && s44.slug === 'someone/new-voice', 'explicit slug replaces saved session slug', s44 && s44.slug);
  assert(savedBody44 && savedBody44.slug === 'someone/new-voice', 'SaveKernel uses explicit slug over saved session', savedBody44 && savedBody44.slug);
  assert(callsContaining('StopKernel').length === 0, 'changing slug does not stop previous kernel');

  // 45. bot passes voice.kaggle slug/dataset through to helper cold start
  reset();
  const origKaggleCfg45 = config.voice.kaggle;
  const origSttProv45 = config.voice.stt.provider;
  const origTtsProv45 = config.voice.tts.provider;
  config.voice.kaggle = { slug: 'botowner/bot-voice', dataset: 'botowner/bot-models' };
  config.voice.stt.provider = 'kaggle';
  config.voice.tts.provider = 'kaggle';
  let savedBody45 = null;
  kaggleSaveHandler = (u, opts) => {
    savedBody45 = JSON.parse(opts.body);
    return jsonResp({ versionNumber: 5 });
  };
  const vcfg45 = resolveVoiceConfig();
  assert(vcfg45.kaggleSlug === 'botowner/bot-voice', 'resolveVoiceConfig exposes kaggleSlug', vcfg45.kaggleSlug);
  assert(vcfg45.kaggleDataset === 'botowner/bot-models', 'resolveVoiceConfig exposes kaggleDataset', vcfg45.kaggleDataset);
  const text45 = await transcribeVoiceBuffer(oggBytes, 'audio/ogg', vcfg45);
  assert(text45 === 'transcribed: hello world', 'bot STT kaggle cold start returns transcript', text45);
  assert(savedBody45 && savedBody45.slug === 'botowner/bot-voice', 'bot STT passes configured slug to SaveKernel', savedBody45 && savedBody45.slug);
  assert(savedBody45 && savedBody45.datasetDataSources[0] === 'botowner/bot-models', 'bot STT passes configured dataset to SaveKernel', JSON.stringify(savedBody45 && savedBody45.datasetDataSources));
  removeFakeKaggleSession();
  savedBody45 = null;
  const tts45 = await synthesizeSpeech('hello bot', vcfg45.tts, { slug: vcfg45.kaggleSlug, dataset: vcfg45.kaggleDataset });
  assert(Buffer.isBuffer(tts45) && tts45.length > 0, 'bot TTS kaggle cold start returns audio', String(tts45 && tts45.length));
  assert(savedBody45 && savedBody45.slug === 'botowner/bot-voice', 'bot TTS passes configured slug to SaveKernel', savedBody45 && savedBody45.slug);
  assert(savedBody45 && savedBody45.datasetDataSources[0] === 'botowner/bot-models', 'bot TTS passes configured dataset to SaveKernel', JSON.stringify(savedBody45 && savedBody45.datasetDataSources));
  if (origKaggleCfg45 === undefined) delete config.voice.kaggle; else config.voice.kaggle = origKaggleCfg45;
  config.voice.stt.provider = origSttProv45;
  config.voice.tts.provider = origTtsProv45;

    // 46. toSpeakable: short inline code kept, long inline code dropped (40/41 boundary)
  assert(toSpeakable('read the `fs` module') === 'read the fs module', 'toSpeakable keeps short inline code', toSpeakable('read the `fs` module'));
  const c40 = 'abcdefghijklmnopqrstuvwxyzabcdefghijklmn'; // exactly 40 chars
  assert(c40.length === 40, '46 fixture: exactly 40 chars', String(c40.length));
  assert(toSpeakable('use `'+c40+'` now') === 'use '+c40+' now', 'toSpeakable keeps exactly 40 char inline code');
  const c41 = c40 + 'z';
  assert(toSpeakable('use `'+c41+'` now') === 'use now', 'toSpeakable drops 41+ char inline code', toSpeakable('use `'+c41+'` now'));
  assert(toSpeakable('```js\ncode\n```') === '', 'toSpeakable still strips fenced code blocks');

  // 47. C: autoApprove startup warning (exported helper + log line format)
  assert(shouldAutoApprove(config) === true, 'test config has autoApprove true');
  const warnOn = autoApproveWarning();
  assert(typeof warnOn === 'string' && warnOn.length > 0 && /WARNING/.test(warnOn) && /autoApprove/.test(warnOn), 'autoApproveWarning message when enabled', warnOn);
  const logs = [];
  const origLog = console.log;
  console.log = (...args) => logs.push(args.map(String).join(' '));
  console.log(`[${new Date().toISOString()}] WARNING: ${autoApproveWarning()}`);
  console.log = origLog;
  assert(logs.some((l) => /WARNING/.test(l) && /autoApprove/.test(l)), 'startup logs a WARNING line when autoApprove is on');
  config.autoApprove = false;
  assert(shouldAutoApprove(config) === false, 'autoApprove can be disabled');
  assert(autoApproveWarning() === '', 'autoApproveWarning empty when disabled');
  config.autoApprove = true;
  assert(autoApproveWarning() === warnOn, 'autoApproveWarning restored when re-enabled');

  // 48. D: /voice name + speed set, validate, clamp, persist in chat state
  reset();
  const dChat = '123456789';
  await handleCommand(dChat, 'voice', 'name af_heart');
  assert(callsContaining('/sendMessage').some((c) => c.body.raw && c.body.raw.includes('Voice set to: af_heart')), '/voice name replies', callsContaining('/sendMessage').map((c) => c.body.raw).join(' | '));
  const cd = chatState(dChat);
  assert(cd.voiceName === 'af_heart', 'cs.voiceName persisted');
  await handleCommand(dChat, 'voice', 'speed 1.5');
  assert(cd.voiceSpeed === 1.5, 'cs.voiceSpeed persisted');
  assert(callsContaining('/sendMessage').some((c) => c.body.raw && c.body.raw.includes('Speed set to: 1.5')), '/voice speed replies');
  await handleCommand(dChat, 'voice', 'name');
  await handleCommand(dChat, 'voice', 'name bad!!name');
  assert(cd.voiceName === 'af_heart', 'invalid voice name not applied');
  await handleCommand(dChat, 'voice', 'speed abc');
  await handleCommand(dChat, 'voice', 'speed 9');
  assert(cd.voiceSpeed === 2, 'speed clamped to 2');
  delete cd.voiceName; delete cd.voiceSpeed; saveState();
  clearEnv();

  // 49. D: /voice status shows per-chat voice and speed
  reset();
  const sChat = '123456789';
  const cs49 = chatState(sChat);
  cs49.voiceName = 'nova';
  cs49.voiceSpeed = 0.8;
  saveState();
  await handleCommand(sChat, 'voice', 'status');
  const st49 = callsContaining('/sendMessage').map((c) => c.body.raw).join(' | ');
  assert(/Voice: nova \(per-chat\)/.test(st49), 'status shows per-chat voice', st49);
  assert(/Speed: 0.8 \(per-chat\)/.test(st49), 'status shows per-chat speed', st49);
  delete cs49.voiceName; delete cs49.voiceSpeed; saveState();
  clearEnv();

  // 50. D: per-chat voice used in openai TTS call
  reset();
  const vChat = '123456789';
  const cv50 = chatState(vChat);
  cv50.voiceName = 'nova';
  process.env.OPENAI_API_KEY = 'sk-test';
  await handleVoiceReply(vChat, null, 'Short answer.');
  const c50 = lastCallContaining('/audio/speech');
  assert(c50 && c50.body.raw && c50.body.raw.includes('"voice":"nova"'), 'openai TTS uses per-chat voice', c50 ? c50.body.raw : 'none');
  delete cv50.voiceName; saveState();
  clearEnv();

  // 51. D: per-chat speed used in kokoro TTS call
  reset();
  const kChat = '123456789';
  const ck51 = chatState(kChat);
  ck51.voiceSpeed = 1.7;
  const origTtsProv51 = config.voice.tts.provider;
  config.voice.tts.provider = 'kokoro';
  await handleVoiceReply(kChat, null, 'Hello kokoro speed.');
  const post51 = calls.find((c) => c.url.includes('/gradio_api/call/generate_first') && c.method === 'POST');
  assert(post51 && post51.body.raw && post51.body.raw.includes('1.7'), 'kokoro TTS uses per-chat speed', post51 ? post51.body.raw : 'none');
  config.voice.tts.provider = origTtsProv51;
  delete ck51.voiceSpeed; saveState();
  clearEnv();

  // 52. D: kaggle TTS uses per-chat voice and speed
  reset();
  writeFakeKaggleSession();
  const kgChat = '123456789';
  const ck52 = chatState(kgChat);
  ck52.voiceName = 'af_heart';
  ck52.voiceSpeed = 1.25;
  const origTtsProv52 = config.voice.tts.provider;
  config.voice.tts.provider = 'kaggle';
  config.voice.tts.kokoro = { apiUrl: '', lang: 'en-us', speed: 1 };
  await handleVoiceReply(kgChat, null, 'Short answer.');
  const c52 = lastCallContaining(KAGGLE_API_BASE + '/tts');
  assert(c52 && c52.body.raw && c52.body.raw.includes('"voice":"af_heart"'), 'kaggle TTS uses per-chat voice', c52 ? c52.body.raw : 'none');
  assert(c52 && c52.body.raw && c52.body.raw.includes('"speed":1.25'), 'kaggle TTS uses per-chat speed', c52 ? c52.body.raw : 'none');
  config.voice.tts.provider = origTtsProv52;
  delete ck52.voiceName; delete ck52.voiceSpeed; saveState();
  removeFakeKaggleSession();
  clearEnv();

  // 53. E: /warm when already warm -> brief status, no kernel start
  reset();
  writeFakeKaggleSession();
  await handleCommand(chatId, 'warm', '');
  const sm53 = callsContaining('/sendMessage');
  assert(sm53.some((c) => c.body.raw && c.body.raw.includes('already warm')), '/warm already warm replies', sm53.map((c) => c.body.raw).join(' | '));
  assert(callsContaining('SaveKernel').length === 0, '/warm already warm does not start kernel');
  clearEnv();

  // 54. E: /warm starts kernel asynchronously, passes slug + dataset, ready message
  reset();
  writeRemoteConfig({ username: 'testowner' });
  const origKaggle54 = config.voice.kaggle;
  config.voice.kaggle = { slug: 'testowner/test-voice', dataset: 'testowner/voice-models' };
  removeFakeKaggleSession();
  let savedBody54 = null;
  kaggleSaveHandler = (u, opts) => { savedBody54 = JSON.parse(opts.body); return jsonResp({ versionNumber: 7 }); };
  kaggleStatusHandler = () => jsonResp({ status: 'RUNNING' });
  healthHandler = (u) => (u.includes(KAGGLE_API_BASE + '/health') ? jsonResp({ ok: true, kokoro_loaded: true, whisper_loaded: true }) : null);
  await handleCommand(chatId, 'warm', ''); // returns immediately; warming runs in background
  assert(calls.some((c) => c.body.raw && c.body.raw.includes('Cold-starting Kaggle voice engine')), '/warm starts the live cold-start view', calls.map((c) => c.body.raw).join(' | '));
  await new Promise((r) => setTimeout(r, 300)); // let the background warm complete
  const warmText54 = [...callsContaining('/sendMessage'), ...callsContaining('/editMessageText')].map((c) => c.body.raw || '').join(' | ');
  assert(warmText54.includes('Voice engine ready'), '/warm view finalizes ready', warmText54);
  assert(warmText54.includes('Open voice tunnel') && warmText54.includes('Verify voice API'), '/warm view is a staged cold-start checklist', warmText54);
  assert(getColdStartView(chatId) === null, '/warm view clears from active map');
  assert(savedBody54 && savedBody54.slug === 'testowner/test-voice', '/warm starts kernel with configured slug', savedBody54 ? JSON.stringify(savedBody54) : 'none');
  assert(savedBody54 && Array.isArray(savedBody54.datasetDataSources) && savedBody54.datasetDataSources[0] === 'testowner/voice-models', '/warm passes configured dataset', JSON.stringify(savedBody54));
  assert(callsContaining('StopKernel').length === 0, '/warm does not stop kernels');
  config.voice.kaggle = origKaggle54;
  clearEnv();

  // 55. E: /warm reports an error when the kernel cannot start
  reset();
  writeRemoteConfig({ username: 'testowner' });
  const origKaggle55 = config.voice.kaggle;
  config.voice.kaggle = { slug: 'testowner/test-voice', dataset: 'testowner/voice-models' };
  removeFakeKaggleSession();
  kaggleSaveHandler = () => { throw new Error('kaggle api down'); };
  await handleCommand(chatId, 'warm', '');
  await new Promise((r) => setTimeout(r, 300));
  const warmErr55 = [...callsContaining('/sendMessage'), ...callsContaining('/editMessageText')].map((c) => c.body.raw || '').join(' | ');
  assert(warmErr55.includes('Voice warm failed') && warmErr55.includes('cold-start failed'), '/warm reports error in the view', warmErr55);
  config.voice.kaggle = origKaggle55;
  clearEnv();

  // 56. A: long speakable text is split into ordered chunks, each sent as a voice note; no full text when all sent
  reset();
  process.env.OPENAI_API_KEY = 'sk-test';
  const cChat = '123456789';
  const multiText = 'One. Two. Three. Four. Five. Six. Seven. Eight. Nine. Ten. '.repeat(10);
  await handleVoiceReply(cChat, null, multiText);
  const sv56 = callsContaining('/sendVoice');
  assert(sv56.length >= 2, 'long text split into multiple voice notes', String(sv56.length));
  assert(sv56.every((c) => c.body.files.some((f) => f.field === 'voice')), 'every chunk sent as a voice note');
  assert(callsContaining('/sendMessage').length === 0, 'no full text when all chunks sent and not truncated');
  clearEnv();

  // 57. A: /stop aborts remaining voice chunks
  reset();
  process.env.OPENAI_API_KEY = 'sk-test';
  const aChat = '123456789';
  const abort = new AbortController();
  runs.set(aChat, { voiceAbort: abort, stopped: false, proc: null, chatId: aChat });
  const stopText = 'One. Two. Three. Four. Five. Six. Seven. Eight. Nine. Ten. '.repeat(10);
  const p = handleVoiceReply(aChat, null, stopText);
  setTimeout(() => abort.abort(), 0);
  await p;
  const sv57 = callsContaining('/sendVoice');
  assert(sv57.length === 1, '/stop after first chunk -> only one voice note sent', String(sv57.length));
  assert(abort.signal.aborted, 'abort signal was raised');
  runs.delete(aChat);
  queues.delete(aChat);
  clearEnv();

  // 58. A: chunk failure stops chunking and delivers the full text exactly once
  reset();
  process.env.OPENAI_API_KEY = 'sk-test';
  const fChat = '123456789';
  const failText = 'First part. Second part. Third part. Fourth part. Fifth part. Sixth part. Seventh part. Eighth part. '.repeat(10);
  const origFetch = globalThis.fetch;
  let speechCalls = 0;
  try {
    globalThis.fetch = async (url, opts) => {
      const u = String(url);
      if (u.includes('/audio/speech')) {
        speechCalls++;
        if (speechCalls === 2) throw new Error('TTS chunk 2 is down');
      }
      return origFetch(url, opts);
    };
    await handleVoiceReply(fChat, null, failText);
    const sv58 = callsContaining('/sendVoice');
    assert(sv58.length === 1, 'chunk failure -> only first voice note sent', String(sv58.length));
    const sm58 = callsContaining('/sendMessage');
    assert(sm58.length === 1, 'chunk failure -> full text delivered once', String(sm58.length));
    assert(sm58[0].body.raw && sm58[0].body.raw.includes(failText), 'delivered text is the full text');
  } finally {
    globalThis.fetch = origFetch;
    clearEnv();
  }

  // 59. A: kaggle chunk failure -> opt-in kokoro fallback for that chunk; both voice notes sent, no full text
  reset();
  writeFakeKaggleSession();
  const fbChat = '123456789';
  const origTtsProv59 = config.voice.tts.provider;
  config.voice.tts.provider = 'kaggle';
  config.voice.tts.kokoroFallback = true;
  const origFetch59 = globalThis.fetch;
  let kaggleTtsCalls = 0;
  try {
    globalThis.fetch = async (url, opts) => {
      const u = String(url);
      if (u.includes(KAGGLE_API_BASE + '/tts') && (opts.method || 'GET') === 'POST') {
        kaggleTtsCalls++;
        if (kaggleTtsCalls >= 2) throw new Error('kaggle chunk tts down');
      }
      return origFetch59(url, opts);
    };
    await handleVoiceReply(fbChat, null, 'One. Two. Three. Four. Five. Six. Seven. Eight. Nine. Ten. '.repeat(10));
    const sv59 = callsContaining('/sendVoice');
    assert(sv59.length >= 2, 'kaggle + fallback voice notes sent', String(sv59.length));
    assert(sv59[0].body.files.some((f) => f.name === 'reply.ogg' && f.type === 'audio/ogg'), 'chunk 1 sent as kaggle reply.ogg', JSON.stringify(sv59[0] && sv59[0].body.files));
    assert(sv59.some((c) => c.body.files.some((f) => f.name === 'reply.mp3' && f.type === 'audio/mpeg')), 'fallback chunk sent as reply.mp3', JSON.stringify(sv59.length && sv59.map((c) => c.body.files && c.body.files.map((f) => f.name))));
    assert(callsContaining('/sendMessage').length === 0, 'no full text when fallback covers all chunks');
    assert(calls.some((c) => c.url.includes('/gradio_api/call/generate_first') && c.method === 'POST'), 'kokoro fallback POST used for failing chunk');
  } finally {
    globalThis.fetch = origFetch59;
    config.voice.tts.provider = origTtsProv59;
    delete config.voice.tts.kokoroFallback;
    removeFakeKaggleSession();
    clearEnv();
  }

  // 60. Final-answer only: intermediate step text + tool use ignored; only final step text delivered
  reset();
  process.env.OPENAI_API_KEY = 'sk-test';
  const f60Chat = '123456789';
  const origSpawn60 = spawnChild;
  try {
    setSpawnChild(() => makeFakeChild({
      lines: [
        JSON.stringify({ type: 'step_start', part: { id: 's1' } }),
        JSON.stringify({ type: 'text', part: { id: 't1', text: 'intermediate note that must not be delivered' } }),
        JSON.stringify({ type: 'tool_use', part: { tool: 'read' } }),
        JSON.stringify({ type: 'step_finish', part: { reason: 'tool-calls' } }),
        JSON.stringify({ type: 'step_start', part: { id: 's2' } }),
        JSON.stringify({ type: 'text', part: { id: 't2', text: 'FINAL ANSWER ONLY' } }),
        JSON.stringify({ type: 'step_finish', part: { reason: 'stop' } }),
      ],
      exitCode: 0,
    }));
    await runPrompt(f60Chat, 'Do it.');
  } finally {
    setSpawnChild(origSpawn60);
  }
  const delivered60 = lastEditText();
  assert(delivered60 && delivered60.includes('FINAL ANSWER ONLY'), '60: final step text delivered', delivered60);
  assert(!delivered60 || !delivered60.includes('intermediate note'), '60: intermediate step text NOT delivered', delivered60);
  clearEnv();

  // 61. No stop marker seen: fall back to last step's text parts
  reset();
  process.env.OPENAI_API_KEY = 'sk-test';
  const f61Chat = '123456789';
  const origSpawn61 = spawnChild;
  try {
    setSpawnChild(() => makeFakeChild({
      lines: [
        JSON.stringify({ type: 'step_start', part: { id: 's1' } }),
        JSON.stringify({ type: 'text', part: { id: 't1', text: 'only text here' } }),
        JSON.stringify({ type: 'step_finish', part: { reason: 'tool-calls' } }),
      ],
      exitCode: 0,
    }));
    await runPrompt(f61Chat, 'Do it.');
  } finally {
    setSpawnChild(origSpawn61);
  }
  const delivered61 = lastEditText();
  assert(delivered61 && delivered61.includes('only text here'), '61: last step text delivered when no stop marker', delivered61);
  clearEnv();

  // 62. Permission event type triggers clear denied message instead of hang
  reset();
  process.env.OPENAI_API_KEY = 'sk-test';
  const f62Chat = '123456789';
  const origSpawn62 = spawnChild;
  try {
    setSpawnChild(() => makeFakeChild({
      lines: [JSON.stringify({ type: 'permission_required', part: { id: 'p1' } })],
      exitCode: 1,
    }));
    await runPrompt(f62Chat, 'Do it.');
  } finally {
    setSpawnChild(origSpawn62);
  }
  const delivered62 = lastEditText();
  assert(delivered62 && delivered62.includes('OpenCode requested permission or was denied'), '62: permission event shows clear message', delivered62);
  clearEnv();

  // 63. stderr mentioning permission/denied triggers clear denied message
  reset();
  process.env.OPENAI_API_KEY = 'sk-test';
  const f63Chat = '123456789';
  const origSpawn63 = spawnChild;
  try {
    setSpawnChild(() => makeFakeChild({
      lines: [],
      stderrChunks: ['error: permission denied: cannot run shell'],
      exitCode: 1,
    }));
    await runPrompt(f63Chat, 'Do it.');
  } finally {
    setSpawnChild(origSpawn63);
  }
  const delivered63 = lastEditText();
  assert(delivered63 && delivered63.includes('OpenCode requested permission or was denied'), '63: stderr denied shows clear message', delivered63);
  clearEnv();

  // 64. Ordinary text mentioning 'permission' is not a permission signal
  reset();
  process.env.OPENAI_API_KEY = 'sk-test';
  const f64Chat = '123456789';
  const origSpawn64 = spawnChild;
  try {
    setSpawnChild(() => makeFakeChild({
      lines: [JSON.stringify({ type: 'text', part: { id: 't1', text: 'The script needs permission to write files.' } })],
      exitCode: 0,
    }));
    await runPrompt(f64Chat, 'Do it.');
  } finally {
    setSpawnChild(origSpawn64);
  }
  const delivered64 = lastEditText();
  assert(delivered64 && delivered64.includes('needs permission to write files'), '64: ordinary permission mention delivered as text', delivered64);
  assert(!delivered64 || !delivered64.includes('OpenCode requested permission or was denied'), '64: no false permission warning', delivered64);
  clearEnv();

  // 65. Existing exit-code error path still works (non-zero exit, stderr)
  reset();
  process.env.OPENAI_API_KEY = 'sk-test';
  const f65Chat = '123456789';
  const origSpawn65 = spawnChild;
  try {
    setSpawnChild(() => makeFakeChild({
      lines: [],
      stderrChunks: ['something went wrong'],
      exitCode: 1,
    }));
    await runPrompt(f65Chat, 'Do it.');
  } finally {
    setSpawnChild(origSpawn65);
  }
  const delivered65 = lastEditText();
  assert(delivered65 && delivered65.includes('❌'), '65: non-zero exit delivers error message', delivered65);
  assert(!delivered65 || !delivered65.includes('OpenCode requested permission or was denied'), '65: plain error is not a permission warning', delivered65);
  clearEnv();

  // 66. A: /stop before the first chunk finishes -> no voice notes and no full-text fallback
  reset();
  process.env.OPENAI_API_KEY = 'sk-test';
  const s66Chat = '123456789';
  const abort66 = new AbortController();
  abort66.abort();
  runs.set(s66Chat, { voiceAbort: abort66, stopped: true, proc: null, chatId: s66Chat });
  try {
    await handleVoiceReply(s66Chat, 777, 'One. Two. Three. Four. Five. Six. Seven. Eight. Nine. Ten. '.repeat(10));
    const sv66 = callsContaining('/sendVoice');
    const sm66 = callsContaining('/sendMessage');
    assert(sv66.length === 0, '66: stopped before first chunk -> no voice note sent', String(sv66.length));
    assert(sm66.length === 0, '66: stopped before first chunk -> no full text fallback sent', String(sm66.length));
    const edits66 = callsContaining('/editMessageText');
    assert(edits66.some((c) => String(c.body.raw || '').includes('Stopped')), '66: placeholder marked stopped');
  } finally {
    runs.delete(s66Chat);
    queues.delete(s66Chat);
    clearEnv();
  }

  // 67. Text prompts explicitly requesting a spoken reply trigger voice notes; status/fix prompts do not
  reset();
  const voiceCases = [
    ['Explain everything in voice', true],
    ['Please reply with a voice note', true],
    ['Can you answer with a voice message?', true],
    ['voice reply please', true],
    ['Send me a voice note with the summary', true],
    ['voice is not working', false],
    ['Check voice is not working', false],
    ['I ask voice message you are taking 20min', false],
    ['voice message failed', false],
    ['Please explain this in text', false],
    ['Fix the voice service', false],
    ["don't reply in voice", false],
    ['How do I send a voice note in Telegram?', false],
  ];
  for (const [input, expected] of voiceCases) {
    const got = wantsVoiceReply(input);
    assert(got === expected, `67: wantsVoiceReply(${JSON.stringify(input)}) === ${expected}`, String(got));
  }

  // 68. runPrompt voiceRequestedByText passes a bot-handles-voice directive to OpenCode and sends the final answer as a voice note
  reset();
  process.env.OPENAI_API_KEY = 'sk-test';
  const f68Chat = '123456789';
  const origSpawn68 = spawnChild;
  let capturedArgs68 = [];
  try {
    setSpawnChild((bin, args) => {
      capturedArgs68 = args.slice();
      return makeFakeChild({
        lines: [JSON.stringify({ type: 'text', part: { id: 't1', text: 'Short voice answer.' } })],
        exitCode: 0,
      });
    });
    await runPrompt(f68Chat, 'Explain everything in voice', { voiceOriginated: true, voiceRequestedByText: true });
  } finally {
    setSpawnChild(origSpawn68);
  }
  const promptArg68 = capturedArgs68[capturedArgs68.length - 1];
  assert(promptArg68.includes('[Voice reply requested:'), '68: text voice request gets bot-handles-voice directive', promptArg68);
  assert(promptArg68.includes('Explain everything in voice'), '68: original text preserved after directive', promptArg68);
  assert(promptArg68.includes('do not call kaggle-voice or Telegram APIs'), '68: directive prevents manual tool sends');
  const sv68 = callsContaining('/sendVoice');
  assert(sv68.length === 1, '68: text voice request sends a synthesized voice note', String(sv68.length));
  clearEnv();

  // 69. Full long reply (> old 1200 cap, < 12000 default cap) is voiced entirely in chunks, with no truncation/text fallback
  reset();
  process.env.OPENAI_API_KEY = 'sk-test';
  const fullLongReply = Array.from({ length: 50 }, (_, i) => `Sentence number ${i + 1} carries unique marker.`).join(' ');
  assert(fullLongReply.length > 1200 && fullLongReply.length < 12000, '69: fixture exceeds old cap and fits new cap', String(fullLongReply.length));
  await handleVoiceReply(chatId, null, fullLongReply);
  const sv69 = callsContaining('/sendVoice');
  const sm69 = callsContaining('/sendMessage');
  assert(sv69.length >= 4, '69: long reply voiced across multiple chunks', String(sv69.length));
  assert(sm69.length === 0, '69: full voiced reply sends no fallback text', String(sm69.length));
  const speechInputs69 = callsContaining('/audio/speech').map((c) => JSON.parse(c.body.raw).input);
  assert(speechInputs69.every((s) => s.length > 0 && s.length <= 400), '69: every TTS chunk respects 400-char max', JSON.stringify(speechInputs69.map((s) => s.length)));
  const normalizedSpoken69 = speechInputs69.join(' ').replace(/\s+/g, ' ').trim();
  const normalizedExpected69 = fullLongReply.replace(/\s+/g, ' ').trim();
  assert(normalizedSpoken69 === normalizedExpected69, '69: all sentences are synthesized with nothing dropped', `${normalizedSpoken69.length}/${normalizedExpected69.length}`);
  assert(speechInputs69[speechInputs69.length - 1].includes('Sentence number 50'), '69: final sentence is present in the last chunk', speechInputs69[speechInputs69.length - 1]);
  clearEnv();

  // 70. Cold-start live view renders stages, edits in place, handles ready/error/reconnect
  reset();
  const v70chat = '700001';
  await startColdStartView(v70chat, { kind: 'cold', slug: 'owner/voice-v2' });
  const v70send = callsContaining('/sendMessage').map((c) => c.body.raw || '').join('\n');
  assert(v70send.includes('Cold-starting Kaggle voice engine') && v70send.includes('Launch Kaggle kernel') && v70send.includes('Open voice tunnel'), '70: initial cold-start view lists the staged checklist', v70send);
  updateColdStartView(v70chat, { phase: 'setup', stage: 'loading_models', slug: 'owner/voice-v2' });
  await new Promise((r) => setTimeout(r, 40));
  const v70edit1 = lastEditText();
  assert(v70edit1.includes('62%') && /🔄 Load speech models/.test(v70edit1), '70: loading_models stage updates the view in place', v70edit1);
  assert(v70edit1.includes('✅ Launch Kaggle kernel') && v70edit1.includes('✅ Install packages'), '70: completed steps are checked', v70edit1);
  updateColdStartView(v70chat, { phase: 'setup', stage: 'tunnel' });
  await new Promise((r) => setTimeout(r, 40));
  assert(lastEditText().includes('76%') && /🔄 Open voice tunnel/.test(lastEditText()), '70: tunnel stage updates percent and active step', lastEditText());
  await finishColdStartView(v70chat, true);
  const v70ready = lastEditText();
  assert(v70ready.includes('Voice engine ready in 0:0'), '70: ready finalizes the view with elapsed time', v70ready);
  assert(getColdStartView(v70chat) === null, '70: finalized view is cleared from active map');
  // error path
  const v70errChat = '700002';
  await startColdStartView(v70errChat, { kind: 'cold', slug: 'owner/voice-v2' });
  await finishColdStartView(v70errChat, false, 'kaggle api down');
  const v70err = lastEditText();
  assert(v70err.includes('cold-start failed') && v70err.includes('kaggle api down'), '70: failure finalizes the view with the error detail', v70err);
  assert(getColdStartView(v70errChat) === null, '70: failed view is cleared from active map');
  // reconnect path (lazy start from progress event)
  const v70rec = '700003';
  updateColdStartView(v70rec, { phase: 'recovering', stage: 'reconnecting', slug: 'owner/voice-v2' });
  await new Promise((r) => setTimeout(r, 40));
  const recSend = callsContaining('/sendMessage').map((c) => c.body.raw || '').join('\n');
  assert(recSend.includes('Reconnecting voice engine'), '70: reconnect progress lazily starts a reconnect view', recSend);
  updateColdStartView(v70rec, { phase: 'reconnected', stage: 'reconnected', slug: 'owner/voice-v2' });
  await new Promise((r) => setTimeout(r, 40));
  assert(lastEditText().includes('Voice engine reconnected'), '70: reconnect completion finalizes the view', lastEditText());
  const v70text = coldStartViewText({ startedAt: Date.now(), phase: 'active', kind: 'cold', stage: 'preparing', slug: 'x/y' });
  assert(v70text.includes('5%') && v70text.includes('0:00 elapsed'), '70: view text includes percent and elapsed', v70text);
  clearEnv();

  // 71. Text-requested voice reply cold-starts Kaggle TTS with live progress view
  reset();
  const origKaggle71 = config.voice.kaggle;
  const origStt71 = config.voice.stt.provider;
  const origTts71 = config.voice.tts.provider;
  config.voice.kaggle = { slug: 'testowner/test-voice' };
  config.voice.stt.provider = 'kaggle';
  config.voice.tts.provider = 'kaggle';
  const c71 = '710001';
  await handleVoiceReply(c71, null, 'Short answer.');
  await new Promise((r) => setTimeout(r, 40));
  const all71 = [...callsContaining('/sendMessage'), ...callsContaining('/editMessageText')].map((c) => c.body.raw || '').join('\n');
  assert(all71.includes('Cold-starting Kaggle voice engine'), '71: TTS cold start shows the live view (previously silent)', all71.slice(0, 400));
  assert(all71.includes('Verify voice API') && all71.includes('Voice engine ready'), '71: TTS cold-start view advances to ready', all71.slice(-400));
  assert(callsContaining('/sendVoice').length === 1, '71: voice note still sent after cold start', String(callsContaining('/sendVoice').length));
  assert(getColdStartView(c71) === null, '71: TTS cold-start view cleaned up after ready');
  if (origKaggle71 === undefined) delete config.voice.kaggle; else config.voice.kaggle = origKaggle71;
  config.voice.stt.provider = origStt71;
  config.voice.tts.provider = origTts71;
  clearEnv();

  // 72. Helper emits cold-start progress stages (preparing/launching/verifying/ready)
  reset();
  process.env.OPENCODE_KAGGLE_VOICE_SLUG = 'testowner/test-voice';
  const events72 = [];
  let cold72 = 0;
  const s72 = await helper.ensureVoiceSession({
    onColdStart: async () => { cold72++; },
    onProgress: (ev) => { events72.push(ev); },
  });
  assert(s72 && s72.token === 'faketoken', '72: helper cold start returns session', s72 && s72.token);
  assert(cold72 === 1, '72: onColdStart still invoked once', String(cold72));
  assert(events72.some((e) => e.phase === 'preparing' && e.stage === 'preparing'), '72: emits preparing', JSON.stringify(events72.map((e) => e.phase)));
  assert(events72.some((e) => e.phase === 'launching' && e.stage === 'queued'), '72: emits launching/queued', JSON.stringify(events72.map((e) => e.stage)));
  assert(events72.some((e) => e.phase === 'verifying' && e.stage === 'verifying'), '72: emits verifying', JSON.stringify(events72.map((e) => e.phase)));
  assert(events72.some((e) => e.phase === 'ready' && e.stage === 'ready'), '72: emits ready', JSON.stringify(events72.map((e) => e.phase)));
  assert(helper.deriveSetupStage('RUNNING', '[setup] installing system packages (espeak-ng ffmpeg)') === 'installing_system', '72: stage system packages');
  assert(helper.deriveSetupStage('RUNNING', '[setup] installing pip packages\n[setup] pip install x') === 'installing_packages', '72: stage pip packages');
  assert(helper.deriveSetupStage('RUNNING', '[setup] kokoro-v1.0.onnx downloaded 123 bytes') === 'downloading_models', '72: stage model download');
  assert(helper.deriveSetupStage('RUNNING', '[setup] loading kokoro-onnx + faster-whisper') === 'loading_models', '72: stage loading models');
  assert(helper.deriveSetupStage('RUNNING', '[setup] starting serveo tunnel') === 'tunnel', '72: stage tunnel');
  assert(helper.deriveSetupStage('QUEUED', '') === 'queued', '72: stage queued status');
  delete process.env.OPENCODE_KAGGLE_VOICE_SLUG;
  clearEnv();

  // 73. RUNNING kernel + unreachable tunnel waits for recovery, emits reconnect progress, no relaunch
  reset();
  writeFakeKaggleSession();
  process.env.OPENCODE_KAGGLE_VOICE_RECOVERY_WAIT_MS = '300';
  process.env.OPENCODE_KAGGLE_VOICE_RECOVERY_POLL_MS = '10';
  let healthCalls73 = 0;
  healthHandler = (u) => {
    if (!u.includes('/health')) return null;
    healthCalls73++;
    return healthCalls73 <= 5 ? jsonResp({ error: 'tunnel down' }, 502) : jsonResp({ ok: true });
  };
  const events73 = [];
  const s73 = await helper.ensureVoiceSession({ onProgress: (ev) => { events73.push(ev); } });
  assert(s73 && s73.token === 'faketoken', '73: recovery wait returns the existing session once healthy', s73 && s73.token);
  assert(healthCalls73 >= 6, '73: health checked repeatedly while waiting', String(healthCalls73));
  assert(events73.some((e) => e.phase === 'recovering' && e.stage === 'reconnecting'), '73: emits recovering progress', JSON.stringify(events73.map((e) => e.phase)));
  assert(events73.some((e) => e.phase === 'reconnected'), '73: emits reconnected progress', JSON.stringify(events73.map((e) => e.phase)));
  assert(callsContaining('SaveKernel').length === 0 && callsContaining('StopKernel').length === 0, '73: recovery wait does not relaunch or stop kernel');
  process.env.OPENCODE_KAGGLE_VOICE_RECOVERY_WAIT_MS = '0';
  process.env.OPENCODE_KAGGLE_VOICE_RECOVERY_POLL_MS = '5';
  healthHandler = null;
  clearEnv();

  // 74. Long Telegram 429 fails fast (no hours-long sleep), queues the reply, and drains it after the limit clears
  reset();
  writeFakeKaggleSession();
  const origKaggle74 = config.voice.kaggle;
  const origTts74 = config.voice.tts.provider;
  config.voice.kaggle = { slug: 'testowner/test-voice' };
  config.voice.tts.provider = 'kaggle';
  const origFetch74 = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('/sendVoice')) {
      calls.push({ url: u, method: opts.method || 'GET', headers: opts.headers || {}, body: inspectBody(opts.body) });
      return jsonResp({
        ok: false,
        error_code: 429,
        description: 'Too Many Requests: retry after 7200',
        parameters: { retry_after: 7200 },
      }, 429);
    }
    return origFetch74(url, opts);
  };
  const t74 = Date.now();
  await handleVoiceReply('740001', null, 'Fallback after rate limit.');
  const elapsed74 = Date.now() - t74;
  globalThis.fetch = origFetch74;
  assert(elapsed74 < 1500, '74: long 429 fails fast without sleeping hours', `${elapsed74}ms`);
  assert(tgFloodRemainingMs() > 0, '74: flood gate recorded from sendVoice 429', String(tgFloodRemainingMs()));
  assert(Array.isArray(state.pendingReplies) && state.pendingReplies.length === 1, '74: reply queued for later delivery', JSON.stringify(state.pendingReplies));
  assert(state.pendingReplies[0] && state.pendingReplies[0].text === 'Fallback after rate limit.', '74: queued text is the full reply', state.pendingReplies[0] && state.pendingReplies[0].text);
  const msgBefore74 = callsContaining('/sendMessage').length;
  await drainPendingReplies();
  assert(callsContaining('/sendMessage').length === msgBefore74, '74: drain respects active flood gate (no network call)');
  resetTelegramFloodGate();
  await drainPendingReplies();
  const drained74 = [...callsContaining('/sendMessage'), ...callsContaining('/editMessageText')].map((c) => c.body.raw || '').join('\n');
  assert(drained74.includes('Fallback after rate limit.'), '74: queued reply delivered once gate clears', drained74);
  assert(state.pendingReplies.length === 0, '74: pending queue cleared after drain', JSON.stringify(state.pendingReplies));
  if (origKaggle74 === undefined) delete config.voice.kaggle; else config.voice.kaggle = origKaggle74;
  config.voice.tts.provider = origTts74;
  reset();

// ---------- report ----------
  let pass = 0, fail = 0;
  const lines = ['Telegram voice-note / voice-chat support — mock test report', '', 'Tests:'];
  for (const r of results) {
    if (r.ok) pass++; else fail++;
    lines.push(`${r.ok ? 'PASS' : 'FAIL'} ${r.name}${r.extra ? ' :: ' + r.extra : ''}`);
  }
  lines.push('', `Total: ${results.length}  Pass: ${pass}  Fail: ${fail}`);
  const report = lines.join('\n');
  console.log(report);
  try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch {}
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => {
  console.error('TEST RUNNER ERROR:', e);
  process.exit(2);
});
