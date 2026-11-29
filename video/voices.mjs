import fs from "node:fs";
const key = (fs.readFileSync(new URL(".env", import.meta.url), "utf8").match(/ELEVENLABS_API_KEY\s*=\s*(\S+)/) || [])[1];
const h = { "xi-api-key": key };
const m = await (await fetch("https://api.elevenlabs.io/v1/models", { headers: h })).json();
console.log("MODELS", Array.isArray(m) ? m.map(x => x.model_id).join(" ") : JSON.stringify(m).slice(0, 200));
const r = await (await fetch("https://api.elevenlabs.io/v1/shared-voices?page_size=15&accent=indian&language=en&use_cases=narrative_story&sort=usage_character_count_1y", { headers: h })).json();
for (const v of r.voices || []) console.log(v.voice_id, v.public_owner_id, "|", v.name, "|", v.gender, v.age, v.accent, "|", (v.descriptive||"")+" "+(v.use_case||""), "| free:", v.free_users_allowed);
if (!r.voices) console.log(JSON.stringify(r).slice(0, 300));
