#!/usr/bin/env bash
# Builds out/expilot-demo.mp4, .srt and -captioned.mp4 from clips/raw + audio.
set -euo pipefail
cd "$(dirname "$0")"
FF=/opt/homebrew/bin/ffmpeg
SCENES="${SCENES:-scenes.json}"
[ -f "$SCENES" ] || { echo "missing $SCENES"; exit 1; }
mkdir -p out clips/seg
rm -f clips/seg/*.mp4
: > clips/seg/list.txt
for id in $(python3 plan.py ids "$SCENES"); do
  raw="clips/raw/$id.webm"; meta="clips/raw/$id.json"
  [ -f "$raw" ] || { echo "missing $raw (run npm run record)"; exit 1; }
  T=$(python3 -c "import json;print(json.load(open('$meta'))['target'])")
  OFF=$(python3 -c "import json;print(json.load(open('$meta'))['offset'])")
  FO=$(python3 -c "print(max($T-0.25,0))")
  if [ -f "audio/$id.mp3" ]; then AIN=(-i "audio/$id.mp3"); else AIN=(-f lavfi -t "$T" -i anullsrc=r=48000:cl=stereo); fi
  $FF -y -loglevel error -ss "$OFF" -i "$raw" "${AIN[@]}" -filter_complex \
    "[0:v]fps=30,scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2,tpad=stop_mode=clone:stop_duration=$T,trim=duration=$T,setpts=PTS-STARTPTS,setsar=1,format=yuv420p[v];[1:a]aresample=48000,aformat=channel_layouts=stereo,apad,atrim=0:$T,asetpts=PTS-STARTPTS,afade=t=in:d=0.25,afade=t=out:st=$FO:d=0.25[a]" \
    -map "[v]" -map "[a]" -t "$T" -r 30 -c:v libx264 -preset medium -crf 18 -pix_fmt yuv420p -c:a aac -ar 48000 -b:a 192k "clips/seg/$id.mp4"
  echo "file '$id.mp4'" >> clips/seg/list.txt
  echo "segment $id ${T}s"
done
$FF -y -loglevel error -f concat -safe 0 -i clips/seg/list.txt -c copy clips/seg/joined.mp4
if [ -f audio/bed.mp3 ]; then
  echo "mixing bed.mp3 at -24 dB"
  $FF -y -loglevel error -i clips/seg/joined.mp4 -stream_loop -1 -i audio/bed.mp3 -filter_complex \
    "[1:a]aresample=48000,aformat=channel_layouts=stereo,volume=-24dB[b];[0:a][b]amix=inputs=2:duration=first:normalize=0[a]" \
    -map 0:v -map "[a]" -c:v copy -c:a aac -ar 48000 -b:a 192k out/expilot-demo.mp4
else
  cp clips/seg/joined.mp4 out/expilot-demo.mp4
fi
python3 plan.py srt "$SCENES" clips/raw out/expilot-demo.srt
# This ffmpeg build has no libass/drawtext, so captions are rendered to PNGs with Chromium and overlaid.
npm run --silent captions
INS=(); CH=""; PREV="0:v"; i=0
while read -r st en; do
  INS+=(-i "$(printf "out/caps/cap-%04d.png" "$i")")
  n=$((i+1))
  CH="$CH[$PREV][$n:v]overlay=0:H-h-40:enable='between(t,$st,$en)'[o$n];"
  PREV="o$n"; i=$((i+1))
done < <(python3 -c "import json;[print(c['start'],c['end']) for c in json.load(open('out/expilot-demo.cues.json'))]")
CH="${CH%;}"
$FF -y -loglevel error -i out/expilot-demo.mp4 "${INS[@]}" -filter_complex "$CH" -map "[$PREV]" -map 0:a -c:v libx264 -preset medium -crf 18 -pix_fmt yuv420p -c:a copy out/expilot-demo-captioned.mp4
echo "out/expilot-demo.mp4 $(/opt/homebrew/bin/ffprobe -v error -show_entries format=duration -of csv=p=0 out/expilot-demo.mp4)s"
