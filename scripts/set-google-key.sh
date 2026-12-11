#!/bin/sh
# Ask for the Google Maps browser key (input hidden) and save it as GOOGLE_MAPS_API_KEY in .env.
cd "$(dirname "$0")/.." || exit 1
printf 'Paste your Google Maps API key (hidden), then press Enter: '
stty -echo 2>/dev/null
IFS= read -r KEY
stty echo 2>/dev/null
printf '\n'
KEY=$(printf '%s' "$KEY" | tr -d '[:space:]')
case "$KEY" in
  '') echo 'No key entered. Nothing changed.'; exit 1 ;;
  *[!A-Za-z0-9_-]*) echo 'That does not look like a Google API key (unexpected characters). Nothing changed.'; exit 1 ;;
esac
touch .env
grep -v '^GOOGLE_MAPS_API_KEY=' .env > .env.tmp || true
printf 'GOOGLE_MAPS_API_KEY=%s\n' "$KEY" >> .env.tmp
mv .env.tmp .env
chmod 600 .env
echo "Saved to .env (key ending ...$(printf '%s' "$KEY" | tail -c 4)). Tell Claude it's done."
