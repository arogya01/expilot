Shipped my Flagsmith "Toggle Wars" entry: **ExPilot** 🚦

Flagsmith starts the experiment. ExPilot decides it.

- Locks the Experiment Plan by sha256; sample size is computed by code, not the model
- Bayesian readout with SRM and guardrail checks; the rules run in code, so the LLM never decides
- Two typed Approval Gates, so the agent can't approve itself
- Hash-chained Audit Record, plus a verified cleanup patch it never applies for you

Try Gate 2 on the site. Type `control` and watch it refuse: https://expilot.vercel.app
Demo video attached. Runs offline: `npm ci && npm run expilot -- demo`
