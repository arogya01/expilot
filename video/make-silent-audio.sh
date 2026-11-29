#!/usr/bin/env bash
# Dry-run voiceover: macOS `say` -> audio/<id>.mp3 for every scene.
set -euo pipefail
cd "$(dirname "$0")"
SCENES="${SCENES:-scenes.json}"
[ -f "$SCENES" ] || { echo "missing $SCENES"; exit 1; }
mkdir -p audio
VOICE=Samantha
say -v "$VOICE" "" >/dev/null 2>&1 || VOICE=""
for id in $(python3 plan.py ids "$SCENES"); do
  python3 plan.py narration "$SCENES" "$id" > "audio/.$id.txt"
  tmp="audio/.$id.aiff"
  if [ -n "$VOICE" ]; then say -v "$VOICE" -f "audio/.$id.txt" -o "$tmp"; else say -f "audio/.$id.txt" -o "$tmp"; fi
  /opt/homebrew/bin/ffmpeg -y -loglevel error -i "$tmp" -ar 48000 -ac 1 -b:a 128k "audio/$id.mp3"
  rm -f "$tmp" "audio/.$id.txt"
  echo "audio/$id.mp3"
done
