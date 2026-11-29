#!/usr/bin/env python3
"""Helper for the shell scripts. Usage:
  plan.py ids <scenes>                  -> scene ids, one per line
  plan.py narration <scenes> <id>       -> narration text
  plan.py srt <scenes> <rawdir> <out>   -> writes SRT; target durations come from rawdir/<id>.json
"""
import json, sys, os, re, textwrap

def load(p): return json.load(open(p))

def ts(t):
    ms = int(round(t * 1000)); h, ms = divmod(ms, 3600000); m, ms = divmod(ms, 60000); s, ms = divmod(ms, 1000)
    return f"{h:02}:{m:02}:{s:02},{ms:03}"

cmd = sys.argv[1]
scenes = load(sys.argv[2])
if cmd == "ids":
    print("\n".join(s["id"] for s in scenes))
elif cmd == "narration":
    print(next(s for s in scenes if s["id"] == sys.argv[3]).get("narration", ""))
elif cmd == "srt":
    rawdir, out = sys.argv[3], sys.argv[4]
    t, n, lines, cuelist = 0.0, 1, [], []
    for s in scenes:
        meta = json.load(open(os.path.join(rawdir, s["id"] + ".json")))
        dur = meta["target"]
        text = " ".join(s.get("narration", "").split())
        # split into sentence-ish cues of <= 84 chars
        sents = re.split(r"(?<=[.!?])\s+", text) if text else []
        cues = []
        for sent in sents:
            if cues and len(cues[-1]) + len(sent) + 1 <= 84: cues[-1] += " " + sent
            else: cues.append(sent)
        voice = max(dur - 0.4, 0.5)
        total = sum(len(c) for c in cues) or 1
        cs = t
        for c in cues:
            d = voice * len(c) / total
            body = "\n".join(textwrap.wrap(c, 42))
            lines.append(f"{n}\n{ts(cs)} --> {ts(cs + d)}\n{body}\n")
            cuelist.append({"start": cs, "end": cs + d, "text": body})
            n += 1; cs += d
        t += dur
    open(out, "w").write("\n".join(lines))
    open(out.replace(".srt", ".cues.json"), "w").write(json.dumps(cuelist))
