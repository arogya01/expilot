// Generates audio/<id>.mp3 per scene with ElevenLabs. Reads ELEVENLABS_API_KEY from video/.env.
import fs from "node:fs"; import path from "node:path"; import { fileURLToPath } from "node:url";
const here = path.dirname(fileURLToPath(import.meta.url));
const env = fs.existsSync(path.join(here, ".env")) ? fs.readFileSync(path.join(here, ".env"), "utf8") : "";
const key = (env.match(/ELEVENLABS_API_KEY\s*=\s*(\S+)/) || [])[1] || process.env.ELEVENLABS_API_KEY;
if (!key) { console.error("missing ELEVENLABS_API_KEY in video/.env"); process.exit(1); }
const VOICE = process.env.VOICE_ID || "CwhRBWXzGAHq8TQ4Fs17"; // Roger
const MODEL = process.env.MODEL_ID || "eleven_multilingual_v2";
let scenes = JSON.parse(fs.readFileSync(path.join(here, "scenes.json"), "utf8"));
fs.mkdirSync(path.join(here, "audio"), { recursive: true });
if (process.env.ONLY) scenes = scenes.filter((s) => process.env.ONLY.split(",").includes(s.id));
const OUT = process.env.OUT || "audio";
fs.mkdirSync(path.join(here, OUT), { recursive: true });
let prev = [];
for (const s of scenes) {
  const r = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${VOICE}?output_format=mp3_44100_128`, {
    method: "POST",
    headers: { "xi-api-key": key, "content-type": "application/json", accept: "audio/mpeg" },
    body: JSON.stringify({ text: s.narration, model_id: MODEL, previous_request_ids: prev.slice(-3), voice_settings: { stability: +(process.env.STAB||0.4), similarity_boost: 0.8, style: +(process.env.STYLE||0.3), use_speaker_boost: true } }),
  });
  if (!r.ok) { console.error(s.id, r.status, await r.text()); process.exit(1); }
  const rid = r.headers.get("request-id"); if (rid) prev.push(rid);
  fs.writeFileSync(path.join(here, OUT, `${s.id}.mp3`), Buffer.from(await r.arrayBuffer()));
  console.log("wrote", s.id);
}
