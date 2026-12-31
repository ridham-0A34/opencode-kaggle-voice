#!/usr/bin/env node
// OpenCode <-> Telegram bridge.
// Long-polls Telegram for messages from allowed chats and runs `opencode run`
// in an ongoing session, sending the answer back to the chat.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HOME = os.homedir();
const BOT_DIR = path.dirname(fileURLToPath(import.meta.url));
const USR_BIN = fs.existsSync('/data/data/com.termux/files/usr/bin') ? '/data/data/com.termux/files/usr/bin' : '';
const PATH_WITH_USR = USR_BIN ? `${USR_BIN}:${process.env.PATH || ''}` : (process.env.PATH || '');
const CONFIG_PATH = process.env.OPENCODE_TELEGRAM_CONFIG || path.join(HOME, '.config/opencode/telegram-bot.json');
const STATE_DIR = process.env.OPENCODE_TELEGRAM_STATE_DIR || path.join(HOME, '.local/share/opencode-telegram-bot');
const STATE_PATH = path.join(STATE_DIR, 'state.json');
const PID_PATH = path.join(STATE_DIR, 'bot.pid');

function loadConfig() {
  let cfg;
  try {
    cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (e) {
    console.error(`Cannot read config ${CONFIG_PATH}: ${e.message}`);
    process.exit(1);
  }
  if (!cfg.token || typeof cfg.token !== 'string') {
    console.error('Config is missing "token"');
    process.exit(1);
  }
  if (!Array.isArray(cfg.allowedChats) || cfg.allowedChats.length === 0) {
    console.error('Config is missing "allowedChats"');
    process.exit(1);
  }
  return cfg;
}

const config = loadConfig();
const TOKEN = config.token.trim();
const API_BASE = `https://api.telegram.org/bot${TOKEN}`;
const ALLOWED = new Set(config.allowedChats.map(String));
const OPENCODE_BIN = config.opencodeBin || (USR_BIN && fs.existsSync(path.join(USR_BIN, 'opencode')) ? path.join(USR_BIN, 'opencode') : 'opencode');
const DEFAULT_CWD = config.workdir || HOME;
const MAX_CHUNK = 3500;

// `spawn` is replaceable through `spawnChild` so unit tests can inject a fake
// opencode child process instead of spawning a real binary.
let spawnChild = spawn;
export function setSpawnChild(fn) { spawnChild = fn; }

// Permission/approval detection signals (conservative, to avoid false
// positives on ordinary text). Event type match covers dedicated
// permission/approval events; part/state status covers structured statuses;
// part/state text only matches phrases that indicate approval/permission is
// awaited or required, not a mere mention of the word.
const PERMISSION_EVENT_TYPE = /permission|approval/i;
const PERMISSION_TEXT_SIGNAL = /awaiting (?:permission|approval)|(?:permission|approval) required|waiting for (?:permission|approval)/i;
// Stderr match also covers "denied" (exit-with-error path).
const PERMISSION_STDERR = /permission|approval|denied/i;
const PERMISSION_DENIED_MSG = '⚠️ OpenCode requested permission or was denied. autoApprove is off — check the OpenCode permission settings, or enable autoApprove only if you trust the task.';

const HELP_TEXT = `🤖 OpenCode Telegram Bot

Send any text message and OpenCode will reply in an ongoing session.

Commands:
/help — show this help
/new — start a fresh session
/session — show current session ID
/status — show directory, model, session and state
/stop — interrupt the running request (cancels queued messages too)
/model [provider/model | reset] — show or set the model
/cd [path] — show or change the working directory (starts a new session)
/dashboard — live agents, models, speed and context usage
/voice [on|off|status|name <voice>|speed <value>] — voice replies settings
/warm — warm up the Kaggle voice kernel (live cold-start progress view)

While a task is running, any new text message is steered into the same session immediately (OpenCode steer delivery).

Everything runs on this device through OpenCode.`;

function redact(value) {
  return String(value).split(TOKEN).join('[REDACTED]');
}

function log(...args) {
  console.log(`[${new Date().toISOString()}] ${args.map((a) => redact(typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`);
}

function logErr(...args) {
  console.error(`[${new Date().toISOString()}] ERROR ${args.map((a) => redact(typeof a === 'string' ? a : (a && a.stack) || JSON.stringify(a))).join(' ')}`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let state = { offset: 0, chats: {}, pendingReplies: [] };

function loadState() {
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
    if (raw && typeof raw === 'object') {
      state.offset = Number.isFinite(raw.offset) ? raw.offset : 0;
      state.chats = raw.chats && typeof raw.chats === 'object' ? raw.chats : {};
      state.pendingReplies = Array.isArray(raw.pendingReplies)
        ? raw.pendingReplies.filter((x) => x && x.chatId && typeof x.text === 'string').slice(-5)
        : [];
    }
  } catch {
    // No state yet.
  }
}

function saveState() {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const tmp = `${STATE_PATH}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, STATE_PATH);
  } catch (e) {
    logErr('saveState failed:', e.message);
  }
}

function chatState(chatId) {
  const key = String(chatId);
  if (!state.chats[key] || typeof state.chats[key] !== 'object') {
    state.chats[key] = {};
  }
  const cs = state.chats[key];
  if (!cs.cwd) cs.cwd = DEFAULT_CWD;
  if (cs.sessionId === undefined) cs.sessionId = null;
  if (cs.model === undefined) cs.model = null;
  if (cs.agent === undefined) cs.agent = config.agent || null;
  return cs;
}

// ---------------------------------------------------------------------------
// Telegram API
// ---------------------------------------------------------------------------

// Telegram rate-limit gate. A 429 includes parameters.retry_after, which can
// be hours when an automated edit loop gets flagged. Never sleep inside a
// request for a long wait: record the deadline, fail fast, skip non-essential
// traffic until it expires, and queue final replies for delivery afterwards.
// Polling (getUpdates/getMe) is not gated.
const TG_FLOOD_GATED = new Set([
  'sendMessage',
  'editMessageText',
  'editMessageCaption',
  'editMessageReplyMarkup',
  'sendVoice',
  'sendAudio',
  'sendDocument',
  'sendPhoto',
  'sendChatAction',
]);
const TG_MAX_INLINE_RETRY_MS = 8000;
let tgFloodUntil = 0;
let tgFloodDeadlineLogged = 0;

function tgFloodRemainingMs() {
  return Math.max(0, tgFloodUntil - Date.now());
}

function tgFloodError(retryAfterSec) {
  const e = new Error(`telegram flood wait active (retry after ${retryAfterSec}s)`);
  e.code = 429;
  e.retryAfter = retryAfterSec;
  e.floodGate = true;
  return e;
}

function noteTelegramFlood(retryAfterSec) {
  const sec = Number(retryAfterSec);
  const waitSec = Number.isFinite(sec) && sec > 0 ? sec : 1;
  const until = Date.now() + waitSec * 1000;
  if (until > tgFloodUntil) tgFloodUntil = until;
  if (tgFloodUntil > tgFloodDeadlineLogged) {
    tgFloodDeadlineLogged = tgFloodUntil;
    log(`telegram rate limit: pausing sends for ${Math.ceil(waitSec)}s (until ${new Date(tgFloodUntil).toISOString().slice(11, 19)}Z)`);
  }
}

function resetTelegramFloodGate() {
  tgFloodUntil = 0;
  tgFloodDeadlineLogged = 0;
}

async function tg(method, payload = {}, opts = {}) {
  if (TG_FLOOD_GATED.has(method)) {
    const left = tgFloodRemainingMs();
    if (left > 0) throw tgFloodError(Math.ceil(left / 1000));
  }
  const timeoutMs = opts.timeoutMs ?? 20000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let res;
    try {
      res = await fetch(`${API_BASE}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
    } catch (e) {
      if (e.name === 'AbortError') {
        const err = new Error(`${method} timed out`);
        err.abort = true;
        throw err;
      }
      throw new Error(`${method} network error: ${e.message}`);
    }
    const data = await res.json().catch(() => ({}));
    if (!data.ok) {
      const err = new Error(`${method} failed: ${data.description || `HTTP ${res.status}`}`);
      err.code = data.error_code;
      err.description = data.description || '';
      err.retryAfter = data.parameters && data.parameters.retry_after;
      if (err.code === 429) noteTelegramFlood(err.retryAfter);
      throw err;
    }
    return data.result;
  } finally {
    clearTimeout(timer);
  }
}

async function sendMessageWithRetry(chatId, text, extra = {}) {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await tg('sendMessage', {
        chat_id: chatId,
        text: String(text).slice(0, 4000),
        ...extra,
      });
    } catch (e) {
      lastErr = e;
      if (e.code === 429) {
        const waitMs = ((Number(e.retryAfter) || 1) * 1000) + 200;
        if (waitMs > TG_MAX_INLINE_RETRY_MS) throw e;
        await sleep(waitMs);
        continue;
      }
      throw e;
    }
  }
  throw lastErr;
}

async function safeSend(chatId, text) {
  try {
    return await sendMessageWithRetry(chatId, text);
  } catch (e) {
    if (!e.floodGate) logErr(`send to ${chatId} failed:`, e.message);
    return null;
  }
}

// Pending replies that hit a long Telegram flood wait. They are stored in
// state.json (mode 600) and delivered in order once the wait expires, so a
// rate limit never holds a run open or silently loses the reply forever.
let pendingDrainTimer = null;
let drainingPending = false;

function pendingRepliesList() {
  if (!Array.isArray(state.pendingReplies)) state.pendingReplies = [];
  return state.pendingReplies;
}

function schedulePendingDrain() {
  const list = pendingRepliesList();
  if (!list.length || pendingDrainTimer) return;
  const waitMs = tgFloodRemainingMs();
  const delay = Math.min(Math.max(waitMs + 1000, 2000), 30 * 60 * 1000);
  pendingDrainTimer = setTimeout(() => {
    pendingDrainTimer = null;
    drainPendingReplies().catch((e) => logErr('pending reply drain:', e.message));
  }, delay);
  pendingDrainTimer.unref?.();
}

function queuePendingReply(chatId, text, placeholderId = null) {
  const list = pendingRepliesList();
  const item = { chatId: String(chatId), text: String(text), placeholderId: placeholderId || null, at: Date.now() };
  if (!list.some((x) => x.chatId === item.chatId && x.text === item.text)) list.push(item);
  while (list.length > 5) list.shift();
  saveState();
  const waitSec = Math.ceil(tgFloodRemainingMs() / 1000);
  log(`reply to ${item.chatId} queued (Telegram rate limit${waitSec > 0 ? `, ~${waitSec}s left` : ''})`);
  schedulePendingDrain();
}

async function drainPendingReplies() {
  if (drainingPending) return;
  const list = pendingRepliesList();
  if (!list.length) return;
  if (tgFloodRemainingMs() > 0) { schedulePendingDrain(); return; }
  drainingPending = true;
  try {
    while (list.length) {
      if (tgFloodRemainingMs() > 0) break;
      const item = list[0];
      try {
        await deliverResponse(item.chatId, item.placeholderId, item.text);
        list.shift();
        saveState();
        if (list.length) await sleep(1500);
      } catch (e) {
        if (e.code === 429) break;
        logErr(`queued reply to ${item.chatId} dropped:`, e.message);
        list.shift();
        saveState();
      }
    }
  } finally {
    drainingPending = false;
    if (list.length) schedulePendingDrain();
  }
}

function splitText(text, max = MAX_CHUNK) {
  const str = String(text ?? '');
  if (str.length <= max) return [str];
  const chunks = [];
  let rest = str;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < max * 0.5) cut = rest.lastIndexOf(' ', max);
    if (cut < max * 0.5) cut = max;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, '');
  }
  if (rest.length) chunks.push(rest);
  return chunks;
}

function escapeHtml(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Minimal safe Markdown -> Telegram HTML. Falls back to plain text on any error.
function mdToHtml(md) {
  const blocks = [];
  let s = md.replace(/```([^\n`]*)\n?([\s\S]*?)```/g, (_, _lang, code) => {
    const i = blocks.push(`<pre>${escapeHtml(code.replace(/\n$/, ''))}</pre>`) - 1;
    return `\u0000B${i}\u0000`;
  });

  const inline = [];
  s = s.replace(/`([^`\n]+)`/g, (_, code) => {
    const i = inline.push(`<code>${escapeHtml(code)}</code>`) - 1;
    return `\u0000I${i}\u0000`;
  });

  s = escapeHtml(s);
  s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) => `<a href="${url.replace(/"/g, '%22')}">${label}</a>`);
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
  s = s.replace(/__([^_\n]+)__/g, '<b>$1</b>');
  s = s.replace(/\u0000B(\d+)\u0000/g, (_, i) => blocks[Number(i)]);
  s = s.replace(/\u0000I(\d+)\u0000/g, (_, i) => inline[Number(i)]);
  return s;
}

async function sendOne(chatId, chunk) {
  const html = mdToHtml(chunk);
  try {
    return await sendMessageWithRetry(chatId, html, { parse_mode: 'HTML', disable_web_page_preview: true });
  } catch (e) {
    if (e.code === 400) {
      return await sendMessageWithRetry(chatId, chunk, { disable_web_page_preview: true });
    }
    throw e;
  }
}

async function editOne(chatId, messageId, chunk) {
  if (!messageId) {
    await sendOne(chatId, chunk);
    return false;
  }
  const payloads = [
    { text: mdToHtml(chunk), parse_mode: 'HTML', disable_web_page_preview: true },
    { text: chunk, disable_web_page_preview: true },
  ];
  for (const payload of payloads) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await tg('editMessageText', { chat_id: chatId, message_id: messageId, ...payload });
        return true;
      } catch (e) {
        if (e.code === 429) {
          const waitMs = ((Number(e.retryAfter) || 1) * 1000) + 200;
          if (waitMs > TG_MAX_INLINE_RETRY_MS) break;
          await sleep(waitMs);
          continue;
        }
        if (/message is not modified/i.test(e.description || '')) return true;
        break;
      }
    }
  }
  await sendOne(chatId, chunk);
  return false;
}

async function editStatus(chatId, messageId, text) {
  if (!messageId) {
    await safeSend(chatId, text);
    return;
  }
  try {
    await tg('editMessageText', { chat_id: chatId, message_id: messageId, text, disable_web_page_preview: true });
  } catch (e) {
    if (!/message is not modified/i.test(e.description || '')) {
      await safeSend(chatId, text);
    }
  }
}

async function deliverResponse(chatId, placeholderId, text) {
  const chunks = splitText(text, MAX_CHUNK);
  if (!chunks.length) return;
  if (placeholderId) {
    const ok = await editOne(chatId, placeholderId, chunks[0]);
    if (!ok) {
      try { await tg('deleteMessage', { chat_id: chatId, message_id: placeholderId }); } catch {}
    }
    for (let i = 1; i < chunks.length; i++) {
      await sendOne(chatId, chunks[i]);
    }
  } else {
    for (const chunk of chunks) {
      await sendOne(chatId, chunk);
    }
  }
}

// ---------------------------------------------------------------------------
// Kaggle voice cold-start / reconnect live view
// ---------------------------------------------------------------------------
// While the private Kaggle voice kernel cold-starts (or reconnects after a
// tunnel refresh), one status message per chat is edited in place with a step
// checklist, progress bar and elapsed time. Progress events come from the
// helper's onProgress hook; a background ticker keeps elapsed time fresh.
const COLD_START_STEPS = [
  { key: 'launch', label: 'Launch Kaggle kernel' },
  { key: 'packages', label: 'Install packages' },
  { key: 'models', label: 'Load speech models' },
  { key: 'tunnel', label: 'Open voice tunnel' },
  { key: 'verify', label: 'Verify voice API' },
];
const COLD_START_STAGE_INFO = {
  preparing: { step: 0, pct: 5 },
  launching: { step: 0, pct: 8 },
  queued: { step: 0, pct: 10 },
  starting: { step: 0, pct: 15 },
  installing_system: { step: 1, pct: 25 },
  setup: { step: 1, pct: 30 },
  installing_packages: { step: 1, pct: 40 },
  downloading_models: { step: 2, pct: 50 },
  loading_models: { step: 2, pct: 62 },
  tunnel: { step: 3, pct: 76 },
  verifying: { step: 4, pct: 92 },
  ready: { step: 5, pct: 100 },
};
function envNumber(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}
const COLD_VIEW_TICK_MS = Math.max(1000, envNumber('OPENCODE_TELEGRAM_COLD_VIEW_TICK_MS', 5000));
const COLD_VIEW_READY_DELETE_MS = envNumber('OPENCODE_TELEGRAM_COLD_VIEW_DELETE_MS', 10000);

const coldStartViews = new Map(); // chatId -> active view

function fmtColdElapsed(ms) {
  const total = Math.max(0, Math.floor(Number(ms || 0) / 1000));
  const m = Math.floor(total / 60);
  const s = String(total % 60).padStart(2, '0');
  return `${m}:${s}`;
}

function coldProgressBar(pct) {
  const filled = Math.max(0, Math.min(10, Math.round(Number(pct || 0) / 10)));
  return '▰'.repeat(filled) + '▱'.repeat(10 - filled);
}

function coldStartViewText(view) {
  const elapsedMs = Date.now() - view.startedAt;
  const elapsed = fmtColdElapsed(elapsedMs);
  if (view.phase === 'error') {
    const detail = truncate(redact(String(view.error || 'Unknown error')), 500);
    const what = view.kind === 'reconnect' ? 'reconnect' : 'cold-start';
    return `❌ Voice engine ${what} failed after ${elapsed}\n${detail}`;
  }
  if (view.phase === 'ready') {
    const what = view.kind === 'reconnect' ? 'Voice engine reconnected' : 'Voice engine ready';
    return `✅ ${what} in ${fmtColdElapsed(view.readyMs ?? elapsedMs)}`;
  }
  if (view.kind === 'reconnect') {
    const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
    const spinner = frames[Math.floor(elapsedMs / 1000) % frames.length];
    const slugLine = view.slug ? `\n${view.slug}` : '';
    return `🔄 Reconnecting voice engine… ${spinner}\nElapsed ${elapsed} · waiting for the voice tunnel to recover\n\nKaggle kernel is still running; no cold start needed.${slugLine}`;
  }
  const info = COLD_START_STAGE_INFO[view.stage] || COLD_START_STAGE_INFO.preparing;
  const lines = [];
  lines.push('⏳ Cold-starting Kaggle voice engine');
  lines.push(`${info.pct}% · ${coldProgressBar(info.pct)} · ${elapsed} elapsed`);
  lines.push('');
  COLD_START_STEPS.forEach((step, i) => {
    const icon = i < info.step ? '✅' : (i === info.step ? '🔄' : '⬜');
    lines.push(`${icon} ${step.label}`);
  });
  lines.push('');
  lines.push(view.slug ? `${view.slug} · usually ~2–3 min · updates every 5s` : 'usually ~2–3 min · updates every 5s');
  return lines.join('\n');
}

function getColdStartView(chatId) {
  return coldStartViews.get(String(chatId)) || null;
}

function scheduleColdViewCleanup(view, delayMs) {
  if (!(delayMs > 0)) return;
  const t = setTimeout(async () => {
    if (!view.messageId) return;
    try { await tg('deleteMessage', { chat_id: view.chatId, message_id: view.messageId }); } catch {}
  }, delayMs);
  t.unref?.();
}

async function renderColdStartView(view) {
  if (!view || view.deleted) return;
  if (tgFloodRemainingMs() > 0) {
    if ((view.phase === 'ready' || view.phase === 'error') && !view.floodRenderTimer) {
      const ms = Math.min(tgFloodRemainingMs() + 1000, 15 * 60 * 1000);
      view.floodRenderTimer = setTimeout(() => {
        view.floodRenderTimer = null;
        renderColdStartView(view);
      }, ms);
      view.floodRenderTimer.unref?.();
    }
    return;
  }
  if (view.rendering) { view.renderAgain = true; return view.rendering; }
  view.rendering = (async () => {
    try {
      do {
        view.renderAgain = false;
        if (view.deleted) break;
        const text = coldStartViewText(view);
        if (text === view.lastText) continue;
        if (!view.messageId) {
          const sent = await sendMessageWithRetry(view.chatId, text, { disable_web_page_preview: true });
          view.messageId = sent && sent.message_id ? sent.message_id : null;
          view.lastText = text;
          if (!view.messageId) break;
        } else {
          try {
            await tg('editMessageText', {
              chat_id: view.chatId,
              message_id: view.messageId,
              text,
              disable_web_page_preview: true,
            });
          } catch (e) {
            if (!/message is not modified/i.test(e.description || '')) throw e;
          }
          view.lastText = text;
        }
      } while (view.renderAgain && !view.deleted);
    } catch (e) {
      logErr('cold-start view render:', e.message);
    } finally {
      view.rendering = null;
    }
  })();
  return view.rendering;
}

function startColdStartTicker(view) {
  if (view.timer) clearInterval(view.timer);
  view.timer = setInterval(() => {
    if (view.deleted || view.phase === 'ready' || view.phase === 'error') return;
    renderColdStartView(view);
  }, COLD_VIEW_TICK_MS);
  view.timer.unref?.();
}

async function startColdStartView(chatId, opts = {}) {
  const key = String(chatId);
  let view = coldStartViews.get(key);
  if (view && view.phase === 'active') {
    if (opts.slug && !view.slug) view.slug = opts.slug;
    if (opts.kind === 'cold') view.kind = 'cold';
    if (opts.stage && COLD_START_STAGE_INFO[opts.stage]) view.stage = opts.stage;
    await renderColdStartView(view);
    return view;
  }
  view = {
    chatId: key,
    messageId: null,
    startedAt: Date.now(),
    kind: opts.kind === 'reconnect' ? 'reconnect' : 'cold',
    phase: 'active',
    stage: opts.stage || (opts.kind === 'reconnect' ? 'reconnecting' : 'preparing'),
    slug: opts.slug || '',
    error: '',
    readyMs: null,
    timer: null,
    rendering: null,
    renderAgain: false,
    lastText: '',
    deleted: false,
  };
  coldStartViews.set(key, view);
  startColdStartTicker(view);
  await renderColdStartView(view);
  return view;
}

function updateColdStartView(chatId, ev) {
  if (!ev || typeof ev !== 'object') return;
  const key = String(chatId);
  const view = coldStartViews.get(key);
  if (ev.phase === 'ready') {
    if (view) void finishColdStartView(key, true);
    return;
  }
  if (ev.phase === 'reconnected') {
    if (view) void finishColdStartView(key, true, { reconnected: true });
    return;
  }
  if (ev.phase === 'recovering') {
    if (!view) {
      void startColdStartView(key, { kind: 'reconnect', slug: ev.slug || '', stage: 'reconnecting' });
      return;
    }
    if (view.phase === 'active') {
      if (view.kind !== 'cold') {
        view.kind = 'reconnect';
        if (ev.slug) view.slug = ev.slug;
      }
      void renderColdStartView(view);
    }
    return;
  }
  if (['preparing', 'launching', 'queued', 'setup', 'verifying'].includes(ev.phase)) {
    if (!view) {
      void startColdStartView(key, { kind: 'cold', slug: ev.slug || '', stage: ev.stage || ev.phase });
      return;
    }
    if (view.phase !== 'active') return;
    let changed = false;
    if (view.kind === 'reconnect') { view.kind = 'cold'; changed = true; }
    if (ev.stage && COLD_START_STAGE_INFO[ev.stage] && view.stage !== ev.stage) { view.stage = ev.stage; changed = true; }
    if (ev.slug && view.slug !== ev.slug) { view.slug = ev.slug; changed = true; }
    if (changed) void renderColdStartView(view);
  }
}

async function finishColdStartView(chatId, ok, detailOrOpts) {
  const key = String(chatId);
  const view = coldStartViews.get(key);
  if (!view) return null;
  if (view.phase !== 'active') return view;
  if (view.timer) { clearInterval(view.timer); view.timer = null; }
  if (ok) {
    if (detailOrOpts && typeof detailOrOpts === 'object' && detailOrOpts.reconnected) view.kind = 'reconnect';
    view.phase = 'ready';
    view.readyMs = Date.now() - view.startedAt;
    coldStartViews.delete(key);
    await renderColdStartView(view);
    scheduleColdViewCleanup(view, COLD_VIEW_READY_DELETE_MS);
    return view;
  }
  view.phase = 'error';
  view.error = typeof detailOrOpts === 'string' ? detailOrOpts : 'Unknown error';
  coldStartViews.delete(key);
  await renderColdStartView(view);
  return view;
}

// ---------------------------------------------------------------------------
// Voice notes / STT + TTS (option C, no telephony)
// ---------------------------------------------------------------------------

const STT_ORDER = ['openai', 'groq', 'elevenlabs', 'deepgram', 'hf', 'kaggle'];
const TTS_KEYED_ORDER = ['openai', 'elevenlabs', 'deepgram'];
const TTS_ORDER = ['openai', 'elevenlabs', 'deepgram', 'kokoro', 'kaggle'];
const KAGGLE_COLD_START_MSG = '⏳ Cold-starting the Kaggle voice engine (first voice request, may take a few minutes)…';
// Public HF Spaces (keyless Gradio APIs). Preferred over the Kaggle cold start:
// they run on warm GPU/CPU hardware and answer in seconds. Kaggle stays as
// the automatic fallback when a Space is asleep, rate-limited or errors.
const DEFAULT_HF_WHISPER_API_URL = 'https://openai-whisper.hf.space';
const HF_TOKEN_PATH = path.join(HOME, '.config/huggingface/token');
const PROVIDER_KEY_ENV = {
  openai: 'OPENAI_API_KEY',
  groq: 'GROQ_API_KEY',
  elevenlabs: 'ELEVENLABS_API_KEY',
  deepgram: 'DEEPGRAM_API_KEY',
};
const DEFAULT_KOKORO_API_URL = 'https://pendrokar-kokoro-tts.hf.space';
const KOKORO_CHAR_LIMIT = 5000;
const KOKORO_DEFAULT_VOICE = 'af_heart';
const KOKORO_DEFAULT_LANG = 'en-us';
const KOKORO_DEFAULT_SPEED = 1;
// LAME MP3 sample rates (Hz) supported by the vendored lamejs encoder.
const MP3_SUPPORTED_RATES = [8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000];
const MAX_VOICE_BYTES = 20 * 1024 * 1024; // Telegram cloud download limit

// Voice-note chunking: split long speakable text into ordered chunks. Each
// chunk targets ~VOICE_CHUNK_TARGET chars and never exceeds VOICE_CHUNK_MAX,
// is cut at sentence/word boundaries (never mid-word). The whole reply is
// voiced in order up to maxVoiceChars (default 12000); only text beyond that
// cap is left unvoiced and delivered as text.
const VOICE_CHUNK_TARGET = 300;
const VOICE_CHUNK_MAX = 400;

// Lazy load of the Kaggle voice host helper (kept out of the critical import
// path so importing the bot never touches Kaggle or the network).
const VOICE_HELPER_PATH = process.env.OPENCODE_TELEGRAM_VOICE_HELPER
  || [path.join(HOME, '.local/bin/kaggle-voice.mjs'), path.join(BOT_DIR, 'kaggle-voice.mjs')]
    .find((p) => { try { return fs.existsSync(p); } catch { return false; } })
  || path.join(HOME, '.local/bin/kaggle-voice.mjs');
const LAME_JS_PATH = process.env.OPENCODE_TELEGRAM_LAMEJS
  || [path.join(HOME, '.config/opencode/skills/telegram-voice/scripts/lamejs.js'), path.resolve(BOT_DIR, '..', 'skills/telegram-voice/scripts/lamejs.js')]
    .find((p) => { try { return fs.existsSync(p); } catch { return false; } })
  || path.join(HOME, '.config/opencode/skills/telegram-voice/scripts/lamejs.js');
let voiceHelperModule = null;
async function loadVoiceHelper() {
  if (!voiceHelperModule) {
    voiceHelperModule = await import(pathToFileURL(VOICE_HELPER_PATH).href);
  }
  return voiceHelperModule;
}

async function voiceStt(buffer, filename, opts = {}) {
  const h = await loadVoiceHelper();
  return h.voiceStt(buffer, filename, opts);
}

async function voiceTts(text, opts = {}) {
  const h = await loadVoiceHelper();
  return h.voiceTts(text, opts);
}

function envStr(key) {
  const v = process.env[key];
  return typeof v === 'string' ? v.trim() : '';
}

function sectionApiKey(sec, kind) {
  if (sec && sec.apiKey && String(sec.apiKey).trim()) return String(sec.apiKey).trim();
  const gen = kind === 'stt' ? envStr('STT_API_KEY') : envStr('TTS_API_KEY');
  if (gen) return gen;
  return '';
}

function providerKey(provider, fallback) {
  const v = envStr(PROVIDER_KEY_ENV[provider]);
  return v || fallback;
}

function defaultSttModel(provider) {
  const m = { openai: 'gpt-4o-transcribe', groq: 'whisper-large-v3-turbo', elevenlabs: 'scribe_v2' };
  return m[provider] || '';
}
function defaultTtsVoice(provider) {
  return { elevenlabs: '21m00Tcm4TlvDq8ikWAM' }[provider] || '';
}

function kaggleSlugSetting() {
  const env = envStr('OPENCODE_KAGGLE_VOICE_SLUG') || envStr('KAGGLE_VOICE_SLUG');
  if (env) return env;
  const vc = config.voice && typeof config.voice === 'object' ? config.voice : {};
  const k = vc.kaggle && typeof vc.kaggle === 'object' ? vc.kaggle : {};
  return String(k.slug || '').trim();
}

function kaggleDatasetSetting() {
  const env = envStr('OPENCODE_KAGGLE_VOICE_DATASET') || envStr('KAGGLE_VOICE_DATASET');
  if (env) return env;
  const vc = config.voice && typeof config.voice === 'object' ? config.voice : {};
  const k = vc.kaggle && typeof vc.kaggle === 'object' ? vc.kaggle : {};
  return String(k.dataset || '').trim();
}

function resolveStt(sec) {
  if (!sec || typeof sec !== 'object') return null;
  const envProvider = envStr('STT_PROVIDER');
  const cfgProvider = sec.provider && String(sec.provider).toLowerCase() !== 'auto' ? String(sec.provider).toLowerCase() : '';
  const explicit = cfgProvider || envProvider.toLowerCase();
  const order = (explicit && explicit !== 'auto' && STT_ORDER.includes(explicit)) ? [explicit] : STT_ORDER;
  const baseKey = sectionApiKey(sec, 'stt');
  const apiUrl = envStr('STT_API_URL') || String(sec.apiUrl || '').trim();
  const model = envStr('STT_MODEL') || String(sec.model || '').trim();
  const language = envStr('STT_LANGUAGE') || String(sec.language || '').trim();
  for (const p of order) {
    if (p === 'hf') {
      return { provider: 'hf', apiKey: '', apiUrl: apiUrl || DEFAULT_HF_WHISPER_API_URL, model, language };
    }
    if (p === 'kaggle') {
      return { provider: 'kaggle', apiKey: '', apiUrl, model, language };
    }
    const key = baseKey || providerKey(p, '');
    if (key) {
      return { provider: p, apiKey: key, apiUrl, model: model || defaultSttModel(p), language };
    }
  }
  return null;
}

function resolveTts(sec) {
  if (!sec || typeof sec !== 'object') return null;
  const envProvider = envStr('TTS_PROVIDER');
  const cfgProvider = sec.provider && String(sec.provider).toLowerCase() !== 'auto' ? String(sec.provider).toLowerCase() : '';
  const explicit = cfgProvider || envProvider.toLowerCase();
  const apiUrl = envStr('TTS_API_URL') || String(sec.apiUrl || '').trim();
  const model = envStr('TTS_MODEL') || String(sec.model || '').trim();
  const voice = envStr('TTS_VOICE') || String(sec.voice || '').trim();

  // Kokoro-specific knobs (config voice.tts.kokoro + KOKORO_TTS_* env).
  const kokoroSec = sec.kokoro && typeof sec.kokoro === 'object' ? sec.kokoro : {};
  const kokoroApiUrl = envStr('KOKORO_TTS_API_URL') || String(kokoroSec.apiUrl || '').trim() || DEFAULT_KOKORO_API_URL;
  const kokoroLang = envStr('KOKORO_TTS_LANG') || String(kokoroSec.lang || KOKORO_DEFAULT_LANG).trim();
  let kokoroSpeed = Number(envStr('KOKORO_TTS_SPEED') !== '' ? envStr('KOKORO_TTS_SPEED') : kokoroSec.speed);
  if (!Number.isFinite(kokoroSpeed)) kokoroSpeed = KOKORO_DEFAULT_SPEED;
  if (kokoroSpeed < 0.5) kokoroSpeed = 0.5;
  if (kokoroSpeed > 2) kokoroSpeed = 2;
  const kokoroVoice = voice || String(kokoroSec.voice || KOKORO_DEFAULT_VOICE).trim();
  const fallbackEnv = envStr('KOKORO_TTS_FALLBACK').toLowerCase();
  const kokoroFallback = sec.kokoroFallback === true || fallbackEnv === '1' || fallbackEnv === 'true';

  function kokoroResult() {
    return {
      provider: 'kokoro',
      apiKey: '',
      apiUrl: kokoroApiUrl,
      model: '',
      voice: kokoroVoice,
      kokoro: { apiUrl: kokoroApiUrl, lang: kokoroLang, speed: kokoroSpeed },
    };
  }

  function kaggleTtsResult() {
    return {
      provider: 'kaggle',
      apiKey: '',
      apiUrl: '',
      model: '',
      voice: kokoroVoice,
      kokoro: { apiUrl: kokoroApiUrl, lang: kokoroLang, speed: kokoroSpeed },
      kokoroFallback,
    };
  }

  // Explicit provider wins (kokoro allowed and keyless).
  if (explicit && explicit !== 'auto') {
    if (explicit === 'kokoro') return kokoroResult();
    if (explicit === 'kaggle') return kaggleTtsResult();
    if (TTS_KEYED_ORDER.includes(explicit)) {
      const baseKey = sectionApiKey(sec, 'tts');
      const key = baseKey || providerKey(explicit, '');
      if (key) return { provider: explicit, apiKey: key, apiUrl, model, voice: voice || defaultTtsVoice(explicit) };
      return null; // explicit keyed provider but no key configured
    }
    return null; // unknown provider
  }

  // Auto: iterate keyed providers by resolved key, then prefer the warm public
  // Kokoro HF Space; Kaggle remains the automatic fallback at reply time.
  const baseKey = sectionApiKey(sec, 'tts');
  for (const p of TTS_KEYED_ORDER) {
    const key = baseKey || providerKey(p, '');
    if (key) return { provider: p, apiKey: key, apiUrl, model, voice: voice || defaultTtsVoice(p) };
  }
  return kokoroResult();
}

function resolveVoiceConfig() {
  const vc = (config.voice && typeof config.voice === 'object') ? config.voice : {};
  const maxVoiceChars = (() => {
    const n = Number(vc.maxVoiceChars);
    return Number.isFinite(n) && n > 0 ? n : 12000;
  })();
  return {
    enabled: vc.enabled !== false,
    replyWithVoice: vc.replyWithVoice !== false,
    maxVoiceChars,
    replyTextAlso: vc.replyTextAlso === true,
    kaggleSlug: kaggleSlugSetting(),
    kaggleDataset: kaggleDatasetSetting(),
    stt: resolveStt(vc.stt),
    tts: resolveTts(vc.tts),
  };
}

async function fetchWithTimeout(url, opts, timeoutMs = 60000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...opts, signal: controller.signal });
  } catch (e) {
    if (e.name === 'AbortError') throw new Error(`request timed out after ${timeoutMs}ms`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// ---- STT providers ----

async function sttOpenai(buffer, mimeType, stt) {
  const url = (stt.apiUrl || 'https://api.openai.com/v1') + '/audio/transcriptions';
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: mimeType || 'application/octet-stream' }), 'voice.ogg');
  form.append('model', stt.model || 'gpt-4o-transcribe');
  if (stt.language) form.append('language', stt.language);
  const res = await fetchWithTimeout(url, { method: 'POST', headers: { Authorization: `Bearer ${stt.apiKey}` }, body: form }, 60000);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`OpenAI STT failed: ${data.error && data.error.message ? data.error.message : `HTTP ${res.status}`}`);
  return String(data.text || '').trim();
}

async function sttGroq(buffer, mimeType, stt) {
  const url = (stt.apiUrl || 'https://api.groq.com/openai/v1') + '/audio/transcriptions';
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: mimeType || 'application/octet-stream' }), 'voice.ogg');
  form.append('model', stt.model || 'whisper-large-v3-turbo');
  if (stt.language) form.append('language', stt.language);
  const res = await fetchWithTimeout(url, { method: 'POST', headers: { Authorization: `Bearer ${stt.apiKey}` }, body: form }, 60000);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Groq STT failed: HTTP ${res.status}`);
  return String(data.text || '').trim();
}

async function sttElevenlabs(buffer, mimeType, stt) {
  const url = 'https://api.elevenlabs.io/v1/speech-to-text';
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: mimeType || 'application/octet-stream' }), 'voice.ogg');
  form.append('model_id', stt.model || 'scribe_v2');
  const res = await fetchWithTimeout(url, { method: 'POST', headers: { 'xi-api-key': stt.apiKey }, body: form }, 60000);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`ElevenLabs STT failed: HTTP ${res.status}`);
  return String(data.text || '').trim();
}

async function sttDeepgram(buffer, mimeType, stt) {
  const url = 'https://api.deepgram.com/v1/listen?model=nova-3&smart_format=true';
  const res = await fetchWithTimeout(url, {
    method: 'POST',
    headers: { Authorization: `Token ${stt.apiKey}`, 'Content-Type': mimeType || 'audio/ogg' },
    body: buffer,
  }, 60000);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Deepgram STT failed: HTTP ${res.status}`);
  const alt = (data.results && data.results.channels && data.results.channels[0] && data.results.channels[0].alternatives && data.results.channels[0].alternatives[0]) || {};
  return String(alt.transcript || '').trim();
}

let hfTokenCache;
function hfSpaceAuthHeaders() {
  if (hfTokenCache === undefined) {
    try {
      const t = fs.readFileSync(HF_TOKEN_PATH, 'utf8').trim();
      hfTokenCache = t || '';
    } catch { hfTokenCache = ''; }
  }
  return hfTokenCache ? { Authorization: `Bearer ${hfTokenCache}` } : {};
}

// Read an HF Gradio SSE stream until the "complete" event; returns the parsed
// JSON payload from its data: line.
async function readGradioSseComplete(url, timeoutMs, label) {
  const headers = hfSpaceAuthHeaders();
  const res = await fetchWithTimeout(url, { method: 'GET', headers }, timeoutMs);
  if (!res.ok) throw new Error(`${label} SSE failed: HTTP ${res.status}`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let curEvent = '';
  let curData = '';
  const release = () => { try { reader.releaseLock(); } catch {} };
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).replace(/\r$/, '');
        buf = buf.slice(nl + 1);
        if (line.startsWith('event:')) curEvent = line.slice(6).trim();
        else if (line.startsWith('data:')) curData += (curData ? '\n' : '') + line.slice(5).trim();
        else if (line === '') {
          if (curEvent === 'complete') {
            try { return JSON.parse(curData); } catch { return curData; }
          }
          if (curEvent === 'error') throw new Error(`${label} error: ${curData}`);
          curEvent = ''; curData = '';
        }
      }
    }
  } finally {
    release();
  }
  throw new Error(`${label} SSE ended without complete event`);
}

// HF Space STT (public openai/whisper Gradio Space): upload audio -> /predict
// -> SSE -> transcript string. Keyless; optional HF token adds ZeroGPU quota.
async function sttHfSpace(buffer, mimeType, stt) {
  const base = String((stt && stt.apiUrl) || DEFAULT_HF_WHISPER_API_URL).replace(/\/$/, '');
  const auth = hfSpaceAuthHeaders();
  const mime = mimeType || 'audio/ogg';
  const form = new FormData();
  form.append('files', new Blob([buffer], { type: mime }), 'voice.ogg');
  const upRes = await fetchWithTimeout(`${base}/gradio_api/upload`, { method: 'POST', headers: auth, body: form }, 45000);
  if (!upRes.ok) throw new Error(`HF STT upload failed: HTTP ${upRes.status}`);
  const upData = await upRes.json().catch(() => null);
  const uploaded = Array.isArray(upData) ? upData[0] : (upData && upData.path) || '';
  if (!uploaded) throw new Error('HF STT upload: no file path returned');
  const fileObj = { path: uploaded, meta: { _type: 'gradio.FileData' }, orig_name: 'voice.ogg', mime_type: mime };
  const callRes = await fetchWithTimeout(`${base}/gradio_api/call/predict`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...auth },
    body: JSON.stringify({ data: [fileObj, 'transcribe'] }),
  }, 30000);
  if (!callRes.ok) throw new Error(`HF STT submit failed: HTTP ${callRes.status}`);
  const callData = await callRes.json().catch(() => ({}));
  const eventId = callData && callData.event_id;
  if (!eventId) throw new Error('HF STT: no event_id returned');
  const data = await readGradioSseComplete(`${base}/gradio_api/call/predict/${eventId}`, 90000, 'HF STT');
  const text = Array.isArray(data) ? data[0] : (typeof data === 'string' ? data : '');
  if (typeof text !== 'string') throw new Error('HF STT: unexpected result');
  return text.trim();
}

async function transcribeVoiceBuffer(buffer, mimeType, vcfg, onColdStart, onProgress) {
  const stt = (vcfg && vcfg.stt) ? vcfg.stt : resolveVoiceConfig().stt;
  if (!stt) throw new Error('STT provider not configured');
  const kaggleStt = async () => {
    const slug = (vcfg && vcfg.kaggleSlug) || kaggleSlugSetting();
    const dataset = (vcfg && vcfg.kaggleDataset) || kaggleDatasetSetting();
    const opts = { mime: mimeType, language: stt.language, onColdStart, onProgress };
    if (slug) opts.slug = slug;
    if (dataset) opts.dataset = dataset;
    return (await voiceStt(buffer, 'voice.ogg', opts)).text;
  };
  switch (stt.provider) {
    case 'openai': return sttOpenai(buffer, mimeType, stt);
    case 'groq': return sttGroq(buffer, mimeType, stt);
    case 'elevenlabs': return sttElevenlabs(buffer, mimeType, stt);
    case 'deepgram': return sttDeepgram(buffer, mimeType, stt);
    case 'hf': {
      const t0 = Date.now();
      try {
        const text = await sttHfSpace(buffer, mimeType, stt);
        log(`voice STT: hf whisper space ok (${Date.now() - t0}ms, ${text.length} chars)`);
        return text;
      } catch (e) {
        logErr(`HF Space STT failed after ${Date.now() - t0}ms; falling back to Kaggle:`, e.message);
        const t1 = Date.now();
        const text = await kaggleStt();
        log(`voice STT: kaggle fallback ok (${Date.now() - t1}ms, ${text.length} chars)`);
        return text;
      }
    }
    case 'kaggle': {
      const t0 = Date.now();
      const text = await kaggleStt();
      log(`voice STT: kaggle ok (${Date.now() - t0}ms, ${text.length} chars)`);
      return text;
    }
    default: throw new Error(`Unknown STT provider: ${stt.provider}`);
  }
}

async function downloadVoiceFile(fileId) {
  const file = await tg('getFile', { file_id: fileId });
  if (!file || !file.file_path) throw new Error('getFile returned no path');
  // The download URL embeds the bot token — never log it.
  const url = `https://api.telegram.org/file/bot${TOKEN}/${file.file_path}`;
  const res = await fetchWithTimeout(url, { method: 'GET' }, 60000);
  if (!res.ok) throw new Error(`voice download failed: HTTP ${res.status}`);
  const ab = await res.arrayBuffer();
  return Buffer.from(ab);
}

async function handleVoiceMessage(chatId, msg) {
  const vcfg = resolveVoiceConfig();
  if (!vcfg.enabled) {
    await safeSend(chatId, '🎙 Voice messages are disabled.');
    return;
  }
  const voice = msg.voice || (msg.audio && /^audio\//i.test(String(msg.audio.mime_type || '')) ? msg.audio : null);
  if (!voice) {
    await safeSend(chatId, '🎙 I could not read that voice message.');
    return;
  }
  if (Number(voice.file_size || 0) > MAX_VOICE_BYTES) {
    await safeSend(chatId, '❌ Voice file too large (over 20 MB).');
    return;
  }
  if (!vcfg.stt) {
    await safeSend(chatId, '🎙 Voice transcription is not configured. Add a STT provider (openai/groq/elevenlabs/deepgram) and API key to config or env.');
    return;
  }
  try { await tg('sendChatAction', { chat_id: chatId, action: 'record_voice' }); } catch {}
  let buffer;
  try { buffer = await downloadVoiceFile(voice.file_id); } catch (e) {
    logErr('voice download failed:', e.message);
    await safeSend(chatId, '❌ Failed to download voice message.');
    return;
  }
  let transcript;
  const coldSlug = vcfg.kaggleSlug || '';
  try {
    transcript = await transcribeVoiceBuffer(buffer, voice.mime_type || 'audio/ogg', vcfg, async () => {
      await startColdStartView(chatId, { kind: 'cold', slug: coldSlug });
    }, (ev) => updateColdStartView(chatId, ev));
    await finishColdStartView(chatId, true);
  } catch (e) {
    logErr('voice transcription failed:', e.message);
    await finishColdStartView(chatId, false, e && e.message ? e.message : String(e));
    await safeSend(chatId, '❌ Voice transcription failed. Please try again later.');
    return;
  }
  if (!transcript) {
    await safeSend(chatId, '🎙 I could not transcribe anything from that voice message.');
    return;
  }
  if (!shouldAutoApprove(config)) {
    await safeSend(chatId, `🎙 Heard: ${truncate(transcript, 500)}`);
  }
  await enqueueMessage(chatId, transcript, { voiceOriginated: true });
}

// ---- TTS providers ----

function toSpeakable(text) {
  let s = String(text);
  s = s.replace(/```[\s\S]*?```/g, ' ');
  s = s.replace(/`([^`\n]+)`/g, (_, code) => (code.length <= 40 ? code : ' '));
  s = s.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
  s = s.replace(/https?:\/\/\S+/g, ' ');
  s = s.replace(/\*\*|__/g, '');
  s = s.replace(/\*|_/g, '');
  s = s.replace(/#{1,6}\s+/g, '');
  s = s.replace(/>\s+/g, '');
  s = s.replace(/\s+/g, ' ').trim();
  return s;
}

async function ttsOpenai(input, tts) {
  const url = (tts.apiUrl || 'https://api.openai.com/v1') + '/audio/speech';
  const body = { model: tts.model || 'gpt-4o-mini-tts', input, voice: tts.voice || 'alloy', response_format: 'mp3' };
  const res = await fetchWithTimeout(url, { method: 'POST', headers: { Authorization: `Bearer ${tts.apiKey}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, 60000);
  if (!res.ok) throw new Error(`OpenAI TTS failed: HTTP ${res.status}`);
  const ab = await res.arrayBuffer();
  return Buffer.from(ab);
}

async function ttsElevenlabs(input, tts) {
  const voiceId = tts.voice || '21m00Tcm4TlvDq8ikWAM';
  const url = `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}?output_format=mp3_44100_128`;
  const body = { text: input };
  const res = await fetchWithTimeout(url, { method: 'POST', headers: { 'xi-api-key': tts.apiKey, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, 60000);
  if (!res.ok) throw new Error(`ElevenLabs TTS failed: HTTP ${res.status}`);
  const ab = await res.arrayBuffer();
  return Buffer.from(ab);
}

async function ttsDeepgram(input, tts) {
  const url = `https://api.deepgram.com/v1/speak?model=${tts.model || 'aura-asteria-en'}`;
  const body = { text: input };
  const res = await fetchWithTimeout(url, { method: 'POST', headers: { Authorization: `Token ${tts.apiKey}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, 60000);
  if (!res.ok) throw new Error(`Deepgram TTS failed: HTTP ${res.status}`);
  const ab = await res.arrayBuffer();
  return Buffer.from(ab);
}

async function ttsKaggle(input, tts, onColdStart, slug, dataset) {
  const opts = {
    voice: tts.voice || '',
    speed: (tts.kokoro && tts.kokoro.speed) !== undefined ? tts.kokoro.speed : 1,
    lang: (tts.kokoro && tts.kokoro.lang) || 'en-us',
    format: 'ogg',
    onColdStart,
  };
  if (slug) opts.slug = slug;
  if (dataset) opts.dataset = dataset;
  const res = await voiceTts(input, opts);
  return { buffer: res.buffer, mime: res.mime, format: res.format };
}

// ---- Kokoro TTS (keyless, public HF Space) + WAV -> MP3 ----

let lameModule = null;
async function loadLame() {
  if (lameModule) return lameModule;
  lameModule = await import(pathToFileURL(LAME_JS_PATH).href);
  return lameModule;
}

function parseWav(buffer) {
  const len = buffer.length;
  if (len < 12 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Kokoro WAV parse: not a RIFF/WAVE file');
  }
  let channels = 0, sampleRate = 0, bitsPerSample = 0, dataOffset = -1, dataSize = 0;
  let off = 12;
  while (off + 8 <= len) {
    const id = buffer.toString('ascii', off, off + 4);
    const size = buffer.readUInt32LE(off + 4);
    const bodyStart = off + 8;
    if (id === 'fmt ' && bodyStart + size <= len) {
      const dv = new DataView(buffer.buffer, buffer.byteOffset + bodyStart, size);
      channels = dv.getUint16(2, true);
      sampleRate = dv.getUint32(4, true);
      bitsPerSample = dv.getUint16(14, true);
    } else if (id === 'data') {
      dataOffset = bodyStart;
      dataSize = size;
    }
    off = bodyStart + size + (size & 1); // chunk padding to even size
  }
  if (dataOffset < 0 || dataSize <= 0) throw new Error('Kokoro WAV parse: no data chunk');
  if (bitsPerSample !== 16) throw new Error(`Kokoro WAV parse: bitsPerSample ${bitsPerSample} not supported (need 16)`);
  return { channels, sampleRate, bitsPerSample, dataOffset, dataSize };
}

async function wavToMp3(wav) {
  const { channels, sampleRate, bitsPerSample, dataOffset, dataSize } = parseWav(wav);
  const Mp3Encoder = (await loadLame()).Mp3Encoder;
  // Use input sample rate if LAME supports it, else 44100 (no resample needed for Kokoro's 24000 Hz).
  let outRate = sampleRate;
  if (!MP3_SUPPORTED_RATES.includes(outRate)) outRate = 44100;
  const kbps = 64;
  const encoder = new Mp3Encoder(channels, outRate, kbps);
  const pcm = new Int16Array(dataSize / 2);
  for (let i = 0; i < pcm.length; i++) pcm[i] = wav.readInt16LE(dataOffset + i * 2);
  const frameSize = 1152;
  const parts = [];
  if (channels === 1) {
    for (let i = 0; i < pcm.length; i += frameSize) {
      const enc = encoder.encodeBuffer(pcm.subarray(i, i + frameSize));
      if (enc && enc.length) parts.push(Buffer.from(enc));
    }
  } else {
    const half = pcm.length / 2;
    const left = new Int16Array(half);
    const right = new Int16Array(half);
    for (let i = 0; i < half; i++) { left[i] = pcm[2 * i]; right[i] = pcm[2 * i + 1]; }
    for (let i = 0; i < half; i += frameSize) {
      const enc = encoder.encodeBuffer(left.subarray(i, i + frameSize), right.subarray(i, i + frameSize));
      if (enc && enc.length) parts.push(Buffer.from(enc));
    }
  }
  const tail = encoder.flush();
  if (tail && tail.length) parts.push(Buffer.from(tail));
  const mp3 = Buffer.concat(parts);
  if (mp3.length === 0) throw new Error('Kokoro WAV->MP3: encoder produced empty output');
  return mp3;
}

async function readKokoroSse(url, timeoutMs) {
  const res = await fetchWithTimeout(url, { method: 'GET' }, timeoutMs);
  if (!res.ok) throw new Error(`Kokoro TTS SSE failed: HTTP ${res.status}`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let curEvent = '';
  let curData = '';
  const release = () => { try { reader.releaseLock(); } catch {} };
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.startsWith('event:')) curEvent = line.slice(6).trim();
        else if (line.startsWith('data:')) curData = line.slice(5).trim();
        else if (line === '') {
          if (curEvent === 'complete') return extractKokoroAudioUrl(curData);
          if (curEvent === 'error') throw new Error(`Kokoro TTS error: ${curData}`);
          curEvent = ''; curData = '';
        }
      }
    }
  } finally {
    release();
  }
  throw new Error('Kokoro TTS: stream ended without complete event');
}

function extractKokoroAudioUrl(data) {
  let arr = data;
  try { arr = JSON.parse(String(data)); } catch { arr = data; }
  if (Array.isArray(arr)) {
    if (arr[0] && arr[0].url) return String(arr[0].url);
    if (arr[0] && typeof arr[0] === 'string') return String(arr[0]);
  }
  if (arr && typeof arr === 'object' && arr.url) return String(arr.url);
  if (typeof arr === 'string' && arr.startsWith('http')) return arr;
  throw new Error('Kokoro TTS: no audio url in complete event');
}

function resolveKokoroAudioUrl(base, url) {
  if (/^https?:\/\//i.test(url)) return url;
  const b = String(base).replace(/\/$/, '');
  const u = String(url);
  return b + (u.startsWith('/') ? u : '/' + u);
}

async function ttsKokoro(input, tts) {
  const k = (tts && tts.kokoro) || {};
  const base = String(tts.apiUrl || k.apiUrl || DEFAULT_KOKORO_API_URL).replace(/\/$/, '');
  const voice = String(tts.voice || k.voice || KOKORO_DEFAULT_VOICE).trim();
  const lang = String(k.lang || KOKORO_DEFAULT_LANG).trim();
  let speed = Number(k.speed || KOKORO_DEFAULT_SPEED);
  if (!Number.isFinite(speed) || speed < 0.5) speed = 0.5;
  if (speed > 2) speed = 2;

  const text = String(input).trim();
  if (!text) throw new Error('Kokoro TTS: empty text');
  if (text.length > KOKORO_CHAR_LIMIT) throw new Error(`Kokoro TTS: text exceeds ${KOKORO_CHAR_LIMIT} char limit`);

  // 1. submit -> event_id
  const postRes = await fetchWithTimeout(`${base}/gradio_api/call/generate_first`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ data: [text, voice, speed, false, lang] }),
  }, 30000);
  if (!postRes.ok) throw new Error(`Kokoro TTS submit failed: HTTP ${postRes.status}`);
  const postData = await postRes.json().catch(() => ({}));
  const eventId = postData && postData.event_id;
  if (!eventId) throw new Error('Kokoro TTS: no event_id returned');

  // 2. SSE stream until complete -> audio url
  const audioUrl = resolveKokoroAudioUrl(base, await readKokoroSse(`${base}/gradio_api/call/generate_first/${eventId}`, 120000));

  // 3. download WAV
  const wavRes = await fetchWithTimeout(audioUrl, { method: 'GET' }, 60000);
  if (!wavRes.ok) throw new Error(`Kokoro TTS download failed: HTTP ${wavRes.status}`);
  const wav = Buffer.from(await wavRes.arrayBuffer());

  // 4. WAV -> MP3
  return wavToMp3(wav);
}

async function synthesizeSpeech(input, tts, opts = {}) {
  if (!tts) throw new Error('TTS provider not configured');
  switch (tts.provider) {
    case 'openai': return ttsOpenai(input, tts);
    case 'elevenlabs': return ttsElevenlabs(input, tts);
    case 'deepgram': return ttsDeepgram(input, tts);
    case 'kaggle': return (await ttsKaggle(input, tts, opts.onColdStart, opts.slug, opts.dataset)).buffer;
    case 'kokoro': return ttsKokoro(input, tts);
    default: throw new Error(`Unknown TTS provider: ${tts.provider}`);
  }
}

async function sendVoiceNote(chatId, audioBuffer, opts = {}) {
  if (tgFloodRemainingMs() > 0) throw tgFloodError(Math.ceil(tgFloodRemainingMs() / 1000));
  const filename = opts.filename || 'reply.mp3';
  const mime = opts.mime || 'audio/mpeg';
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    const form = new FormData();
    form.append('chat_id', String(chatId));
    form.append('voice', new Blob([audioBuffer], { type: mime }), filename);
    const res = await fetchWithTimeout(`${API_BASE}/sendVoice`, { method: 'POST', body: form }, 60000);
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.ok) return data.result;
    if (data.error_code === 429) {
      const retryAfter = data.parameters && data.parameters.retry_after;
      noteTelegramFlood(retryAfter);
      const err = new Error(`sendVoice failed: ${data.description || `HTTP ${res.status}`}`);
      err.code = 429;
      err.retryAfter = retryAfter;
      lastErr = err;
      const waitMs = ((Number(retryAfter) || 1) * 1000) + 200;
      if (waitMs > TG_MAX_INLINE_RETRY_MS) throw err;
      await sleep(waitMs);
      continue;
    }
    throw new Error(`sendVoice failed: ${data.description || `HTTP ${res.status}`}`);
  }
  throw lastErr;
}

// Split speakable text into ordered voice-note chunks. Chunks are cut at
// sentence boundaries (preferred) or word boundaries, never mid-word. Each
// chunk targets ~VOICE_CHUNK_TARGET chars and never exceeds VOICE_CHUNK_MAX
// unless a single token is longer than that. The total text is capped at
// maxTotal (maxVoiceChars; default 12000) to cap very long replies.
function splitVoiceChunks(text, maxTotal) {
  const str = String(text ?? '');
  const cap = Number.isFinite(maxTotal) && maxTotal > 0 ? Math.min(str.length, maxTotal) : str.length;
  const sliced = str.slice(0, cap);
  const chunks = [];
  let start = 0;
  const len = sliced.length;
  while (start < len) {
    while (start < len && sliced[start] === ' ') start++;
    if (start >= len) break;
    // The rest fits in one chunk: emit it and stop (short texts are not split).
    if (len - start <= VOICE_CHUNK_MAX) {
      chunks.push(sliced.slice(start));
      break;
    }
    const end = start + VOICE_CHUNK_MAX; // < len
    let cut = -1;
    const scanFrom = start + Math.floor(VOICE_CHUNK_TARGET / 2);
    for (let i = Math.max(scanFrom, start); i < end; i++) {
      const ch = sliced[i];
      if (ch === '.' || ch === '!' || ch === '?') {
        if (sliced[i + 1] === ' ') { cut = i + 1; break; }
      }
    }
    if (cut <= start) {
      let lastSpace = -1;
      for (let i = end - 1; i > start; i--) {
        if (sliced[i] === ' ') { lastSpace = i; break; }
      }
      if (lastSpace > start) cut = lastSpace;
      else {
        // No break point within hardMax: take the rest of this token whole
        // (next space or end of text) rather than splitting mid-word.
        const nextSpace = sliced.indexOf(' ', end);
        cut = nextSpace === -1 ? len : nextSpace;
      }
    }
    chunks.push(sliced.slice(start, cut));
    start = cut;
  }
  return chunks.filter((c) => c.trim().length > 0);
}

// Return a TTS config for a specific chat, applying per-chat voiceName /
// voiceSpeed overrides (from /voice name | /voice speed) on top of the
// resolved config. The resolved config object is not mutated.
function ttsForChat(tts, cs) {
  if (!tts) return tts;
  const out = { ...tts, kokoro: tts.kokoro ? { ...tts.kokoro } : undefined };
  const voice = (cs && cs.voiceName) || tts.voice || '';
  if (voice) out.voice = voice;
  let speed = (cs && cs.voiceSpeed !== undefined) ? Number(cs.voiceSpeed) : (out.kokoro && out.kokoro.speed);
  if (out.kokoro && Number.isFinite(speed)) {
    speed = Math.min(2, Math.max(0.5, speed));
    out.kokoro.speed = speed;
  }
  return out;
}

async function handleVoiceReply(chatId, placeholderId, finalText) {
  const vcfg = resolveVoiceConfig();
  const cs = chatState(chatId);
  const run = runs.get(String(chatId));
  const chatOn = cs.voiceReplies !== undefined ? cs.voiceReplies : vcfg.replyWithVoice;
  const voiceOn = vcfg.enabled && chatOn && !!vcfg.tts;
  let speakable = toSpeakable(finalText);
  const truncated = speakable.length > vcfg.maxVoiceChars;
  if (truncated) speakable = speakable.slice(0, vcfg.maxVoiceChars);
  let voiceSent = false;
  let fullTextDelivered = false;
  // Cancellation signal owned by the run; /stop aborts it so remaining chunks
  // are skipped. When called without a run there is nothing to cancel.
  const abortSignal = run && run.voiceAbort ? run.voiceAbort.signal : undefined;
  const deliverFullText = async () => {
    if (fullTextDelivered) return;
    fullTextDelivered = true;
    try {
      await deliverResponse(chatId, placeholderId, finalText);
    } catch (e) {
      if (e && e.code === 429) queuePendingReply(chatId, finalText, placeholderId);
      else logErr('reply delivery failed:', e.message);
    }
  };
  let placeholderDeleted = false;
  if (voiceOn && speakable.length) {
    const chunks = splitVoiceChunks(speakable, vcfg.maxVoiceChars);
    const tts = ttsForChat(vcfg.tts, cs);
    const coldSlug = vcfg.kaggleSlug || '';
    const onColdStart = async () => { await startColdStartView(chatId, { kind: 'cold', slug: coldSlug }); };
    const onProgress = (ev) => updateColdStartView(chatId, ev);
    for (let i = 0; i < chunks.length; i++) {
      if (abortSignal && abortSignal.aborted) break;
      let audio = null;
      let viaKokoroFallback = false;
      let viaKaggleFallback = false;
      let chunkErr = null;
      const ttsT0 = Date.now();
      try {
        audio = await synthesizeSpeech(chunks[i], tts, { slug: vcfg.kaggleSlug, dataset: vcfg.kaggleDataset, onColdStart, onProgress });
        log(`voice TTS chunk ${i + 1}/${chunks.length}: ${tts.provider} ok (${Date.now() - ttsT0}ms, ${audio.length} bytes)`);
      } catch (e) {
        chunkErr = e;
        logErr(`voice chunk ${i + 1} failed:`, e.message);
        if (vcfg.tts.provider === 'kaggle' && vcfg.tts.kokoroFallback && !(abortSignal && abortSignal.aborted)) {
          try {
            const kokoroCfg = {
              provider: 'kokoro',
              apiKey: '',
              apiUrl: '',
              model: '',
              voice: tts.voice,
              kokoro: tts.kokoro,
            };
            audio = await ttsKokoro(chunks[i], kokoroCfg);
            viaKokoroFallback = true;
            log(`voice TTS chunk ${i + 1}/${chunks.length}: kokoro fallback ok (${Date.now() - ttsT0}ms, ${audio.length} bytes; Kaggle TTS failed, text sent to public Space)`);
          } catch (e2) {
            logErr(`voice chunk ${i + 1} Kokoro fallback failed:`, e2.message);
          }
        }
        if (!audio && vcfg.tts.provider === 'kokoro' && !(abortSignal && abortSignal.aborted)) {
          try {
            const kaggleCfg = { ...tts, provider: 'kaggle' };
            const res = await ttsKaggle(chunks[i], kaggleCfg, onColdStart, vcfg.kaggleSlug, vcfg.kaggleDataset);
            audio = res.buffer;
            viaKaggleFallback = true;
            log(`voice TTS chunk ${i + 1}/${chunks.length}: kaggle fallback ok (${Date.now() - ttsT0}ms, ${audio.length} bytes; Kokoro HF Space failed)`);
          } catch (e2) {
            logErr(`voice chunk ${i + 1} Kaggle fallback failed:`, e2.message);
          }
        }
        if (!audio) {
          await finishColdStartView(chatId, false, chunkErr && chunkErr.message ? chunkErr.message : String(chunkErr));
        }
      }
      if (abortSignal && abortSignal.aborted) break;
      if (audio) {
        try {
          const isKaggle = (vcfg.tts.provider === 'kaggle' && !viaKokoroFallback) || viaKaggleFallback;
          await sendVoiceNote(chatId, audio, isKaggle ? { filename: 'reply.ogg', mime: 'audio/ogg' } : undefined);
          voiceSent = true;
          await finishColdStartView(chatId, true);
          if (!placeholderDeleted && placeholderId) {
            try { await tg('deleteMessage', { chat_id: chatId, message_id: placeholderId }); } catch {}
            placeholderDeleted = true;
          }
        } catch (e) {
          logErr(`voice chunk ${i + 1} send failed:`, e.message);
          await deliverFullText();
          break;
        }
      } else {
        await deliverFullText();
        break;
      }
      if (i < chunks.length - 1) await sleep(0); // yield so a concurrent /stop can cancel remaining chunks
    }
  }
  const stopped = !!(abortSignal && abortSignal.aborted);
  if (stopped) {
    // /stop cancelled the remaining voice chunks: do not send fallback text.
    if (!voiceSent && placeholderId && !placeholderDeleted) {
      await editStatus(chatId, placeholderId, '⏹ Stopped.');
    }
    return;
  }
  if (!voiceSent || truncated || vcfg.replyTextAlso) {
    if (!fullTextDelivered) await deliverResponse(chatId, placeholderId, finalText);
  }
}

// ---------------------------------------------------------------------------
// OpenCode process handling
// ---------------------------------------------------------------------------

const runs = new Map(); // chatId string -> run object
const queues = new Map(); // chatId string -> string[]

function getQueue(chatId) {
  const key = String(chatId);
  let q = queues.get(key);
  if (!q) {
    q = [];
    queues.set(key, q);
  }
  return q;
}

// Detect an explicit request in a text message for a spoken reply (e.g.
// "Explain everything in voice", "Send me a voice note"). Plain status/fix
// messages that merely mention voice are not treated as voice-reply requests.
function wantsVoiceReply(text) {
  const s = String(text || '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (!s || s.length > 600) return false;
  if (/\b(?:not working|doesn't work|does not work|didn't work|failed|failure|broken|fix|debug|issue|problem|error|slow|taking .*?(?:min|time)|delayed|stuck|why)\b/.test(s)) return false;
  if (/\b(?:don't|do not|without|no)\b.{0,24}\bvoice\b/.test(s)) return false;
  if (/^how\b/.test(s) && /\b(?:send|make|use|configure|set up|enable)\b/.test(s)) return false;
  const explicitVoiceOutput = /\b(?:in|by)\s+voice\b|\bvoice\s+(?:note|message|reply|response|answer|audio)\b/.test(s);
  if (!explicitVoiceOutput) return false;
  return /\b(?:send|give|make|record|reply|respond|answer|explain|say|tell|read|want|need|like|please|ask|can you|could you|would you|let me hear)\b/.test(s);
}

function enqueueMessage(chatId, text, opts) {
  const key = String(chatId);
  const q = getQueue(key);
  q.push({ text, opts: opts || {} });
  if (runs.has(key)) {
    safeSend(key, `⏳ Still working — message queued (#${q.length}). Send /stop to cancel.`);
    return;
  }
  processQueue(key);
}

async function processQueue(chatId) {
  const key = String(chatId);
  const q = getQueue(key);
  while (q.length) {
    const item = q.shift();
    const text = typeof item === 'string' ? item : (item && item.text);
    const opts = typeof item === 'object' && item ? item.opts : {};
    try {
      await runPrompt(key, text, opts);
    } catch (e) {
      logErr('runPrompt failed:', e);
      await safeSend(key, `❌ Error: ${e.message}`);
    }
  }
}

function cleanAnsi(s) {
  return String(s).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

function truncate(s, n) {
  const str = String(s);
  return str.length > n ? `${str.slice(0, n)}…` : str;
}

function isPermissionSignal(ev) {
  if (!ev || typeof ev !== 'object') return false;
  if (typeof ev.type === 'string' && PERMISSION_EVENT_TYPE.test(ev.type)) return true;
  for (const obj of [ev.part, ev.state]) {
    if (!obj || typeof obj !== 'object') continue;
    const status = obj.status;
    if (typeof status === 'string' && PERMISSION_EVENT_TYPE.test(status)) return true;
    const st = obj.state;
    if (typeof st === 'string' && PERMISSION_EVENT_TYPE.test(st)) return true;
    // Text only signals when it indicates approval/permission is awaited or
    // required — an ordinary mention of the word must not trigger this.
    const text = obj.text;
    if (typeof text === 'string' && PERMISSION_TEXT_SIGNAL.test(text)) return true;
  }
  return false;
}

function handleEventLine(run, line) {
  let ev;
  try {
    ev = JSON.parse(line);
  } catch {
    run.raw = (run.raw + line + '\n').slice(-8000);
    return;
  }
  if (ev && typeof ev.sessionID === 'string' && ev.sessionID !== run.sessionId) {
    run.sessionId = ev.sessionID;
    const cs = chatState(run.chatId);
    cs.sessionId = ev.sessionID;
    saveState();
  }

  // Defensive permission/approval detection: surface a clear message instead
  // of a hang or generic/silent failure when OpenCode awaits approval or is
  // denied.
  if (isPermissionSignal(ev)) {
    run.permissionDenied = true;
    return;
  }

  if (ev && ev.type === 'error' && ev.error) {
    run.providerError = {
      type: String(ev.error.type || ''),
      message: String(ev.error.message || 'OpenCode model error'),
    };
    return;
  }

  if (!ev || !ev.part) return;

  // Step boundaries delimit per-step text collection: reset on step_start,
  // and only text from the final step (step_finish.reason === "stop") is
  // kept as the delivered answer; intermediate step text (e.g. reason
  // "tool-calls") is ignored.
  if (ev.type === 'step_start') {
    run.stepParts = new Map();
    return;
  }
  if (ev.type === 'step_finish') {
    const sp = run.stepParts || new Map();
    if (ev.part && typeof ev.part.reason === 'string' && ev.part.reason === 'stop') {
      run.finalParts = new Map(sp);
    }
    run.lastStepParts = new Map(sp);
    run.stepParts = null;
    return;
  }

  if (ev.type === 'text' && typeof ev.part.text === 'string') {
    const target = run.stepParts || run.parts;
    const id = ev.part.id || `text-${target.size}`;
    target.set(id, ev.part.text);
  } else if (ev.type === 'tool_use') {
    run.currentTool = ev.part.tool || 'tool';
  }
}

function runOpencodeApi(args, timeoutMs = 10000) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(OPENCODE_BIN, args, {
        cwd: HOME,
        env: { ...process.env, PATH: PATH_WITH_USR },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      resolve({ code: -1, stdout: '', stderr: '' });
      return;
    }
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
    }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', () => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

async function stopChat(chatId) {
  const key = String(chatId);
  const q = getQueue(key);
  q.length = 0;
  const run = runs.get(key);
  if (!run) return false;
  run.stopped = true;
  run.voiceAbort?.abort(); // cancel any in-flight voice-note chunking for this chat
  const sid = run.sessionId || chatState(key).sessionId;
  if (sid) {
    runOpencodeApi(['api', 'post', `/api/session/${sid}/interrupt`]).catch(() => {});
  }
  if (run.proc && run.proc.pid) {
    try { process.kill(-run.proc.pid, 'SIGTERM'); } catch {
      try { run.proc.kill('SIGTERM'); } catch {}
    }
    setTimeout(() => {
      if (run.proc && run.proc.exitCode === null) {
        try { process.kill(-run.proc.pid, 'SIGKILL'); } catch {}
      }
    }, 3000).unref?.();
  }
  return true;
}

// Warm up the Kaggle voice kernel before it is needed. Runs in the background
// (fire-and-forget) so the poll loop is never blocked. Restricted to allowed
// chats by handleUpdate before handleCommand is reached.
async function cmdWarm(chatId) {
  const key = String(chatId);
  const vcfg = resolveVoiceConfig();
  let h;
  try {
    h = await loadVoiceHelper();
  } catch (e) {
    await safeSend(key, `❌ Voice warm failed: ${e.message}`);
    return;
  }
  try {
    const hc = await h.voiceHealth();
    if (hc && hc.ok) {
      await safeSend(key, '🎙 Voice kernel already warm.');
      return;
    }
  } catch {}
  // Fire-and-forget: do not await, so polling is not blocked while the kernel
  // cold-starts (which can take several minutes). The live view shows stages.
  (async () => {
    const slug = vcfg.kaggleSlug || '';
    try {
      await h.ensureVoiceSession({
        onColdStart: async () => {
          await startColdStartView(key, { kind: 'cold', slug });
        },
        onProgress: (ev) => updateColdStartView(key, ev),
        slug: vcfg.kaggleSlug,
        dataset: vcfg.kaggleDataset,
      });
      await finishColdStartView(key, true);
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      const view = await finishColdStartView(key, false, `Voice warm failed: ${msg}`);
      if (!view) await safeSend(key, `❌ Voice warm failed: ${msg}`);
    }
  })();
}

function shouldAutoApprove(cfg = config) {
  return !!(cfg && cfg.autoApprove === true);
}

function autoApproveWarning() {
  if (!shouldAutoApprove(config)) return '';
  return '⚠️ WARNING: autoApprove is ON — OpenCode will run without human approval. Review this carefully.';
}

async function runPrompt(chatId, text, opts = {}) {
  const key = String(chatId);
  const cs = chatState(key);
  const voiceOriginated = opts.voiceOriginated === true;
  const promptText = opts.voiceRequestedByText
    ? `[Voice reply requested: the Telegram bot will synthesize your final plain-text answer into a voice note automatically. Answer in plain text and do not call kaggle-voice or Telegram APIs.]\n\n${text}`
    : text;

  let cwd = cs.cwd || DEFAULT_CWD;
  try {
    if (!fs.statSync(cwd).isDirectory()) cwd = HOME;
  } catch {
    cwd = HOME;
  }

  const run = {
    chatId: key,
    proc: null,
    stopped: false,
    voiceAbort: new AbortController(),
    spawnError: null,
    placeholderId: null,
    sessionId: cs.sessionId || null,
    parts: new Map(),
    stepParts: null,
    finalParts: null,
    lastStepParts: null,
    permissionDenied: false,
    raw: '',
    stderr: '',
    currentTool: null,
    startedAt: Date.now(),
    ticker: null,
    tickPromise: Promise.resolve(),
    finished: false,
    exitCode: null,
    voiceOriginated,
  };
  runs.set(key, run);

  try {
    try {
      const ph = await sendMessageWithRetry(key, '⏳ Working…');
      run.placeholderId = ph.message_id;
    } catch (e) {
      if (!e.floodGate) logErr('placeholder send failed:', e.message);
    }

    const tick = async () => {
      if (run.finished) return;
      try { await tg('sendChatAction', { chat_id: key, action: 'typing' }); } catch {}
      if (run.placeholderId) {
        const elapsed = Math.round((Date.now() - run.startedAt) / 1000);
        const label = run.currentTool ? ` · ${run.currentTool}` : '';
        try {
          await tg('editMessageText', {
            chat_id: key,
            message_id: run.placeholderId,
            text: `⏳ Working… ${elapsed}s${label}`,
            disable_web_page_preview: true,
          });
        } catch {}
      }
    };
    run.tickPromise = tick();
    run.ticker = setInterval(() => {
      if (run.finished) return;
      run.tickPromise = run.tickPromise.then(() => (run.finished ? null : tick())).catch(() => {});
    }, 4500);

    const args = ['run', '--format', 'json'];
    if (shouldAutoApprove(config)) args.push('--auto');
    if (cs.sessionId) {
      args.push('--session', cs.sessionId);
    } else {
      args.push('--title', 'Telegram');
    }
    const model = cs.model || config.model;
    if (model) args.push('--model', model);
    const agent = cs.agent || config.agent;
    if (agent) args.push('--agent', agent);
    args.push('--', promptText);

    let child;
    try {
      child = spawnChild(OPENCODE_BIN, args, {
        cwd,
        env: { ...process.env, PATH: PATH_WITH_USR },
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      run.spawnError = e;
      child = null;
    }

    if (child) {
      run.proc = child;
      let buf = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line) handleEventLine(run, line);
        }
        // A permission/approval request mid-stream means OpenCode will await
        // a human approval that this bot cannot grant — stop the process so
        // the run does not hang; the exit path surfaces the warning below.
        if (run.permissionDenied) {
          try { child.kill('SIGKILL'); } catch {}
        }
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (d) => {
        run.stderr = (run.stderr + d).slice(-8000);
        if (PERMISSION_STDERR.test(d)) run.permissionDenied = true;
      });

      const exitInfo = await new Promise((resolve) => {
        let done = false;
        const finish = (info) => {
          if (done) return;
          done = true;
          resolve(info);
        };
        child.on('error', (err) => {
          run.spawnError = err;
          finish({ code: -1 });
        });
        child.on('close', (code) => finish({ code: code ?? -1 }));
      });
      run.exitCode = exitInfo.code;
      if (buf.trim()) handleEventLine(run, buf.trim());
    }

    run.finished = true;
    if (run.ticker) clearInterval(run.ticker);
    try { await run.tickPromise; } catch {}

    // Final-answer only: text from the final step (step_finish.reason ===
    // "stop") is used as the answer; intermediate step text is ignored. If no
    // stop marker was seen, fall back to the last step's parts, else the
    // accumulated global parts.
    const finalParts = run.finalParts || run.lastStepParts || run.parts;
    const finalText = Array.from(finalParts.values()).join('\n\n').trim();

    // Defensive permission/approval handling: a JSON event indicating OpenCode
    // awaits approval/permission, or stderr mentioning permission/approval/
    // denied, surfaces a clear message instead of hanging or silently failing.
    if (run.permissionDenied) {
      const errText = cleanAnsi((run.stderr || '').trim());
      const tail = errText ? ` ${truncate(redact(errText), 1500)}` : '';
      await editStatus(
        key,
        run.placeholderId,
        `${PERMISSION_DENIED_MSG}${tail}`
      );
      return;
    }

    if (run.stopped) {
      await editStatus(key, run.placeholderId, '⏹ Stopped.');
      return;
    }

    if (finalText) {
      try {
        if (run.voiceOriginated) {
          await handleVoiceReply(key, run.placeholderId, finalText);
        } else {
          await deliverResponse(key, run.placeholderId, finalText);
        }
      } catch (e) {
        if (e && e.code === 429) queuePendingReply(key, finalText, run.placeholderId);
        else logErr('final reply delivery failed:', e.message);
      }
      return;
    }

    if (run.providerError) {
      const pe = run.providerError;
      const freeLimit = /free[-.]?limit/i.test(pe.type) || /free usage limit/i.test(pe.message);
      const hint = freeLimit
        ? '\n\nFree-model limit reached for this session. Send /new to start a fresh session, or /model to switch models.'
        : '';
      await editStatus(key, run.placeholderId, `❌ OpenCode error: ${truncate(redact(pe.message), 1500)}${hint}`);
      return;
    }

    if (run.spawnError) {
      await editStatus(key, run.placeholderId, `❌ Failed to start OpenCode: ${run.spawnError.message}`);
      return;
    }

    if (run.exitCode !== 0) {
      const errText = cleanAnsi((run.stderr || run.raw || '').trim());
      await editStatus(
        key,
        run.placeholderId,
        `❌ ${truncate(redact(errText || `OpenCode exited with code ${run.exitCode}`), 3000)}`
      );
      return;
    }

    await editStatus(key, run.placeholderId, '✅ Done (no text output).');
  } finally {
    run.finished = true;
    if (run.ticker) clearInterval(run.ticker);
    runs.delete(key);
  }
}

// ---------------------------------------------------------------------------
// OpenCode local service API (dashboard metrics + live steering)
// ---------------------------------------------------------------------------

const SERVICE_STATE_PATH = path.join(HOME, '.local/state/opencode/service.json');

function readServiceInfo() {
  try {
    const raw = JSON.parse(fs.readFileSync(SERVICE_STATE_PATH, 'utf8'));
    if (!raw || !raw.url || !raw.password) return null;
    return { url: String(raw.url).replace(/\/$/, ''), password: raw.password };
  } catch {
    return null;
  }
}

async function ocApi(method, apiPath, body, timeoutMs = 15000) {
  const svc = readServiceInfo();
  if (!svc) return { ok: false, status: 0, error: 'OpenCode service endpoint not found (~/.local/state/opencode/service.json)' };
  const headers = {
    Authorization: 'Basic ' + Buffer.from(`opencode:${svc.password}`).toString('base64'),
    Accept: 'application/json',
  };
  const opts = { method, headers, signal: AbortSignal.timeout(timeoutMs) };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  try {
    const res = await fetch(svc.url + apiPath, opts);
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    if (!res.ok) {
      const msg = (data && (data.message || data.error || data._tag)) || (typeof data === 'string' ? data.slice(0, 200) : '') || `HTTP ${res.status}`;
      return { ok: false, status: res.status, error: String(msg), data };
    }
    return { ok: true, status: res.status, data };
  } catch (e) {
    return { ok: false, status: 0, error: e.message || String(e), data: null };
  }
}

// Live per-session state built from OpenCode's SSE event stream.
const liveMetrics = new Map(); // sessionID -> metric object

function liveMetric(sessionID) {
  let m = liveMetrics.get(sessionID);
  if (!m) {
    m = {
      id: sessionID,
      status: 'idle',
      waiting: null,
      agent: null,
      model: null,
      stepStartedAt: null,
      firstTokenAt: null,
      streamedAt: null,
      tokens: null,
      finish: null,
      error: null,
      outcome: null,
      speedTps: null,
      speedAt: null,
      streamChars: 0,
      lastDeltaAt: null,
      currentTool: null,
      steerPending: 0,
      updatedAt: 0,
    };
    liveMetrics.set(sessionID, m);
  }
  return m;
}

function handleOcEvent(ev) {
  const type = ev && ev.type;
  const d = ev && ev.data;
  if (!type || !d || typeof d.sessionID !== 'string') return;
  const m = liveMetric(d.sessionID);
  const now = Date.now();

  if (type === 'session.execution.started') {
    m.status = 'running';
    m.waiting = null;
    m.outcome = null;
    m.error = null;
    m.stepStartedAt = null;
    m.firstTokenAt = null;
    m.streamedAt = null;
    m.streamChars = 0;
    m.currentTool = null;
  } else if (type === 'session.step.started') {
    m.status = 'running';
    m.waiting = 'model';
    m.stepStartedAt = typeof d.started === 'number' ? d.started : now;
    m.firstTokenAt = null;
    m.streamedAt = null;
    m.tokens = null;
    m.finish = null;
    m.streamChars = 0;
    m.lastDeltaAt = null;
    m.currentTool = null;
    if (d.agent) m.agent = d.agent;
    if (d.model) m.model = d.model;
  } else if (type === 'session.step.first-token') {
    m.firstTokenAt = now;
    if (m.waiting === 'model') m.waiting = null;
  } else if (type === 'session.step.streamed') {
    m.streamedAt = now;
  } else if (type === 'session.step.ended' || type === 'session.step.failed') {
    if (d.tokens) m.tokens = d.tokens;
    if (d.finish) m.finish = d.finish;
    if (d.error) m.error = d.error;
    const t = m.tokens || {};
    const gen = (Number(t.output) || 0) + (Number(t.reasoning) || 0);
    if (m.firstTokenAt && m.streamedAt && m.streamedAt > m.firstTokenAt && gen > 0) {
      m.speedTps = gen / ((m.streamedAt - m.firstTokenAt) / 1000);
      m.speedAt = now;
    }
    if (m.waiting === 'model') m.waiting = null;
  } else if (type === 'session.text.delta' || type === 'session.reasoning.delta') {
    m.waiting = null;
    m.streamChars += String(d.delta || '').length;
    m.lastDeltaAt = now;
    if (m.status !== 'running') m.status = 'running';
  } else if (type === 'session.tool.called') {
    m.waiting = 'tool';
    if (d.name) m.currentTool = d.name;
  } else if (type === 'session.tool.progress') {
    m.waiting = 'tool';
  } else if (type === 'session.tool.success' || type === 'session.tool.failed') {
    if (m.waiting === 'tool') m.waiting = 'model';
  } else if (type === 'session.permission.create') {
    m.waiting = 'permission';
  } else if (type === 'session.permission.reply') {
    if (m.waiting === 'permission') m.waiting = null;
  } else if (type === 'session.execution.succeeded' || type === 'session.execution.failed' || type === 'session.execution.interrupted') {
    m.status = 'completed';
    m.outcome = type.slice('session.execution.'.length);
    m.waiting = null;
    // Preserve speed/context/tokens: only status changes.
  } else if (type === 'session.inbox.enqueued') {
    if (d.item && d.item.delivery === 'steer') m.steerPending += 1;
  } else if (type === 'session.inbox.delivered' || type === 'session.inbox.cancelled') {
    if (m.steerPending > 0) m.steerPending -= 1;
  } else if (type === 'session.deleted') {
    liveMetrics.delete(d.sessionID);
    return;
  } else {
    return;
  }
  m.updatedAt = now;
}

async function eventStreamLoop() {
  let backoff = 1000;
  while (!shuttingDown) {
    const svc = readServiceInfo();
    if (!svc) {
      await sleep(5000);
      continue;
    }
    try {
      const res = await fetch(svc.url + '/api/event', {
        headers: {
          Authorization: 'Basic ' + Buffer.from(`opencode:${svc.password}`).toString('base64'),
          Accept: 'text/event-stream',
        },
      });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      backoff = 1000;
      log('opencode event stream connected');
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line.startsWith('data:')) {
            const payload = line.slice(5).trim();
            if (payload) {
              try { handleOcEvent(JSON.parse(payload)); } catch {}
            }
          }
        }
      }
    } catch (e) {
      if (!shuttingDown) log('event stream error:', e.message);
    }
    await sleep(backoff);
    backoff = Math.min(backoff * 2, 15000);
  }
}

let modelCatalogCache = null; // { at, limits: Map(providerID/id -> context) }

async function getModelLimits() {
  if (modelCatalogCache && Date.now() - modelCatalogCache.at < 300000) return modelCatalogCache.limits;
  const res = await ocApi('GET', '/api/model', undefined, 20000);
  const limits = new Map();
  const rows = res.ok && res.data && Array.isArray(res.data.data) ? res.data.data : [];
  for (const m of rows) {
    const ctx = m && m.limit && Number(m.limit.context);
    if (m && ctx > 0) limits.set(`${m.providerID}/${m.id}`, ctx);
  }
  if (limits.size) modelCatalogCache = { at: Date.now(), limits };
  return limits;
}

function modelLabel(model) {
  if (!model || !model.id) return 'N/A';
  return model.providerID ? `${model.providerID}/${model.id}` : String(model.id);
}

function fmtTokens(n) {
  if (!Number.isFinite(n)) return 'N/A';
  if (n >= 1000000) return `${(n / 1000000).toFixed(2)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(Math.round(n));
}

function fmtDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return 'N/A';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const r = s % 60;
  if (m < 60) return `${m}m ${r}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

// Fetch session messages (newest first) and derive metrics from the latest
// assistant message that carries token usage.
async function metricsFromApi(session) {
  const res = await ocApi('GET', `/api/session/${encodeURIComponent(session.id)}/message?limit=8`);
  const msgs = res.ok && res.data && Array.isArray(res.data.data) ? res.data.data : [];
  let last = null;
  for (const m of msgs) {
    if (m && m.type === 'assistant' && m.tokens) {
      last = m;
      break;
    }
  }
  const out = {
    model: (session && session.model) || (last && last.model) || null,
    agent: (session && session.agent) || (last && last.agent) || null,
    tokens: last ? last.tokens : null,
    speedTps: null,
    contextUsed: null,
    contextLimit: null,
    lastActivityAt: (session && session.time && (session.time.updated || session.time.idle)) || null,
    outcome: (session && session.outcome) || null,
    lastFinish: last ? last.finish : null,
  };
  if (last) {
    const t = last.tokens || {};
    const cache = t.cache || {};
    const gen = (Number(t.output) || 0) + (Number(t.reasoning) || 0);
    const tm = last.time || {};
    if (Number.isFinite(tm.firstToken) && Number.isFinite(tm.streamed) && tm.streamed > tm.firstToken && gen > 0) {
      out.speedTps = gen / ((tm.streamed - tm.firstToken) / 1000);
    }
    const used = (Number(t.input) || 0) + (Number(cache.read) || 0) + (Number(t.output) || 0) + (Number(t.reasoning) || 0);
    if (used > 0) out.contextUsed = used;
    if (tm.completed) out.lastActivityAt = Math.max(out.lastActivityAt || 0, tm.completed);
  }
  if (out.model) {
    const limits = await getModelLimits();
    const key = `${out.model.providerID}/${out.model.id}`;
    out.contextLimit = limits.get(key) || null;
  }
  return out;
}

async function collectFamily(mainId) {
  const family = [];
  if (!mainId) return family;
  const mainRes = await ocApi('GET', `/api/session/${encodeURIComponent(mainId)}`);
  if (mainRes.ok && mainRes.data && mainRes.data.data) family.push(mainRes.data.data);
  let frontier = [mainId];
  for (let depth = 0; depth < 2; depth++) {
    const next = [];
    for (const pid of frontier) {
      const ch = await ocApi('GET', `/api/session?parentID=${encodeURIComponent(pid)}&limit=50&order=desc`);
      const items = ch.ok && ch.data && Array.isArray(ch.data.data) ? ch.data.data : [];
      for (const s of items) {
        if (!family.some((x) => x.id === s.id)) family.push(s);
        next.push(s.id);
      }
    }
    if (!next.length) break;
    frontier = next;
  }
  return family;
}

function statusOf(session, live, activeMap, recentWindowMs = 15 * 60 * 1000) {
  const now = Date.now();
  const active = activeMap[session.id];
  const isLive = live && live.status === 'running' && (now - (live.updatedAt || 0)) < 10000;
  if (active || isLive) {
    if (live && (live.waiting === 'tool' || live.waiting === 'permission')) {
      return { key: 'waiting', icon: '🟡', label: live.waiting === 'tool' ? `waiting (tool${live.currentTool ? `: ${live.currentTool}` : ''})` : 'waiting (permission)' };
    }
    let extra = '';
    if (live && live.firstTokenAt && !live.streamedAt) extra = ' · streaming';
    else if (live && live.streamChars > 0 && !live.streamedAt) extra = ' · streaming';
    else if (live && live.waiting === 'model') extra = ' · waiting for model';
    return { key: 'running', icon: '🟢', label: `running${extra}` };
  }
  const updated = (session.time && (session.time.updated || session.time.idle)) || 0;
  if (updated && now - updated <= recentWindowMs) {
    const oc = session.outcome || 'succeeded';
    const icon = oc === 'failed' ? '❌' : oc === 'interrupted' ? '⏹' : '✅';
    return { key: 'completed', icon, label: `completed (${oc})` };
  }
  return { key: 'idle', icon: '⚪', label: 'idle' };
}

async function buildDashboard(chatId) {
  const key = String(chatId);
  const cs = chatState(key);
  const run = runs.get(key);
  const mainId = cs.sessionId || (run && run.sessionId) || null;
  const activeRes = await ocApi('GET', '/api/session/active');
  const activeMap = activeRes.ok && activeRes.data && activeRes.data.data && typeof activeRes.data.data === 'object' ? activeRes.data.data : {};
  const lines = [];
  const now = Date.now();
  lines.push(`📊 OpenCode Dashboard · ${new Date(now).toISOString().slice(11, 19)} UTC`);
  lines.push('');

  let anyActive = false; // set true only for an active/waiting session in this dashboard's family
  if (!mainId) {
    lines.push('Main: no Telegram session yet.');
    lines.push('Send a message to start one.');
    return { text: lines.join('\n'), anyActive };
  }

  const family = await collectFamily(mainId);
  const main = family.find((s) => s.id === mainId) || { id: mainId };
  const cutoff = now - 15 * 60 * 1000;
  const kids = family
    .filter((s) => s.id !== mainId)
    .filter((s) => {
      const upd = (s.time && (s.time.updated || s.time.idle)) || 0;
      return activeMap[s.id] || liveMetrics.get(s.id)?.status === 'running' || upd >= cutoff;
    })
    .sort((a, b) => ((b.time && b.time.updated) || 0) - ((a.time && a.time.updated) || 0));
  const shownKids = kids.slice(0, 8);

  const renderOne = async (session, isMain) => {
    const live = liveMetrics.get(session.id) || null;
    const info = await metricsFromApi(session);
    const st = statusOf(session, live, activeMap);
    if (st.key === 'running' || st.key === 'waiting') anyActive = true;
    const title = session.title ? truncate(String(session.title), 42) : (isMain ? 'Telegram' : session.id);
    const agent = info.agent || (live && live.agent) || 'build';
    const model = info.model || (live && live.model) || null;
    const speed = Number.isFinite(info.speedTps) ? `${info.speedTps.toFixed(1)} tok/s` : (live && Number.isFinite(live.speedTps) ? `${live.speedTps.toFixed(1)} tok/s` : 'N/A');
    let ctx = 'N/A';
    if (Number.isFinite(info.contextUsed) && Number.isFinite(info.contextLimit) && info.contextLimit > 0) {
      const pct = Math.round((info.contextUsed / info.contextLimit) * 100);
      ctx = `${fmtTokens(info.contextUsed)} / ${fmtTokens(info.contextLimit)} (${pct}%)`;
    } else if (Number.isFinite(info.contextUsed)) {
      ctx = `${fmtTokens(info.contextUsed)} / N/A`;
    }
    const startTs = (session.time && session.time.busy) || null;
    const elapsed = startTs && (st.key === 'running' || st.key === 'waiting') ? ` · ${fmtDuration(now - startTs)}` : '';
    const head = `${st.icon} ${isMain ? 'MAIN' : 'SUB'} · ${title}`;
    const l2 = `   ${agent} · ${modelLabel(model)}`;
    const l3 = `   speed ${speed} · ctx ${ctx}`;
    const l4 = `   ${st.label}${elapsed}`;
    return [head, l2, l3, l4].join('\n');
  };

  lines.push(await renderOne(main, true));
  if (!shownKids.length) {
    lines.push('');
    lines.push('No sub-agents active or recent.');
  } else {
    for (const s of shownKids) {
      lines.push('');
      lines.push(await renderOne(s, false));
    }
    if (kids.length > shownKids.length) {
      lines.push('');
      lines.push(`+${kids.length - shownKids.length} older sub-agent(s) hidden.`);
    }
  }
  lines.push('');
  lines.push('Refresh to update · values from OpenCode runtime');
  return { text: lines.join('\n'), anyActive };
}

const DASH_REFRESH_MS = Math.max(5000, Number(process.env.OPENCODE_TELEGRAM_DASH_REFRESH_MS) || 15000);
const DASH_MAX_TICKS = Math.max(1, Number(process.env.OPENCODE_TELEGRAM_DASH_MAX_TICKS) || 40);
const dashboards = new Map(); // chatId -> { messageId, timer, ticks, lastText }
const DASH_KEYBOARD = {
  inline_keyboard: [[
    { text: '🔄 Refresh', callback_data: 'dash:refresh' },
    { text: '✖ Close', callback_data: 'dash:close' },
  ]],
};

async function sendOrEditDashboard(chatId, existingMessageId = null) {
  const key = String(chatId);
  const dash = await buildDashboard(key);
  const prev = dashboards.get(key) || { ticks: 0 };
  let messageId = existingMessageId;
  if (messageId) {
    if (prev.lastText !== dash.text || prev.messageId !== messageId) {
      try {
        await tg('editMessageText', {
          chat_id: key,
          message_id: messageId,
          text: dash.text,
          disable_web_page_preview: true,
          reply_markup: DASH_KEYBOARD,
        });
      } catch (e) {
        if (!/message is not modified/i.test(e.description || '')) throw e;
      }
    }
  } else {
    const sent = await sendMessageWithRetry(key, dash.text, {
      disable_web_page_preview: true,
      reply_markup: DASH_KEYBOARD,
    });
    messageId = sent.message_id;
  }
  if (prev.timer) clearTimeout(prev.timer);
  const entry = { messageId, timer: null, ticks: prev.ticks + 1, lastText: dash.text };
  dashboards.set(key, entry);
  if (dash.anyActive && entry.ticks < DASH_MAX_TICKS) {
    entry.timer = setTimeout(() => {
      const cur = dashboards.get(key);
      if (!cur || cur.messageId !== messageId) return;
      sendOrEditDashboard(key, messageId).catch((e) => {
        if (e && e.code === 429) {
          log('dashboard auto-refresh paused:', e.message);
          stopDashboard(key);
          return;
        }
        logErr('dashboard auto-refresh:', e.message);
      });
    }, DASH_REFRESH_MS);
    entry.timer.unref?.();
  }
  return messageId;
}

function stopDashboard(chatId) {
  const key = String(chatId);
  const d = dashboards.get(key);
  if (d && d.timer) clearTimeout(d.timer);
  dashboards.delete(key);
}

// Deliver a user message into an already-running session using OpenCode's
// steer delivery mode. Returns true when a running run existed (handled here),
// false when no run is active (caller should start a normal run).
async function steerRunning(chatId, text) {
  const key = String(chatId);
  const run = runs.get(key);
  if (!run) return false;
  const sid = run.sessionId || chatState(key).sessionId;
  if (!sid) {
    await safeSend(key, '⚠️ Steer not delivered: the session ID is not ready yet. Message was NOT queued — please resend shortly.');
    return true;
  }
  const res = await ocApi('POST', `/api/session/${encodeURIComponent(sid)}/prompt`, { text, delivery: 'steer' }, 20000);
  if (res.ok) {
    const item = res.data && res.data.data ? res.data.data : null;
    const delivery = item && item.delivery ? item.delivery : 'steer';
    const id = item && item.id ? ` (${item.id})` : '';
    await safeSend(key, `➡️ Steer accepted${id} — delivery=${delivery}; will reach the running agent before its next model call. Session: ${sid}`);
  } else {
    await safeSend(
      key,
      `❌ Steer rejected (${res.status || 'no response'}): ${truncate(String(res.error || 'unknown error'), 300)}\nMessage was NOT queued and NOT sent to a new session.`
    );
  }
  return true;
}

// ---------------------------------------------------------------------------
// Commands and updates
// ---------------------------------------------------------------------------

let modelListCache = null; // { at: number, models: string[] }
function listAvailableModels({ maxAgeMs = 300000 } = {}) {
  if (modelListCache && Date.now() - modelListCache.at < maxAgeMs) {
    return Promise.resolve(modelListCache.models);
  }
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    const finish = (models) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (models) modelListCache = { at: Date.now(), models };
      resolve(models);
    };
    let child;
    try {
      child = spawn(OPENCODE_BIN, ['models'], {
        env: { ...process.env, PATH: PATH_WITH_USR },
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      resolve(null);
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      finish(null);
    }, 15000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', () => finish(null));
    child.on('close', () => {
      const models = out.split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => /^[^\s/]+\/\S+$/.test(l));
      finish(models.length ? models : null);
    });
  });
}

function resolveModelArg(arg, models) {
  const raw = String(arg || '').trim();
  if (!raw) return { ok: false, error: 'Model reference is empty. Use /model provider/model (or /model reset).' };
  const list = Array.isArray(models) ? models.filter(Boolean) : [];
  const lower = raw.toLowerCase();
  if (list.length) {
    const exact = list.find((m) => m.toLowerCase() === lower);
    if (exact) return { ok: true, model: exact };
    if (!raw.includes('/')) {
      const byId = list.filter((m) => m.slice(m.indexOf('/') + 1).toLowerCase() === lower);
      if (byId.length === 1) return { ok: true, model: byId[0] };
      if (byId.length > 1) return { ok: false, error: `Ambiguous model "${raw}". Matches: ${byId.join(', ')}` };
      const partial = list.filter((m) => m.toLowerCase().includes(lower));
      if (partial.length === 1) return { ok: true, model: partial[0] };
      if (partial.length > 1) return { ok: false, error: `Ambiguous model "${raw}". Matches: ${partial.slice(0, 8).join(', ')}` };
    }
    return { ok: false, error: `Unknown model "${raw}". Use /model provider/model (or /model reset).` };
  }
  if (/^[^\s/]+\/\S+$/.test(raw)) return { ok: true, model: raw };
  return { ok: false, error: `Invalid model reference "${raw}". Use /model provider/model (or /model reset).` };
}

async function handleCommand(chatId, command, arg) {
  const key = String(chatId);
  const cs = chatState(key);

  switch (command) {
    case 'start':
    case 'help':
      await safeSend(key, HELP_TEXT);
      return true;

    case 'new':
      if (runs.has(key)) {
        await safeSend(key, '⏳ A request is still running. Send /stop first, then /new.');
        return true;
      }
      cs.sessionId = null;
      saveState();
      await safeSend(key, '🆕 New session will start with your next message.');
      return true;

    case 'session':
      await safeSend(key, cs.sessionId ? `🆔 Session: ${cs.sessionId}` : '🆔 No session yet — send a message to start one.');
      return true;

    case 'status': {
      const busy = runs.has(key);
      const queued = getQueue(key).length;
      const model = cs.model || config.model || '(default)';
      const agent = cs.agent || config.agent || '(default)';
      const lines = [
        `📁 Directory: ${cs.cwd}`,
        `🤖 Model: ${model}`,
        `🧠 Agent: ${agent}`,
        `🆔 Session: ${cs.sessionId || '(none)'}`,
        `⚙️ Status: ${busy ? 'working' : 'idle'}${queued ? `, ${queued} queued` : ''}`,
      ];
      await safeSend(key, lines.join('\n'));
      return true;
    }

    case 'stop':
    case 'cancel': {
      const had = await stopChat(key);
      await safeSend(key, had ? '⏹ Stopping current request.' : 'Nothing is running.');
      return true;
    }

    case 'cd': {
      if (!arg) {
        await safeSend(key, `📁 Current directory: ${cs.cwd}`);
        return true;
      }
      if (runs.has(key)) {
        await safeSend(key, '⏳ A request is still running. Send /stop first, then /cd.');
        return true;
      }
      const expanded = arg.replace(/^~(?=$|\/)/, HOME);
      const target = path.resolve(cs.cwd || HOME, expanded);
      let st = null;
      try { st = fs.statSync(target); } catch {}
      if (!st || !st.isDirectory()) {
        await safeSend(key, `❌ Not a directory: ${target}`);
        return true;
      }
      cs.cwd = target;
      cs.sessionId = null;
      saveState();
      await safeSend(key, `📁 Directory set to:\n${target}\n🆕 A new session will start on your next message.`);
      return true;
    }

    case 'model': {
      if (!arg) {
        const current = cs.model || config.model || '(default)';
        await safeSend(key, `🤖 Model: ${current}\nUsage: /model provider/model\nReset: /model reset`);
        return true;
      }
      if (arg === 'reset' || arg === 'default') {
        cs.model = null;
        saveState();
        await safeSend(key, '🤖 Model reset to default.');
        return true;
      }
      const models = await listAvailableModels();
      const resolved = resolveModelArg(arg, models);
      if (!resolved.ok) {
        await safeSend(key, `❌ ${resolved.error}`);
        return true;
      }
      cs.model = resolved.model;
      saveState();
      const note = resolved.model !== arg ? ` (from "${arg}")` : '';
      await safeSend(key, `🤖 Model set to: ${resolved.model}${note}`);
      return true;
    }

    case 'dashboard': {
      if (tgFloodRemainingMs() > 0) {
        await safeSend(key, `⏳ Telegram rate limit active — try /dashboard again in ${Math.ceil(tgFloodRemainingMs() / 1000)}s.`);
        return true;
      }
      const messageId = await sendOrEditDashboard(key);
      const d = dashboards.get(key);
      if (d) d.messageId = messageId;
      return true;
    }

    case 'voice': {
      const vcfg = resolveVoiceConfig();
      const rawSub = (arg || '').trim();
      const spaceIdx = rawSub.indexOf(' ');
      const sub = spaceIdx === -1 ? rawSub.toLowerCase() : rawSub.slice(0, spaceIdx).toLowerCase();
      const rest = spaceIdx === -1 ? '' : rawSub.slice(spaceIdx + 1).trim();
      const cs = chatState(key);
      if (sub === 'on') {
        cs.voiceReplies = true;
        saveState();
        await safeSend(key, '🎙 Voice replies enabled.');
        return true;
      }
      if (sub === 'off') {
        cs.voiceReplies = false;
        saveState();
        await safeSend(key, '🎙 Voice replies disabled.');
        return true;
      }
      if (sub === 'name') {
        if (!rest) {
          await safeSend(key, '❌ Voice name is empty. Usage: /voice name <voice>.');
          return true;
        }
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(rest)) {
          await safeSend(key, '❌ Invalid voice name. Use letters, digits, _ and - (1-64 chars).');
          return true;
        }
        cs.voiceName = rest;
        saveState();
        await safeSend(key, `🎙 Voice set to: ${rest}`);
        return true;
      }
      if (sub === 'speed') {
        if (!rest) {
          await safeSend(key, '❌ Speed value is empty. Usage: /voice speed <0.5-2.0>.');
          return true;
        }
        const n = Number(rest);
        if (!Number.isFinite(n) || !/^-?\d+(\.\d+)?$/.test(rest)) {
          await safeSend(key, `❌ Invalid speed "${rest}". Use a number (clamped to 0.5-2.0).`);
          return true;
        }
        cs.voiceSpeed = Math.min(2, Math.max(0.5, n));
        saveState();
        await safeSend(key, `🎙 Speed set to: ${cs.voiceSpeed}`);
        return true;
      }
      const stt = vcfg.stt;
      const tts = vcfg.tts;
      const chatOn = cs.voiceReplies !== undefined ? cs.voiceReplies : vcfg.replyWithVoice;
      const voiceOn = vcfg.enabled && chatOn && !!tts;
      const defaultVoice = (tts && tts.voice) || '(default)';
      const defaultSpeed = (tts && tts.kokoro && Number.isFinite(tts.kokoro.speed)) ? tts.kokoro.speed : 1;
      let kernelStatus = 'Kernel: unknown';
      const activeView = getColdStartView(key);
      if (activeView) {
        const mode = activeView.kind === 'reconnect' ? 'reconnecting' : `cold-starting (${activeView.stage})`;
        kernelStatus = `Kernel: ${mode} · ${fmtColdElapsed(Date.now() - activeView.startedAt)} elapsed`;
      } else {
        try {
          const h = await loadVoiceHelper();
          const hc = await h.voiceHealth();
          kernelStatus = `Kernel: ${hc && hc.ok ? 'warm' : 'cold (cold-starts automatically on next voice use)'}`;
        } catch {}
      }
      const lines = [
        `🎙 Voice replies: ${voiceOn ? 'on' : 'off'}`,
        `Voice: ${cs.voiceName || defaultVoice}${cs.voiceName !== undefined ? ' (per-chat)' : ''}`,
        `Speed: ${cs.voiceSpeed !== undefined ? String(cs.voiceSpeed) : String(defaultSpeed)}${cs.voiceSpeed !== undefined ? ' (per-chat)' : ''}`,
        `STT: ${stt ? stt.provider + ' (configured)' : 'not configured'}`,
        `TTS: ${tts ? tts.provider + ' (configured)' : 'not configured'}`,
        `Max voice chars: ${vcfg.maxVoiceChars}`,
        `Send text too: ${vcfg.replyTextAlso ? 'yes' : 'no'}`,
        kernelStatus,
      ];
      await safeSend(key, lines.join('\n'));
      return true;
    }

    case 'warm': {
      await cmdWarm(key);
      return true;
    }

    default:
      return false;
  }
}

async function handleCallbackQuery(cq) {
  if (!cq || !cq.message || !cq.message.chat) return;
  const chatId = cq.message.chat.id;
  if (chatId === undefined || chatId === null || !ALLOWED.has(String(chatId))) return;
  const key = String(chatId);
  const data = String(cq.data || '');
  if (data === 'dash:refresh' && tgFloodRemainingMs() > 0) {
    try {
      await tg('answerCallbackQuery', {
        callback_query_id: cq.id,
        text: `Telegram rate limit active — try again in ${Math.ceil(tgFloodRemainingMs() / 1000)}s`,
        show_alert: true,
      });
    } catch {}
    return;
  }
  try { await tg('answerCallbackQuery', { callback_query_id: cq.id }); } catch {}
  if (data === 'dash:refresh') {
    const messageId = cq.message.message_id;
    try {
      await sendOrEditDashboard(key, messageId);
    } catch (e) {
      if (e && e.code === 429) {
        log('dashboard refresh paused:', e.message);
        return;
      }
      logErr('dashboard refresh:', e.message);
      await safeSend(key, `❌ Dashboard refresh failed: ${e.message}`);
    }
  } else if (data === 'dash:close') {
    stopDashboard(key);
    try {
      await tg('editMessageText', {
        chat_id: key,
        message_id: cq.message.message_id,
        text: '📊 Dashboard closed.',
        disable_web_page_preview: true,
      });
    } catch {}
  }
}

async function handleUpdate(update) {
  if (update && update.callback_query) {
    await handleCallbackQuery(update.callback_query);
    return;
  }
  const msg = update && update.message;
  if (!msg) return;
  const chatId = msg.chat && msg.chat.id;
  if (chatId === undefined || chatId === null) return;
  if (!ALLOWED.has(String(chatId))) {
    log(`ignored message from unauthorized chat ${chatId}`);
    return;
  }
  if (msg.from && msg.from.is_bot) return;

  const text = (msg.text || '').trim();
  if (!text) {
    if (msg.voice || (msg.audio && /^audio\//i.test(String(msg.audio.mime_type || '')))) {
      await handleVoiceMessage(chatId, msg);
      return;
    }
    if (msg.document || msg.photo || msg.video || msg.sticker) {
      await safeSend(chatId, 'Only text messages are supported right now.');
    }
    return;
  }

  if (text.startsWith('/')) {
    const m = text.match(/^\/([A-Za-z0-9_]+)(?:@\S+)?(?:\s+([\s\S]*))?$/);
    if (m) {
      const command = m[1].toLowerCase();
      const arg = (m[2] || '').trim();
      if (await handleCommand(chatId, command, arg)) return;
      await safeSend(chatId, `Unknown command /${command}. Send /help for available commands.`);
      return;
    }
  }

  if (runs.has(String(chatId))) {
    await steerRunning(chatId, text);
    return;
  }
  if (wantsVoiceReply(text)) {
    enqueueMessage(chatId, text, { voiceOriginated: true, voiceRequestedByText: true });
  } else {
    enqueueMessage(chatId, text);
  }
}

// ---------------------------------------------------------------------------
// Main loop
// ---------------------------------------------------------------------------

async function pollLoop() {
  let backoff = 1000;
  while (true) {
    try {
      const updates = await tg(
        'getUpdates',
        { offset: state.offset || undefined, timeout: 30, allowed_updates: ['message', 'callback_query'] },
        { timeoutMs: 45000 }
      );
      backoff = 1000;
      if (Array.isArray(updates) && updates.length) {
        for (const update of updates) {
          if (update.update_id >= (state.offset || 0)) state.offset = update.update_id + 1;
          handleUpdate(update).catch((e) => logErr('handleUpdate:', e));
        }
        saveState();
      }
    } catch (e) {
      if (e.abort) continue;
      logErr('poll error:', e.message);
      if (e.code === 409) {
        logErr('409 conflict: another process or webhook is polling this bot token. Waiting...');
      }
      await sleep(backoff);
      backoff = Math.min(backoff * 2, 30000);
    }
  }
}

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`received ${signal}, shutting down`);
  for (const run of runs.values()) {
    try {
      if (run.ticker) clearInterval(run.ticker);
      if (run.proc && run.proc.pid) process.kill(-run.proc.pid, 'SIGTERM');
    } catch {}
  }
  for (const key of Array.from(dashboards.keys())) stopDashboard(key);
  saveState();
  try {
    const pid = fs.readFileSync(PID_PATH, 'utf8').trim();
    if (pid === String(process.pid)) fs.unlinkSync(PID_PATH);
  } catch {}
  process.exit(0);
}

async function main() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  loadState();
  try { fs.writeFileSync(PID_PATH, String(process.pid), { mode: 0o600 }); } catch {}
  log(`starting opencode-telegram-bot (pid ${process.pid})`);

  let me = null;
  while (!me) {
    try {
      me = await tg('getMe');
      log(`bot connected: @${me.username}`);
    } catch (e) {
      logErr('getMe failed, retrying in 15s:', e.message);
      await sleep(15000);
    }
  }
  const autoWarn = autoApproveWarning();
  if (autoWarn) log(`WARNING: ${autoWarn}`);

  try { await tg('deleteWebhook', { drop_pending_updates: false }); } catch (e) { log('deleteWebhook:', e.message); }

  try {
    await tg('setMyCommands', {
      commands: [
        { command: 'help', description: 'Show help' },
        { command: 'new', description: 'Start a new session' },
        { command: 'stop', description: 'Stop the current request' },
        { command: 'status', description: 'Show current status' },
        { command: 'session', description: 'Show session ID' },
        { command: 'model', description: 'Show or set model' },
        { command: 'cd', description: 'Show or change working directory' },
        { command: 'voice', description: 'Voice replies settings' },
        { command: 'warm', description: 'Warm up the Kaggle voice kernel' },
        { command: 'dashboard', description: 'Live agents, speed and context' },
      ],
    });
  } catch (e) {
    log('setMyCommands:', e.message);
  }

  for (const id of ALLOWED) {
    try {
      const notice = '✅ OpenCode Telegram bot is online.' + (autoWarn ? '\n' + autoWarn : '');
      await tg('sendMessage', { chat_id: id, text: notice });
    } catch (e) {
      log(`online notice to ${id} failed: ${e.message}`);
    }
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (e) => logErr('unhandledRejection:', e));
  process.on('uncaughtException', (e) => logErr('uncaughtException:', e));

  schedulePendingDrain();
  eventStreamLoop().catch((e) => logErr('event stream loop:', e));
  await pollLoop();
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) main();

export {
  runPrompt,
  spawnChild,
  handleEventLine,
  handleUpdate,
  handleCommand,
  chatState,
  state,
  saveState,
  loadState,
  stopChat,
  runs,
  queues,
  enqueueMessage,
  config,
  ALLOWED,
  resolveVoiceConfig,
  listAvailableModels,
  resolveModelArg,
  transcribeVoiceBuffer,
  synthesizeSpeech,
  sendVoiceNote,
  handleVoiceMessage,
  handleVoiceReply,
  downloadVoiceFile,
  toSpeakable,
  wantsVoiceReply,
  shouldAutoApprove,
  autoApproveWarning,
  startColdStartView,
  updateColdStartView,
  finishColdStartView,
  getColdStartView,
  coldStartViewText,
  fmtColdElapsed,
  tgFloodRemainingMs,
  resetTelegramFloodGate,
  queuePendingReply,
  drainPendingReplies,
  TG_MAX_INLINE_RETRY_MS,
  ocApi,
  buildDashboard,
  sendOrEditDashboard,
  steerRunning,
  handleOcEvent,
  liveMetrics,
  eventStreamLoop,
  handleCallbackQuery,
};
