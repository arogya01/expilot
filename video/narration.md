Total: 278 words, about 111 seconds at 150 wpm.

## 01-hook (#top)

Starting an experiment is easy. Deciding it honestly is the hard part. This is ExPilot, the experiment closer for Flagsmith. Watch the board. It keeps running until the rules say otherwise.

## 02-failures (#why)

Teams peek at the dashboard every day and ship the first green. In simulation, that inflates false ships to about fourteen percent. Lopsided traffic splits go unnoticed. The Guardrail gets glanced at, not enforced. And the losing flag lives in the code forever.

## 03-loop (#loop)

So ExPilot runs a loop. It writes an Experiment Plan and locks it with a hash. It launches, reads the results, and closes. Two steps sit behind an Approval Gate, where a human must type the exact words. The agent cannot approve itself.

## 04-rules (#rules)

The decision is code, not vibes. Rules are fixed before launch. Early peeking faces a stricter bar, cutting it to about five percent. A sample ratio check throws out a lopsided split. The model never decides. It writes the memo.

## 05-safety (#safety)

The model proposes. A human approves. The model never holds a write key. Every action lands in an Audit Record, each entry hashed to the one before it, so tampering is detected.

## 06-gate (#gate)

Try the gate. I type control. Refused. That contradicts the decision, ship. So I type the winning Variant instead. It ships, and a cleanup diff appears. ExPilot never applies it for you.

## 07-quickstart (#quickstart)

To try it, run npm run expilot, dash dash, demo. No accounts, no network after install. It runs on a Flagsmith simulator with simulated traffic, and the product says so. I also ran the full loop once on self-hosted Flagsmith, version two point two nine five point two.

## 08-closer (#closer)

Delete Flagsmith and ExPilot is useless. That is the point.

