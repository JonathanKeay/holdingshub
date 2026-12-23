#!/usr/bin/env bash
# Installs (or removes) the HoldingsHub IBKR automation systemd USER units.
#   install.sh            DEV (refused on the production host holdingshub-prod)
#   install.sh --prod     production (refused on the DEV host holdingshub-dev): the same
#                         units plus drop-ins that set HOLDINGSHUB_CONFIG_DIR to
#                         ~/.config/holdingshub-prod and label the units (PROD)
#   install.sh --uninstall
# It never enables or starts a timer: enabling the schedule is a separate, approved step:
#   loginctl enable-linger "$USER"   (once, as root: jobs run while logged out)
#   systemctl --user enable --now holdingshub-ibkr-auto.timer holdingshub-ibkr-health.timer
# Only one environment may run the schedule: disable the DEV timers before enabling production's.
set -euo pipefail
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DST="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
UNITS=(holdingshub-ibkr-auto.service holdingshub-ibkr-auto.timer holdingshub-ibkr-health.service holdingshub-ibkr-health.timer holdingshub-ibkr-crash.service)
SERVICES=(holdingshub-ibkr-auto.service holdingshub-ibkr-health.service holdingshub-ibkr-crash.service)
HOST="$(hostname)"
remove_dropins() { for u in "${UNITS[@]}"; do rm -f "$DST/$u.d/environment.conf"; rmdir "$DST/$u.d" 2>/dev/null || true; done; }
case "${1:-}" in
  --uninstall)
    systemctl --user disable --now holdingshub-ibkr-auto.timer holdingshub-ibkr-health.timer 2>/dev/null || true
    remove_dropins
    for u in "${UNITS[@]}"; do rm -f "$DST/$u"; done
    systemctl --user daemon-reload
    echo "Removed the HoldingsHub IBKR automation units."
    exit 0 ;;
  --prod) ENVIRONMENT=PROD
    [[ "$HOST" == "holdingshub-dev" ]] && { echo "Refused: --prod on the DEV host ($HOST)." >&2; exit 2; } ;;
  "") ENVIRONMENT=DEV
    [[ "$HOST" == "holdingshub-prod" ]] && { echo "Refused: a DEV install on the production host ($HOST); use --prod." >&2; exit 2; } ;;
  *) echo "Usage: install.sh [--prod | --uninstall]" >&2; exit 2 ;;
esac
mkdir -p "$DST"
for u in "${UNITS[@]}"; do install -m 0644 "$SRC/$u" "$DST/$u"; done
remove_dropins
if [[ "$ENVIRONMENT" == "PROD" ]]; then
  for u in "${UNITS[@]}"; do
    mkdir -p "$DST/$u.d"
    desc="$(sed -n 's/^Description=\(.*\) (DEV)$/\1 (PROD)/p' "$SRC/$u")"
    {
      echo "[Unit]"; echo "Description=$desc"
      if [[ " ${SERVICES[*]} " == *" $u "* ]]; then echo "[Service]"; echo "Environment=HOLDINGSHUB_CONFIG_DIR=%h/.config/holdingshub-prod"; fi
    } > "$DST/$u.d/environment.conf"
    chmod 0644 "$DST/$u.d/environment.conf"
  done
fi
systemctl --user daemon-reload
systemd-analyze --user verify "${UNITS[@]/#/$DST/}"
echo "Installed for $ENVIRONMENT (not enabled): ${UNITS[*]}"
systemctl --user is-enabled holdingshub-ibkr-auto.timer holdingshub-ibkr-health.timer 2>/dev/null || true
