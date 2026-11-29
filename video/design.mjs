import fs from "node:fs";
const key = (fs.readFileSync(new URL(".env", import.meta.url), "utf8").match(/ELEVENLABS_API_KEY\s*=\s*(\S+)/) || [])[1];
const h = { "xi-api-key": key, "content-type": "application/json" };
const desc = "A confident, warm Indian English male voice in his early thirties, a Bengaluru software engineer presenting a product demo. Natural, conversational pace, clear diction, light Indian accent, friendly and assured, studio quality.";
const text = "Starting an experiment is easy. Deciding it honestly is the hard part. This is ExPilot, the experiment closer for Flagsmith. Watch the board. It keeps running until the rules say otherwise.";
const r = await fetch("https://api.elevenlabs.io/v1/text-to-voice/design", { method: "POST", headers: h, body: JSON.stringify({ voice_description: desc, text, model_id: "eleven_multilingual_ttv_v2" }) });
const j = await r.json();
if (!r.ok) { console.log(r.status, JSON.stringify(j).slice(0, 300)); process.exit(1); }
fs.mkdirSync(new URL("audio-try/", import.meta.url), { recursive: true });
j.previews.forEach((p, i) => { fs.writeFileSync(new URL(`audio-try/design-${i}.mp3`, import.meta.url), Buffer.from(p.audio_base_64, "base64")); console.log(i, p.generated_voice_id, p.duration_secs); });
fs.writeFileSync(new URL("audio-try/design.json", import.meta.url), JSON.stringify(j.previews.map(p => p.generated_voice_id)));
