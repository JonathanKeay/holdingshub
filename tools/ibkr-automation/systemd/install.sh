#!/usr/bin/env bash
# Installs (or removes) the HoldingsHub IBKR automation systemd USER units. DEV only.
# It never enables or starts a timer: enabling the schedule is a separate, approved step:
#   loginctl enable-linger "$USER"   (once, as root: jobs run while logged out)
#   systemctl --user enable --now holdingshub-ibkr-auto.timer holdingshub-ibkr-health.timer
# Usage: install.sh [--uninstall]
set -euo pipefail
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DST="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
UNITS=(holdingshub-ibkr-auto.service holdingshub-ibkr-auto.timer holdingshub-ibkr-health.service holdingshub-ibkr-health.timer holdingshub-ibkr-crash.service)
if [[ "${1:-}" == "--uninstall" ]]; then
  systemctl --user disable --now holdingshub-ibkr-auto.timer holdingshub-ibkr-health.timer 2>/dev/null || true
  for u in "${UNITS[@]}"; do rm -f "$DST/$u"; done
  systemctl --user daemon-reload
  echo "Removed the HoldingsHub IBKR automation units."
  exit 0
fi
mkdir -p "$DST"
for u in "${UNITS[@]}"; do install -m 0644 "$SRC/$u" "$DST/$u"; done
systemctl --user daemon-reload
systemd-analyze --user verify "${UNITS[@]/#/$DST/}"
echo "Installed (not enabled): ${UNITS[*]}"
systemctl --user is-enabled holdingshub-ibkr-auto.timer holdingshub-ibkr-health.timer 2>/dev/null || true
