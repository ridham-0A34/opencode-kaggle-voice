#!/usr/bin/env bash
# install.sh — portable installer for opencode-kaggle-voice (Termux/Linux).
# Copies repo files to host locations and sets safe modes. Does NOT run git,
# does NOT touch existing config/session state, and never prints secrets.
set -u

# --- resolve paths (repo-relative; no hard-coded host paths) ---
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

NO_BOT=0
if [ "${1:-}" = "--no-bot" ]; then
  NO_BOT=1
fi

HOME_DIR="${HOME:?HOME is not set}"
BIN_DIR="$HOME_DIR/.local/bin"
SHARE_DIR="$HOME_DIR/.local/share/opencode-kaggle-voice"
CONFIG_DIR="$HOME_DIR/.config/opencode"
SKILLS_DIR="$CONFIG_DIR/skills"

log() { printf '%s\n' "$*"; }
warn() { printf 'install.sh: %s\n' "$*" >&2; }

# --- verify required source files exist ---
for f in \
  bin/kaggle-voice \
  bin/kaggle-voice.mjs \
  bin/opencode-telegram \
  bin/opencode-telegram-bot.mjs \
  kernel_service.py \
  skills/kaggle-voice/SKILL.md \
  skills/telegram-voice/SKILL.md \
  skills/telegram-voice/scripts/lamejs.js \
  config/telegram-bot.example.json; do
  if [ ! -f "$REPO_DIR/$f" ]; then
    warn "missing source file: $f"
    exit 1
  fi
done

mkdir -p "$BIN_DIR" "$SHARE_DIR" "$CONFIG_DIR" "$SKILLS_DIR"

# --- bin helpers (755) ---
cp "$REPO_DIR/bin/kaggle-voice" "$BIN_DIR/kaggle-voice"
cp "$REPO_DIR/bin/kaggle-voice.mjs" "$BIN_DIR/kaggle-voice.mjs"
chmod 755 "$BIN_DIR/kaggle-voice" "$BIN_DIR/kaggle-voice.mjs"
log "installed $BIN_DIR/kaggle-voice"
log "installed $BIN_DIR/kaggle-voice.mjs"

# --- Kaggle kernel source (600) ---
cp "$REPO_DIR/kernel_service.py" "$SHARE_DIR/kernel_service.py"
chmod 600 "$SHARE_DIR/kernel_service.py"
log "installed $SHARE_DIR/kernel_service.py (mode 600)"

if [ "$NO_BOT" -eq 0 ]; then
  # --- Telegram bot binaries (755) ---
  cp "$REPO_DIR/bin/opencode-telegram" "$BIN_DIR/opencode-telegram"
  cp "$REPO_DIR/bin/opencode-telegram-bot.mjs" "$BIN_DIR/opencode-telegram-bot.mjs"
  chmod 755 "$BIN_DIR/opencode-telegram" "$BIN_DIR/opencode-telegram-bot.mjs"
  log "installed $BIN_DIR/opencode-telegram"
  log "installed $BIN_DIR/opencode-telegram-bot.mjs"

  # --- skills ---
  cp -r "$REPO_DIR/skills/kaggle-voice" "$SKILLS_DIR/kaggle-voice"
  cp -r "$REPO_DIR/skills/telegram-voice" "$SKILLS_DIR/telegram-voice"
  log "installed skills to $SKILLS_DIR"

  # --- config template: copy ONLY if missing (mode 600), never overwrite ---
  CONFIG_TARGET="$CONFIG_DIR/telegram-bot.json"
  if [ -f "$CONFIG_TARGET" ]; then
    log "config already present, not overwriting: $CONFIG_TARGET"
  else
    cp "$REPO_DIR/config/telegram-bot.example.json" "$CONFIG_TARGET"
    chmod 600 "$CONFIG_TARGET"
    log "installed config template (mode 600): $CONFIG_TARGET"
    warn "WARNING: fill in 'token' and 'allowedChats' in $CONFIG_TARGET before starting the bot."
  fi
else
  # kaggle-voice only: still install the kaggle-voice skill
  cp -r "$REPO_DIR/skills/kaggle-voice" "$SKILLS_DIR/kaggle-voice"
  log "installed skills/kaggle-voice to $SKILLS_DIR (--no-bot: bot files/config skipped)"
fi

# session.json is runtime state owned by kaggle-voice; never touched here.

log ""
log "Install complete."
log "Next steps:"
log "  1. If not done: fill token + allowedChats in ~/.config/opencode/telegram-bot.json (mode 600)."
log "  2. Ensure ~/.kaggle/access_token exists (mode 600) for the Kaggle kernel path."
log "  3. kaggle-voice start        # cold-start the private Kaggle voice kernel (~3-5 min)"
log "  4. kaggle-voice status       # verify voice API reachable"
log "  5. opencode-telegram start   # start the Telegram bot"
log "  6. In Telegram: /voice status, /voice on, then send a voice note."
