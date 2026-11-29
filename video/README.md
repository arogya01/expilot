# ExPilot demo video pipeline

Run from `video/`. Page must be served on :4400 (`python3 -m http.server 4400 --directory ../site`).

1. `npm install && npx playwright install chromium` (once)
2. `npm run dry-audio` - placeholder voice via macOS `say` (skip once real `audio/<id>.mp3` from ElevenLabs exist)
3. `npm run record` - clips/raw/<id>.webm + <id>.json (flags: `-- --base-url URL --only id1,id2 --scenes path`)
4. `npm run assemble` - out/expilot-demo.mp4, .srt, expilot-demo-captioned.mp4

Optional: `audio/bed.mp3` is mixed under at -24 dB. Use `SCENES=scenes.fixture.json npm run assemble` for the fixture.
Re-record after real audio lands (durations depend on mp3 length). Captions are rendered via Chromium PNG overlays because this ffmpeg lacks libass/drawtext.
Actions: scroll{to}, scrollBy{px,ms}, click{sel}, type{sel,text,delayMs}, clear{sel}, wait{ms}; nested or flat `{do:...}` form.
