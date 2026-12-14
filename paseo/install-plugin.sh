#!/usr/bin/env bash
# Install or refresh the Paseo Tuned plugin from the dotfiles checkout.
# Safe to re-run; skips machines without a running local Paseo daemon so a
# client-only/work laptop never gains a local host or agent runtime.
set -euo pipefail

DOTFILES="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PLUGIN_DIR="$DOTFILES/paseo/tuned"
PLUGIN_ID="paseo-tuned"

chmod +x "$PLUGIN_DIR/bin/guard.mjs"

if ! command -v paseo >/dev/null 2>&1; then
  echo "  skip paseo not installed"
  exit 0
fi

status="$(paseo daemon status --json 2>/dev/null || true)"
if ! printf '%s' "$status" | grep -Fq '"localDaemon": "running"'; then
  echo "  skip local Paseo daemon not running (client-only machine)"
  exit 0
fi

if ! paseo daemon config get pluginsEnabled --json 2>/dev/null | grep -Fq '"value": true'; then
  paseo daemon config set pluginsEnabled true >/dev/null 2>&1
  paseo daemon reload >/dev/null 2>&1 || true
  echo "  ++  enabled Paseo plugins"
fi

plugins="$(paseo plugin ls --json 2>/dev/null || true)"
if printf '%s' "$plugins" | grep -Fq "\"id\": \"$PLUGIN_ID\""; then
  if printf '%s' "$plugins" | grep -Fq "\"path\": \"$PLUGIN_DIR\""; then
    paseo plugin reload "$PLUGIN_ID" >/dev/null
    echo "  ok  $PLUGIN_ID ($PLUGIN_DIR)"
  else
    paseo plugin remove "$PLUGIN_ID" >/dev/null
    paseo plugin install "$PLUGIN_DIR" >/dev/null
    echo "  ++  $PLUGIN_ID migrated to $PLUGIN_DIR"
  fi
else
  paseo plugin install "$PLUGIN_DIR" >/dev/null
  echo "  ++  $PLUGIN_ID installed from $PLUGIN_DIR"
fi
