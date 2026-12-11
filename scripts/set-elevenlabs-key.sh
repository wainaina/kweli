#!/bin/sh
# Ask for the ElevenLabs API key (input hidden) and, optionally, a voice ID; save them in .env
# as ELEVENLABS_API_KEY and ELEVENLABS_VOICE_ID.
cd "$(dirname "$0")/.." || exit 1
printf 'Paste your ElevenLabs API key (hidden), then press Enter: '
stty -echo 2>/dev/null
IFS= read -r KEY
stty echo 2>/dev/null
printf '\n'
KEY=$(printf '%s' "$KEY" | tr -d '[:space:]')
case "$KEY" in
  '') echo 'No key entered. Nothing changed.'; exit 1 ;;
  *[!A-Za-z0-9_-]*) echo 'That does not look like an ElevenLabs key (unexpected characters). Nothing changed.'; exit 1 ;;
esac
printf 'Voice ID from the Voice Library (visible; press Enter to keep the current or default voice): '
IFS= read -r VOICE
VOICE=$(printf '%s' "$VOICE" | tr -d '[:space:]')
case "$VOICE" in
  *[!A-Za-z0-9]*) echo 'That does not look like a voice ID (letters and digits only). Nothing changed.'; exit 1 ;;
esac
touch .env
if [ -n "$VOICE" ]; then
  grep -v -e '^ELEVENLABS_API_KEY=' -e '^ELEVENLABS_VOICE_ID=' .env > .env.tmp || true
  printf 'ELEVENLABS_API_KEY=%s\nELEVENLABS_VOICE_ID=%s\n' "$KEY" "$VOICE" >> .env.tmp
else
  grep -v '^ELEVENLABS_API_KEY=' .env > .env.tmp || true
  printf 'ELEVENLABS_API_KEY=%s\n' "$KEY" >> .env.tmp
fi
mv .env.tmp .env
chmod 600 .env
echo "Saved to .env (key ending ...$(printf '%s' "$KEY" | tail -c 4)${VOICE:+, voice $VOICE}). Tell Claude it's done."
