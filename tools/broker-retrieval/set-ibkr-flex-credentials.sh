#!/usr/bin/env bash
# Store the IBKR Flex Web Service token + Flex Query ID for DEV feasibility tests.
# - Input is NOT echoed and never appears in shell history or on a command line.
# - Written to $HOLDINGSHUB_CONFIG_DIR (default ~/.config/holdingshub-dev)/ibkr-flex.env (dir 700, file 600), outside Git.
# Run this yourself in a normal SSH terminal on LXC 223 (not through Claude).
set -euo pipefail
umask 077

DIR="${HOLDINGSHUB_CONFIG_DIR:-$HOME/.config/holdingshub-dev}"
case "$DIR" in /*) ;; *) echo "HOLDINGSHUB_CONFIG_DIR must be an absolute path." >&2; exit 2 ;; esac
FILE="$DIR/ibkr-flex.env"
mkdir -p "$DIR"
chmod 700 "$DIR"

if [[ -e "$FILE" ]]; then
  read -r -p "Credentials already exist. Replace them? [y/N] " ans
  [[ "$ans" == "y" || "$ans" == "Y" ]] || { echo "Unchanged."; exit 0; }
fi

read -r -s -p "IBKR Flex Web Service token (input hidden): " token; echo
read -r -s -p "Flex Query ID of the existing combined query (input hidden): " qid; echo

[[ "$token" =~ ^[A-Za-z0-9]{10,64}$ ]] || { echo "Token format looks wrong (expected 10-64 letters/digits). Nothing saved."; exit 1; }
[[ "$qid" =~ ^[0-9]{3,12}$ ]]          || { echo "Query ID format looks wrong (expected digits). Nothing saved."; exit 1; }

tmp="$(mktemp "$DIR/.ibkr-flex.XXXXXX")"
printf 'IBKR_FLEX_TOKEN=%s\nIBKR_FLEX_QUERY_ID=%s\n' "$token" "$qid" > "$tmp"
chmod 600 "$tmp"
mv -f "$tmp" "$FILE"
unset token qid
echo "Saved to $FILE (owner-only). Values not displayed."
