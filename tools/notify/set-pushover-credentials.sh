#!/usr/bin/env bash
# Store the Pushover application token + user key for HoldingsHub automation notifications.
# - Input is NOT echoed and never appears in shell history or on a command line.
# - Written to $HOLDINGSHUB_CONFIG_DIR (default ~/.config/holdingshub-dev)/pushover.env (dir 700, file 600), outside Git.
# Run this yourself in a normal SSH terminal (not through Claude).
set -euo pipefail
umask 077

DIR="${HOLDINGSHUB_CONFIG_DIR:-$HOME/.config/holdingshub-dev}"
case "$DIR" in /*) ;; *) echo "HOLDINGSHUB_CONFIG_DIR must be an absolute path." >&2; exit 2 ;; esac
FILE="$DIR/pushover.env"
mkdir -p "$DIR"
chmod 700 "$DIR"

if [[ -e "$FILE" ]]; then
  read -r -p "Pushover credentials already exist. Replace them? [y/N] " ans
  [[ "$ans" == "y" || "$ans" == "Y" ]] || { echo "Unchanged."; exit 0; }
fi

read -r -s -p "Pushover application API token (input hidden): " token; echo
read -r -s -p "Pushover user key (input hidden): " user; echo

[[ "$token" =~ ^[A-Za-z0-9]{30}$ ]] || { echo "Application token format looks wrong (expected 30 letters/digits). Nothing saved."; exit 1; }
[[ "$user" =~ ^[A-Za-z0-9]{30}$ ]]  || { echo "User key format looks wrong (expected 30 letters/digits). Nothing saved."; exit 1; }
[[ "$token" != "$user" ]]           || { echo "Token and user key are identical; one of them is wrong. Nothing saved."; exit 1; }

tmp="$(mktemp "$DIR/.pushover.XXXXXX")"
printf 'PUSHOVER_APP_TOKEN=%s\nPUSHOVER_USER_KEY=%s\n' "$token" "$user" > "$tmp"
chmod 600 "$tmp"
mv -f "$tmp" "$FILE"
unset token user
echo "Saved to $FILE (owner-only). Values not displayed."
