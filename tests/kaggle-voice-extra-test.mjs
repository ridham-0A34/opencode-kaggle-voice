#!/usr/bin/env node
// Extra mock tests for bin/kaggle-voice.mjs:
//   - slug auto-detection fallback chain (saved session / env / config / ListKernels / zero-kernels error)
//   - idle timeout wiring (--idle-timeout, OPENCODE/KAGGLE_VOICE_IDLE_TIMEOUT_SECONDS env, voice.kaggle.idleTimeoutSeconds config)
// Mocks globalThis.fetch; no real Kaggle/Telegram calls, no real tokens.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(TEST_DIR, '..');
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-kaggle-voice-extra-test-'));

const TEST_CONFIG_PATH = path.join(TMP_ROOT, 'telegram-bot.json');
const TEST_SESSION_PATH = path.join(TMP_ROOT, 'session.json');
const TEST_REMOTE_CONFIG_PATH = path.join(TMP_ROOT, 'remote.json');
const TEST_TOKEN_PATH = path.join(TMP_ROOT, 'kaggle_token');

fs.writeFileSync(TEST_TOKEN_PATH, 'fake-kaggle-token\n', { mode: 0o600 });

// Fully isolate from live config/state/credentials.
process.env.OPENCODE_TELEGRAM_CONFIG = TEST_CONFIG_PATH;
process.env.OPENCODE_KAGGLE_VOICE_SESSION = TEST_SESSION_PATH;
process.env.KAGGLE_ACCESS_TOKEN_FILE = TEST_TOKEN_PATH;
process.env.OPENCODE_KAGGLE_REMOTE_CONFIG = TEST_REMOTE_CONFIG_PATH;
process.env.OPENCODE_KAGGLE_VOICE_KERNEL = path.join(ROOT_DIR, 'kernel_service.py');
delete process.env.OPENCODE_KAGGLE_VOICE_SLUG;
delete process.env.KAGGLE_VOICE_SLUG;
delete process.env.OPENCODE_KAGGLE_VOICE_DATASET;
delete process.env.KAGGLE_VOICE_DATASET;
delete process.env.OPENCODE_KAGGLE_VOICE_IDLE_TIMEOUT_SECONDS;
delete process.env.KAGGLE_VOICE_IDLE_TIMEOUT_SECONDS;
process.env.OPENCODE_KAGGLE_VOICE_RECOVERY_WAIT_MS = '0';

const helper = await import(pathToFileURL(path.join(ROOT_DIR, 'bin/kaggle-voice.mjs')).href);

const KAGGLE_API = 'https://api.kaggle.com/v1/kernels.KernelsApiService';

const results = [];
function assert(cond, name, extra = '') { results.push({ name, ok: !!cond, extra: extra || '' }); }
function hdr(headers, key) {
  if (!headers) return undefined;
  for (const k of Object.keys(headers)) {
    if (String(k).toLowerCase() === String(key).toLowerCase()) return headers[k];
  }
  return undefined;
}
function isFormData(b) {
  return b && typeof b.getAll === 'function' && typeof b.entries === 'function';
}
function inspectBody(body) {
  const out = { fields: {}, files: [], isFormData: false, raw: null };
  if (Buffer.isBuffer(body)) { out.raw = body; return out; }
  if (isFormData(body)) {
    out.isFormData = true;
    try {
      for (const [k, v] of body.entries()) {
        if (v instanceof Blob || v instanceof File) {
          out.files.push({ field: k, name: v.name, type: v.type, size: v.size });
          out.fields[k] = `<File ${v.name}>`;
        } else out.fields[k] = String(v);
      }
    } catch (e) { out.fields = { _iterError: e.message }; }
    return out;
  }
  if (typeof body === 'string') { out.raw = body; return out; }
  if (body && typeof body === 'object') { out.raw = String(body); }
  return out;
}
function jsonResp(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
}

const calls = [];
let saveBody = null;
let listKernels = { kernels: [] };
let statusResponse = { status: 'RUNNING' };

globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  calls.push({ url: u, method: opts.method || 'GET', headers: opts.headers || {}, body: inspectBody(opts.body) });
  if (u.includes(`${KAGGLE_API}/SaveKernel`)) {
    saveBody = JSON.parse(String(opts.body || '{}'));
    return jsonResp({ versionNumber: 1, url: 'https://www.kaggle.com/code/fake' });
  }
  if (u.includes(`${KAGGLE_API}/GetKernelSessionStatus`)) return jsonResp(statusResponse);
  if (u.includes(`${KAGGLE_API}/ListKernels`)) return jsonResp(listKernels);
  return jsonResp({});
};

function reset() {
  calls.length = 0;
  saveBody = null;
  listKernels = { kernels: [] };
  statusResponse = { status: 'RUNNING' };
  for (const f of [TEST_SESSION_PATH, TEST_CONFIG_PATH, TEST_REMOTE_CONFIG_PATH]) {
    try { fs.rmSync(f, { force: true }); } catch {}
  }
  for (const k of ['OPENCODE_KAGGLE_VOICE_SLUG', 'KAGGLE_VOICE_SLUG', 'OPENCODE_KAGGLE_VOICE_DATASET', 'KAGGLE_VOICE_DATASET',
                   'OPENCODE_KAGGLE_VOICE_IDLE_TIMEOUT_SECONDS', 'KAGGLE_VOICE_IDLE_TIMEOUT_SECONDS']) {
    delete process.env[k];
  }
}

// Run a cold start that reaches SaveKernel then exits early (kernel COMPLETE),
// returning the captured SaveKernel body.
async function capturedStart(flags) {
  process.env.OPENCODE_KAGGLE_VOICE_SLUG = 'owner/voice';
  statusResponse = { status: 'COMPLETE' };
  try { await helper.ensureVoiceSession({ flags }); } catch {}
  return saveBody;
}

// ---------- Tests ----------

// 1. Saved session slug wins when nothing else is configured.
reset();
fs.writeFileSync(TEST_SESSION_PATH, JSON.stringify({ slug: 'saved/voice', apiUrl: 'https://x', token: 't', startedAt: '', updatedAt: '' }), { mode: 0o600 });
assert(await helper.resolveKernelSlug() === 'saved/voice', 'slug falls back to saved session');

// 2. Configured slug via OPENCODE_KAGGLE_VOICE_SLUG env.
reset();
process.env.OPENCODE_KAGGLE_VOICE_SLUG = 'envowner/env-voice';
assert(await helper.resolveKernelSlug({ allowSession: false }) === 'envowner/env-voice', 'slug from OPENCODE_KAGGLE_VOICE_SLUG');

// 3. Configured slug via voice.kaggle.slug config.
reset();
fs.writeFileSync(TEST_CONFIG_PATH, JSON.stringify({ voice: { kaggle: { slug: 'cfgowner/cfg-voice' } } }), { mode: 0o600 });
assert(await helper.resolveKernelSlug({ allowSession: false }) === 'cfgowner/cfg-voice', 'slug from voice.kaggle.slug config');

// 4. Discovered username via ListKernels (new account, kernels exist).
reset();
listKernels = { kernels: [{ ref: 'discovered/opencode-voice' }] };
assert(await helper.resolveKernelSlug({ allowSession: false }) === 'discovered/opencode-voice', 'owner discovered via ListKernels ref');

// 5. ListKernels ownerSlug/slug shape.
reset();
listKernels = { kernels: [{ ownerSlug: 'owner2', slug: 'voice2' }] };
assert(await helper.resolveKernelSlug({ allowSession: false }) === 'owner2/opencode-voice', 'owner discovered via ListKernels ownerSlug+slug (combined with default kernel name)');

// 6. New account with zero kernels: no API-based discovery possible -> actionable error.
reset();
listKernels = { kernels: [] };
let err = '';
try { await helper.resolveKernelSlug({ allowSession: false }); } catch (e) { err = e.message; }
assert(/Cannot determine a Kaggle kernel slug/.test(err), 'zero kernels throws slug error', err);
assert(/--slug/.test(err) && /OPENCODE_KAGGLE_VOICE_SLUG/.test(err) && /voice\.kaggle\.slug/.test(err), 'error instructs --slug / env / config', err);

// 7. resolveIdleTimeoutSeconds: CLI flag wins.
reset();
assert(helper.resolveIdleTimeoutSeconds({ flags: { 'idle-timeout': '300' } }) === 300, 'idle timeout from --idle-timeout flag');

// 8. resolveIdleTimeoutSeconds: env OPENCODE_* then alias.
reset();
process.env.OPENCODE_KAGGLE_VOICE_IDLE_TIMEOUT_SECONDS = '450';
assert(helper.resolveIdleTimeoutSeconds({}) === 450, 'idle timeout from OPENCODE_KAGGLE_VOICE_IDLE_TIMEOUT_SECONDS');
delete process.env.OPENCODE_KAGGLE_VOICE_IDLE_TIMEOUT_SECONDS;
process.env.KAGGLE_VOICE_IDLE_TIMEOUT_SECONDS = '600';
assert(helper.resolveIdleTimeoutSeconds({}) === 600, 'idle timeout from KAGGLE_VOICE_IDLE_TIMEOUT_SECONDS alias');

// 9. resolveIdleTimeoutSeconds: bot config voice.kaggle.idleTimeoutSeconds.
reset();
fs.writeFileSync(TEST_CONFIG_PATH, JSON.stringify({ voice: { kaggle: { idleTimeoutSeconds: 1200 } } }), { mode: 0o600 });
assert(helper.resolveIdleTimeoutSeconds({}) === 1200, 'idle timeout from voice.kaggle.idleTimeoutSeconds config');

// 10. resolveIdleTimeoutSeconds: nothing configured -> null (kernel default unchanged).
reset();
assert(helper.resolveIdleTimeoutSeconds({}) === null, 'no idle override returns null');

// 11. resolveIdleTimeoutSeconds: invalid values ignored.
reset();
let bad = helper.resolveIdleTimeoutSeconds({ flags: { 'idle-timeout': 'abc' } });
assert(bad === null, 'invalid --idle-timeout ignored');
bad = helper.resolveIdleTimeoutSeconds({ flags: { 'idle-timeout': '0' } });
assert(bad === null, 'zero --idle-timeout ignored');
bad = helper.resolveIdleTimeoutSeconds({ flags: { 'idle-timeout': '-7' } });
assert(bad === null, 'negative --idle-timeout ignored');
reset();
process.env.KAGGLE_VOICE_IDLE_TIMEOUT_SECONDS = 'notanumber';
assert(helper.resolveIdleTimeoutSeconds({}) === null, 'invalid env ignored');
reset();
fs.writeFileSync(TEST_CONFIG_PATH, JSON.stringify({ voice: { kaggle: { idleTimeoutSeconds: 'x' } } }), { mode: 0o600 });
assert(helper.resolveIdleTimeoutSeconds({}) === null, 'invalid config ignored');

// 12. --idle-timeout injected into kernel source; CPU-only/private unchanged.
reset();
let body = await capturedStart({ 'idle-timeout': '900' });
assert(body && body.text && body.text.includes('os.environ.setdefault("KAGGLE_VOICE_IDLE_TIMEOUT_SECONDS", "900")'), '--idle-timeout 900 injected into kernel source');
assert(body.enableGpu === false && body.enableTpu === false && body.isPrivate === true && body.enableInternet === true, 'SaveKernel remains private CPU-only internet-enabled');

// 13. Env idle timeout injected.
reset();
process.env.OPENCODE_KAGGLE_VOICE_IDLE_TIMEOUT_SECONDS = '450';
body = await capturedStart({});
assert(body && body.text && body.text.includes('os.environ.setdefault("KAGGLE_VOICE_IDLE_TIMEOUT_SECONDS", "450")'), 'OPENCODE env idle timeout injected');

// 14. Env alias idle timeout injected.
reset();
delete process.env.OPENCODE_KAGGLE_VOICE_IDLE_TIMEOUT_SECONDS;
process.env.KAGGLE_VOICE_IDLE_TIMEOUT_SECONDS = '600';
body = await capturedStart({});
assert(body && body.text && body.text.includes('os.environ.setdefault("KAGGLE_VOICE_IDLE_TIMEOUT_SECONDS", "600")'), 'KAGGLE env alias idle timeout injected');

// 15. Config idle timeout injected.
reset();
fs.writeFileSync(TEST_CONFIG_PATH, JSON.stringify({ voice: { kaggle: { idleTimeoutSeconds: 1200 } } }), { mode: 0o600 });
body = await capturedStart({});
assert(body && body.text && body.text.includes('os.environ.setdefault("KAGGLE_VOICE_IDLE_TIMEOUT_SECONDS", "1200")'), 'config idle timeout injected');

// 16. Default behavior: no setdefault injection when nothing configured (kernel keeps its own 1800s default).
reset();
body = await capturedStart({});
assert(body && body.text && !body.text.includes('os.environ.setdefault("KAGGLE_VOICE_IDLE_TIMEOUT_SECONDS"'), 'no override: kernel default (1800s) unchanged');

// 17. Invalid --idle-timeout: ignored with warning, no injection.
reset();
let warned = '';
const origErr = console.error;
console.error = (m) => { warned += String(m); };
body = await capturedStart({ 'idle-timeout': 'notanumber' });
console.error = origErr;
assert(body && body.text && !body.text.includes('os.environ.setdefault("KAGGLE_VOICE_IDLE_TIMEOUT_SECONDS"'), 'invalid --idle-timeout not injected');
assert(/invalid --idle-timeout/.test(warned), 'warning printed for invalid --idle-timeout');

// 18. CLI flag takes precedence over env.
reset();
process.env.OPENCODE_KAGGLE_VOICE_IDLE_TIMEOUT_SECONDS = '450';
body = await capturedStart({ 'idle-timeout': '900' });
assert(body && body.text && body.text.includes('os.environ.setdefault("KAGGLE_VOICE_IDLE_TIMEOUT_SECONDS", "900")'), 'flag wins over env');

// ---------- report ----------
let pass = 0, fail = 0;
const lines = ['kaggle-voice extra mock test report', '', 'Tests:'];
for (const r of results) {
  if (r.ok) pass++; else fail++;
  lines.push(`${r.ok ? 'PASS' : 'FAIL'} ${r.name}${r.extra ? ' :: ' + r.extra : ''}`);
}
lines.push('', `Total: ${results.length}  Pass: ${pass}  Fail: ${fail}`);
console.log(lines.join('\n'));
try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch {}
process.exit(fail === 0 ? 0 : 1);
