#!/usr/bin/env bash
# Store a Trading 212 API key + secret for ONE account (ISA or TRD) for DEV feasibility tests.
#   usage: bash set-t212-credentials.sh ISA     (then again with TRD)
# - Input is NOT echoed and never appears in shell history or on a command line.
# - Written to ~/.config/holdingshub-dev/t212-<acct>.env (dir 700, file 600), outside Git.
# Run this yourself in a normal SSH terminal on LXC 223 (not through Claude).
set -euo pipefail
umask 077

ACCT="${1:-}"
[[ "$ACCT" == "ISA" || "$ACCT" == "TRD" ]] || { echo "usage: $0 ISA|TRD"; exit 1; }

DIR="$HOME/.config/holdingshub-dev"
FILE="$DIR/t212-${ACCT,,}.env"
mkdir -p "$DIR"
chmod 700 "$DIR"

if [[ -e "$FILE" ]]; then
  read -r -p "$ACCT credentials already exist. Replace them? [y/N] " ans
  [[ "$ans" == "y" || "$ans" == "Y" ]] || { echo "Unchanged."; exit 0; }
fi

read -r -s -p "Trading 212 $ACCT API key (input hidden): " key; echo
read -r -s -p "Trading 212 $ACCT API secret (input hidden): " secret; echo

[[ "$key"    =~ ^[!-~]{10,256}$ ]] || { echo "API key looks wrong (empty, too short or contains spaces). Nothing saved."; exit 1; }
[[ "$secret" =~ ^[!-~]{10,256}$ ]] || { echo "API secret looks wrong (empty, too short or contains spaces). Nothing saved."; exit 1; }
[[ "$key" != "$secret" ]]          || { echo "Key and secret are identical - probably pasted twice. Nothing saved."; exit 1; }

tmp="$(mktemp "$DIR/.t212.XXXXXX")"
printf 'T212_API_KEY=%s\nT212_API_SECRET=%s\n' "$key" "$secret" > "$tmp"
chmod 600 "$tmp"
mv -f "$tmp" "$FILE"
unset key secret
echo "Saved $ACCT credentials to $FILE (owner-only). Values not displayed."
