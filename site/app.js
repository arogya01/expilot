(() => {
  "use strict";
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const onView = (el, fn, opts = { threshold: 0.35 }) => {
    if (!el) return;
    new IntersectionObserver(([e], o) => { if (e.isIntersecting) { o.disconnect(); fn(); } }, opts).observe(el);
  };

  /* ================= split-flap engine ================= */
  const CHARS = " ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789%.,:/+-_<>()";
  const N = CHARS.length;
  const idx = (c) => CHARS.indexOf(c);

  function makeBoard(el) {
    if (!el) return null;
    if (el._board) return el._board;
    const len = parseInt(el.style.getPropertyValue("--len"), 10) || 8;
    const cells = [];
    el.setAttribute("role", el.getAttribute("role") || "img");
    for (let i = 0; i < len; i++) {
      const fl = document.createElement("span");
      fl.className = "fl";
      fl.setAttribute("aria-hidden", "true");
      fl.innerHTML = '<span class="t"><i> </i></span><span class="b"><i> </i></span><span class="lt"><i> </i></span><span class="lb"><i> </i></span>';
      const [t, b, lt, lb] = fl.children;
      el.appendChild(fl);
      cells.push({ t: t.firstChild, b: b.firstChild, lt, lb, ltI: lt.firstChild, lbI: lb.firstChild, ch: " ", target: " ", left: 0, running: false });
    }
    const setStatic = (c, ch) => { c.t.textContent = ch; c.b.textContent = ch; c.ch = ch; };
    const nextOf = (cur, target, left) => {
      const ci = idx(cur), ti = idx(target);
      if (ci < 0 || ti < 0) return target;
      const d = (ti - ci + N) % N;
      if (d === 0) return null;
      if (d > left) return CHARS[(ti - left + N) % N];
      return CHARS[(ci + 1) % N];
    };
    async function flip(c, next, dur) {
      const cur = c.ch;
      c.t.textContent = next; c.ltI.textContent = cur; c.lbI.textContent = next;
      c.lt.style.visibility = "visible"; c.lb.style.visibility = "visible";
      const a = c.lt.animate([{ transform: "rotateX(0deg)" }, { transform: "rotateX(-90deg)" }], { duration: dur * 0.5, easing: "cubic-bezier(.55,0,1,.45)", fill: "forwards" });
      await a.finished;
      const b = c.lb.animate([{ transform: "rotateX(90deg)" }, { transform: "rotateX(0deg)" }], { duration: dur * 0.5, easing: "cubic-bezier(0,.55,.45,1)", fill: "forwards" });
      await b.finished;
      c.b.textContent = next; c.ch = next;
      c.lt.style.visibility = "hidden"; c.lb.style.visibility = "hidden";
      a.cancel(); b.cancel();
    }
    async function run(c, o) {
      if (c.running) return;
      c.running = true;
      try {
        while (c.ch !== c.target) {
          const nxt = nextOf(c.ch, c.target, c.left);
          c.left--;
          if (reduced || o.instant || nxt == null || document.hidden) { setStatic(c, c.target); break; }
          await flip(c, nxt, o.speed);
        }
      } finally { c.running = false; }
    }
    const api = {
      el, len, text: "",
      set(text, o = {}) {
        o = { speed: 64, stagger: 26, maxFlips: 9, align: "left", ...o };
        let s = String(text).toUpperCase();
        s = o.align === "right" ? s.padStart(len).slice(-len) : s.padEnd(len).slice(0, len);
        if (s === api.text) return;
        api.text = s;
        el.setAttribute("aria-label", s.trim());
        cells.forEach((c, i) => {
          const ch = idx(s[i]) < 0 ? " " : s[i];
          if (c.target === ch && c.ch === ch) return;
          c.target = ch;
          c.left = o.maxFlips + Math.floor(Math.random() * 4);
          if (reduced || o.instant) return run(c, o);
          setTimeout(() => run(c, o), i * o.stagger);
        });
      },
    };
    el._board = api;
    return api;
  }
  const color = (b, cls) => { if (!b) return; b.el.classList.remove("is-y", "is-g", "is-r", "is-d"); if (cls) b.el.classList.add(cls); };

  /* ================= clock ================= */
  const clock = makeBoard($("[data-clock]"));
  const tickClock = () => {
    const d = new Date();
    clock?.set(`${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`, { maxFlips: 4, speed: 80 });
  };
  tickClock(); setInterval(tickClock, 10000);

  /* ================= nav state ================= */
  const links = $$(".nav-links a");
  const secObs = new IntersectionObserver((entries) => {
    entries.forEach((e) => {
      if (!e.isIntersecting) return;
      links.forEach((a) => a.classList.toggle("is-on", a.getAttribute("href") === `#${e.target.id}`));
    });
  }, { rootMargin: "-40% 0px -55% 0px" });
  $$("main > section").forEach((s) => secObs.observe(s));

  /* ================= reveal ================= */
  if (!reduced) {
    const rvObs = new IntersectionObserver((entries) => entries.forEach((e) => { if (e.isIntersecting) { e.target.classList.add("is-in"); rvObs.unobserve(e.target); } }), { threshold: 0.12, rootMargin: "0px 0px -6% 0px" });
    $$(".sec .sign, .sec-lede, .fail, .notice, .loop, .rules, .rules-grid > *, .lane, .audit, .pass, .qs, .real, .closer-side").forEach((el, i) => {
      el.classList.add("rv");
      el.style.transitionDelay = el.classList.contains("fail") || el.classList.contains("lane") ? `${(i % 4) * 90}ms` : "0ms";
      rvObs.observe(el);
    });
  }

  /* ================= copy ================= */
  $$("[data-copy]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const label = $("[data-copy-label]", btn);
      try {
        await navigator.clipboard.writeText(btn.dataset.copy);
        if (label) { label.textContent = "copied"; setTimeout(() => (label.textContent = "copy"), 1600); }
      } catch (e) { if (label) label.textContent = "select"; }
    });
  });

  /* ================= math ================= */
  function erf(x) {
    const s = Math.sign(x); x = Math.abs(x);
    const t = 1 / (1 + 0.3275911 * x);
    const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
    return s * y;
  }
  const Phi = (z) => 0.5 * (1 + erf(z / Math.SQRT2));
  function mulberry32(a) {
    return () => {
      a |= 0; a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const beta = (conv, n) => {
    const a = 1 + conv, b = 1 + n - conv;
    return { m: a / (a + b), v: (a * b) / ((a + b) ** 2 * (a + b + 1)) };
  };

  /* ================= hero: live decisions ================= */
  const SCENARIOS = {
    ship: { split: 0.5, pc: 0.20, pv: 0.26, rc: 0.05, rv: 0.044 },
    harm: { split: 0.5, pc: 0.20, pv: 0.26, rc: 0.05, rv: 0.09 },
    srm: { split: 0.565, pc: 0.20, pv: 0.25, rc: 0.05, rv: 0.044 },
  };
  const MIN = 1094, MAX = 2188, TOL = 0.05;
  const X0 = 0.10, X1 = 0.36, L = 40, R = 712, TOP = 30, BASE = 212;
  const xs = (x) => L + ((x - X0) / (X1 - X0)) * (R - L);

  const live = $("[data-live]");
  if (live) {
    const q = (s) => $(s, live);
    const el = {
      areaC: q('[data-area="c"]'), areaV: q('[data-area="v"]'), lineC: q('[data-line="c"]'), lineV: q('[data-line="v"]'),
      labC: q('[data-label="c"]'), labV: q('[data-label="v"]'),
      delta: q("[data-delta]"), deltaPath: q("[data-delta-path]"), deltaText: q("[data-delta-text]"),
      progress: q("[data-progress]"), chip: q('[data-v="decision"]'), why: q('[data-v="why"]'),
      awaiting: q("[data-awaiting]"), awaitKey: q("[data-await-key]"),
    };
    const B = {
      decision: makeBoard(el.chip),
      n: makeBoard(q('[data-r="n"]')), p: makeBoard(q('[data-r="p"]')), lift: makeBoard(q('[data-r="lift"]')),
      srm: makeBoard(q('[data-r="srm"]')), harm: makeBoard(q('[data-r="harm"]')),
    };

    let ax = `<line x1="${L}" x2="${R}" y1="${BASE}" y2="${BASE}"/>`;
    for (let t = 0.12; t <= 0.345; t += 0.04) {
      const x = xs(t).toFixed(1);
      ax += `<line class="grid" x1="${x}" x2="${x}" y1="${TOP - 14}" y2="${BASE}"/><line x1="${x}" x2="${x}" y1="${BASE}" y2="${BASE + 5}"/><text x="${x}" y="${BASE + 20}" text-anchor="middle">${Math.round(t * 100)}%</text>`;
    }
    ax += `<text class="axl" x="${R}" y="${BASE + 34}" text-anchor="end">completed-checkout rate · posterior</text>`;
    q("[data-axis]").innerHTML = ax;

    const pct = (x) => `${(x * 100).toFixed(1)}%`;
    const fmtP = (p) => (p < 0.001 ? "<0.001" : p.toFixed(3));
    const sgn = (x) => `${x >= 0 ? "+" : "-"}${Math.abs(x * 100).toFixed(0)}`;
    const VERDICT_COLOR = { KEEP_RUNNING: "is-y", SHIP: "is-g", ROLL_BACK: "is-r", INVALID: "is-r", INCONCLUSIVE: "is-d" };

    let state, rng, raf, key = "ship", hold, ymaxS = 0, lastStat = 0, seed = 7;

    function reset(k) {
      key = k || key;
      rng = mulberry32(11 + seed++ * 7919);
      state = { nc: 0, nv: 0, cc: 0, cv: 0, rc: 0, rv: 0, done: false };
      ymaxS = 0; lastStat = 0;
      el.awaiting.hidden = true;
      el.delta.setAttribute("opacity", "0");
      setVerdict("KEEP_RUNNING", "Collecting traffic. No decision before the minimum sample.");
    }
    function step(batch) {
      const s = SCENARIOS[key];
      for (let i = 0; i < batch; i++) {
        if (rng() < s.split) { state.nc++; if (rng() < s.pc) state.cc++; if (rng() < s.rc) state.rc++; }
        else { state.nv++; if (rng() < s.pv) state.cv++; if (rng() < s.rv) state.rv++; }
      }
    }
    function stats() {
      const { nc, nv, cc, cv, rc, rv } = state;
      const C = beta(cc, nc), V = beta(cv, nv);
      const n = nc + nv;
      const chi2 = n ? ((nc - nv) ** 2) / n : 0;
      const RC = beta(rc, nc), RV = beta(rv, nv);
      return {
        C, V, n, perArm: Math.min(nc, nv),
        pBeat: Phi((V.m - C.m) / Math.sqrt(C.v + V.v)),
        lift: (V.m - C.m) / C.m, liftSd: Math.sqrt(V.v + C.v) / C.m,
        srmP: 1 - erf(Math.sqrt(chi2 / 2)),
        pHarm: Phi((RV.m - RC.m * (1 + TOL)) / Math.sqrt(RV.v + (1 + TOL) ** 2 * RC.v)),
      };
    }
    function decide(st) {
      if (st.n >= 100 && st.srmP < 0.001) return ["INVALID", `Sample ratio mismatch (p ${fmtP(st.srmP)}). Traffic did not split 50/50, so shipping is blocked.`];
      if (st.perArm >= 50 && st.pHarm >= 0.95) return ["ROLL_BACK", `Refunds harmed beyond the 5% tolerance (P ${pct(st.pHarm)}). Rolled back while the primary metric is still winning.`];
      if (st.perArm < MIN) return ["KEEP_RUNNING", st.pBeat > 0.95 ? `Looks green at ${pct(st.pBeat)}, but below the minimum sample. Peeking guard on.` : "Collecting traffic. No decision before the minimum sample."];
      if (st.pBeat >= 0.995 || (st.perArm >= MAX && st.pBeat >= 0.95)) return ["SHIP", `Variant beats Control with P ${pct(st.pBeat)}; 99.5% was required before the maximum sample. No guardrail harm.`];
      if (st.perArm >= MAX) return ["INCONCLUSIVE", "Maximum sample reached with no winner. Keep Control."];
      return ["KEEP_RUNNING", `P(win) ${pct(st.pBeat)} is short of the 99.5% bar. Keep running.`];
    }
    function setVerdict(d, why) {
      if (el.chip.dataset.verdict !== d) el.chip.dataset.verdict = d;
      B.decision.set(d, { speed: 72, stagger: 34, maxFlips: 10 });
      if (el.why.textContent !== why) el.why.textContent = why;
    }
    function curve(mom, ymax) {
      const sd = Math.sqrt(mom.v);
      let d = "";
      for (let i = 0; i <= 160; i++) {
        const x = X0 + ((X1 - X0) * i) / 160;
        const pdf = Math.exp(-0.5 * ((x - mom.m) / sd) ** 2) / (sd * Math.sqrt(2 * Math.PI));
        d += `${i ? "L" : "M"}${xs(x).toFixed(1)},${(BASE - (pdf / ymax) * (BASE - TOP - 8)).toFixed(1)}`;
      }
      return d;
    }
    function statBoards(st, force) {
      const now = performance.now();
      if (!force && now - lastStat < 260) return;
      lastStat = now;
      const o = { speed: 46, stagger: 12, maxFlips: 3, align: "right" };
      const early = st.n < 60;
      B.n.set(`${state.nc}/${state.nv}`, o);
      B.p.set(early ? "-" : pct(st.pBeat), o);
      B.lift.set(early ? "-" : `${sgn(st.lift - 1.96 * st.liftSd)}/${sgn(st.lift + 1.96 * st.liftSd)}%`, o);
      B.srm.set(st.n < 100 ? "-" : fmtP(st.srmP), o);
      B.harm.set(st.perArm < 50 ? "-" : pct(st.pHarm), o);
      color(B.srm, st.n >= 100 && st.srmP < 0.001 ? "is-r" : null);
      color(B.harm, st.perArm >= 50 && st.pHarm >= 0.95 ? "is-r" : null);
      color(B.p, !early && st.pBeat >= 0.995 ? "is-g" : null);
    }
    function render(force) {
      const st = stats();
      const peak = (v) => 1 / (Math.sqrt(v) * Math.sqrt(2 * Math.PI));
      const pc = peak(st.C.v), pv = peak(st.V.v);
      const ymax = Math.max(pc, pv);
      ymaxS = ymaxS ? ymaxS + (ymax - ymaxS) * 0.12 : ymax;
      const dc = curve(st.C, ymaxS), dv = curve(st.V, ymaxS);
      el.lineC.setAttribute("d", dc); el.lineV.setAttribute("d", dv);
      el.areaC.setAttribute("d", `${dc}L${R},${BASE}L${L},${BASE}Z`);
      el.areaV.setAttribute("d", `${dv}L${R},${BASE}L${L},${BASE}Z`);
      const mc = xs(st.C.m), mv = xs(st.V.m);
      const yc = BASE - (pc / ymaxS) * (BASE - TOP - 8), yv = BASE - (pv / ymaxS) * (BASE - TOP - 8);
      el.labC.setAttribute("x", (mc - 12).toFixed(1)); el.labC.setAttribute("y", Math.max(TOP + 4, yc - 8).toFixed(1));
      el.labV.setAttribute("x", (mv + 12).toFixed(1)); el.labV.setAttribute("y", Math.max(TOP + 4, yv - 8).toFixed(1));
      statBoards(st, force);
      el.progress.style.width = `${Math.min(100, (st.perArm / MAX) * 100)}%`;
      const [d, why] = decide(st);
      setVerdict(d, why);
      return { d, st, mc, mv };
    }
    function annotate({ d, st, mc, mv }) {
      if (d !== "SHIP" && d !== "ROLL_BACK") return;
      const y = TOP - 8;
      el.deltaPath.setAttribute("d", `M${mc.toFixed(1)},${y + 8}V${y}H${mv.toFixed(1)}V${y + 8}`);
      el.deltaText.setAttribute("x", ((mc + mv) / 2).toFixed(1));
      el.deltaText.setAttribute("y", (y - 6).toFixed(1));
      el.deltaText.textContent = `Δ ${sgn(st.lift)}% relative`;
      el.delta.setAttribute("opacity", "1");
    }
    function finish(r) {
      state.done = true;
      statBoards(r.st, true);
      annotate(r);
      if (r.d === "SHIP" || r.d === "ROLL_BACK") {
        el.awaitKey.textContent = r.d === "SHIP" ? "complete_secure_checkout" : "control";
        el.awaiting.hidden = false;
      }
      if (!reduced) hold = setTimeout(() => { reset(); loop(); }, 8000);
    }
    function loop() {
      cancelAnimationFrame(raf);
      const tick = () => {
        if (state.done) return;
        step(state.nc + state.nv < 300 ? 4 : 8);
        const r = render();
        if (r.d !== "KEEP_RUNNING") return finish(r);
        raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);
    }
    function instant() {
      for (let guard = 0; guard < 2000 && !state.done; guard++) {
        step(9);
        const [d] = decide(stats());
        if (d !== "KEEP_RUNNING") finish(render(true));
      }
    }

    $$("[data-scenario]", live).forEach((b) => b.addEventListener("click", () => {
      $$("[data-scenario]", live).forEach((x) => x.setAttribute("aria-selected", String(x === b)));
      clearTimeout(hold);
      reset(b.dataset.scenario);
      reduced ? instant() : loop();
    }));

    let visible = true;
    new IntersectionObserver(([e]) => {
      const was = visible; visible = e.isIntersecting;
      if (!visible) cancelAnimationFrame(raf);
      else if (!was && state && !state.done && !reduced) loop();
    }).observe(live);

    reset("ship");
    statBoards(stats(), true);
    if (reduced) instant(); else setTimeout(loop, 1100);
  }

  const HYP = "Changing the checkout CTA from 'Buy now' to 'Complete secure checkout' increases completed checkouts without increasing refund requests";
  const P = '<span class="pr">$</span> ';
  const STEPS = [
    {
      title: "expilot plan",
      caption: "The LLM proposes; code computes the sample size; the plan is locked by hash.",
      lines: [
        `${P}<span class="cmdl">expilot plan "${HYP}" --repo demo/checkout-app</span>`,
        "",
        '<span class="hd">== Pre-registration checkout_cta_copy ==</span>',
        'Flag        checkout_cta_copy   control "Buy now"',
        'Variation   complete_secure_checkout "Complete secure checkout" at 50%',
        "Primary     Completed checkouts [checkout_completed] up; baseline 20.0%, MDE 25% relative",
        "Guardrail   Refund requests [refund_requested] down; tolerance 5.0% relative",
        'Sample      1094/arm planned <span class="ok">(computed, two-proportion-z, alpha 0.05, power 0.8)</span>; min 1094, max 2188 per arm',
        "Rules       SHIP at P>=0.95 at the max sample (P>=0.995 before it); ROLL_BACK at guardrail P(harm)>=0.95; INVALID at SRM p<0.001",
        'Locked      <span class="ok">sha256 a481068376d64ca90f1b75a4b0d44b912f7cdddf153f3b92a6ca934b46f03c11</span>',
        "Repo scan   9 files, tracked events: checkout_completed, express_checkout_opened, refund_requested",
      ],
    },
    {
      title: "expilot launch",
      caption: "Deterministic preflight, then Gate 1. Nothing is created until a human types the flag key.",
      lines: [
        `${P}<span class="cmdl">expilot launch checkout_cta_copy</span>`,
        '<span class="hd">== Preflight ==</span>',
        '<span class="ok">PASS</span>  warehouse_connection   warehouse connection 6001 (postgres) is connected',
        '<span class="ok">PASS</span>  sdk_version            @flagsmith/flagsmith 12.6.0, @flagsmith/nodejs 9.5.0',
        '<span class="warn">WARN</span>  events_url             src/flagsmith.ts:19: value is not statically resolvable; make sure it ends with /api/',
        '<span class="ok">PASS</span>  variation_keys_match   code uses: complete_secure_checkout',
        '<span class="ok">PASS</span>  metric_events_tracked  every primary and guardrail event has a trackEvent call',
        '<span class="ok">PASS</span>  primary_metric_first   "Completed checkouts" will be attached first and read back to confirm',
        "Preflight passed.",
        "",
        '<span class="gate">GATE 1</span> launching starts real traffic and creates 6 Flagsmith objects/actions.',
        '<span class="pr">›</span> <span class="typed" data-type="checkout_cta_copy"></span>',
        "  created feature checkout_cta_copy (id 1001)",
        "  created variation complete_secure_checkout (id 2001)",
        '  created primary metric "Completed checkouts" (id 3001)',
        '  created guardrail metric "Refund requests" (id 3002)',
        "  created experiment checkout_cta_copy (id 5001)",
        '  <span class="ok">started experiment (id 5001)</span>',
      ],
    },
    {
      title: "expilot simulate",
      caption: "Traffic through the real @flagsmith/nodejs SDK, every identity labelled simulated.",
      lines: [
        `${P}<span class="cmdl">expilot simulate checkout_cta_copy --users 3000 --effect "complete_secure_checkout:+30%"</span>`,
        "true effects configured: complete_secure_checkout@checkout_completed +30%",
        "",
        '<span class="hd">== Simulated traffic ==</span>',
        '<span class="warn">[SIMULATED]</span> every identity carries simulated=true',
        "identities 3000, seed 1, not exposed 0, 671ms, flushed true",
        "  complete_secure_checkout   exposed 1506   checkout_completed=405  refund_requested=83",
        "  control                    exposed 1494   checkout_completed=285  refund_requested=71",
      ],
    },
    {
      title: "expilot readout",
      caption: "Refresh, recompute from raw counts, check SRM and guardrails, cross-check, decide.",
      lines: [
        `${P}<span class="cmdl">expilot readout checkout_cta_copy</span>`,
        '<span class="warn">[SIMULATED DATA]</span> traffic came from the ExPilot simulator. It shows the workflow, not real users.',
        "",
        ' <span class="ok">DECISION: SHIP complete_secure_checkout</span>   <span class="dim">rule PRIMARY_WIN</span>',
        "  - beats control with probability 100.0% (required 99.5%: max sample not reached)",
        "  - Median relative lift is 40.9% (95% credible interval 23.4% to 61.1%).",
        "  - No guardrail shows harm beyond its tolerance.",
        "",
        "  arm                        identities   conv    rate   P(best)",
        "  control                          1494    285   19.1%     0.0%",
        "  complete_secure_checkout         1506    405   26.9%   100.0%",
        "",
        "Guardrail: Refund requests  P(harm beyond tolerance) 73.4%  (within the limit)",
        'SRM: chi2 0.05 (df 1), p=0.827 <span class="ok">ok</span>',
        'Cross-check vs Flagsmith: <span class="ok">agree</span>  [ExPilot 100.0% vs Flagsmith 100.0%]',
        '<span class="dim">(memo source: llm; numbers are grounded in the computed stats)</span>',
      ],
    },
    {
      title: "expilot close",
      caption: "Gate 2. Closing against the decision is refused; then a human types the variation.",
      lines: [
        `${P}<span class="cmdl">expilot close checkout_cta_copy control</span>`,
        '<span class="bad">error: Refused: choosing "control" contradicts the decision SHIP. ExPilot only closes against the decision with --override "&lt;reason&gt;" (the reason is logged).</span>',
        "",
        `${P}<span class="cmdl">expilot close checkout_cta_copy complete_secure_checkout</span>`,
        '<span class="hd">== Close dossier (Gate 2) ==</span>',
        "Decision: SHIP (rule PRIMARY_WIN) -> complete_secure_checkout",
        "Data label: SIMULATED traffic. Results demonstrate the workflow, not real users.",
        'You chose: complete_secure_checkout  (complete/ payload {"rollout_decision":"variant","rollout_variant":2001})',
        '<span class="ok">This matches the decision.</span>',
        "",
        '<span class="gate">GATE 2</span> this rolls the chosen variation out to everyone in Flagsmith and ends the experiment.',
        '<span class="pr">›</span> <span class="typed" data-type="complete_secure_checkout"></span>',
        '<span class="ok">Closed: rolled out complete_secure_checkout (decision SHIP).</span>',
      ],
    },
    {
      title: "cleanup and audit",
      caption: "A verified patch the human applies, then the hash chain verified end to end.",
      lines: [
        '<span class="hd">== Cleanup patch ==</span>',
        "  src/components/CheckoutButton.tsx: 1 call site(s) collapsed, 2 dead branch(es) removed, +3/-8",
        "  src/components/OrderSummary.tsx:   1 call site(s) collapsed, 1 dead branch(es) removed, +2/-13",
        "  src/server/checkout.ts:            1 call site(s) collapsed, 1 dead branch(es) removed, +2/-9",
        'git apply --check: <span class="ok">ok</span>; typecheck: <span class="ok">ok</span> (typecheck of patched copy: no new errors)',
        "",
        "ExPilot does NOT apply the patch. Run these yourself:",
        '<span class="dim">  $ git switch -c expilot/cleanup-checkout_cta_copy</span>',
        '<span class="dim">  $ git apply --directory=demo/checkout-app …/cleanup.patch</span>',
        "<span class=\"dim\">  $ git commit -m 'chore: remove checkout_cta_copy experiment (roll out complete_secure_checkout)'</span>",
        "<span class=\"dim\">  $ gh pr create --title 'chore: remove checkout_cta_copy experiment …'</span>",
        "",
        `${P}<span class="cmdl">expilot audit verify checkout_cta_copy</span>`,
        '<span class="ok">audit chain OK: 55 events, each hashed to the previous</span>',
      ],
    },
  ];

  /* ================= loop: departures + terminal ================= */
  const term = $("[data-term]");
  if (term) {
    const body = $("[data-term-body]", term), title = $("[data-term-title]", term), caption = $("[data-term-caption]", term), timer = $("[data-term-timer]", term);
    const tabs = $$("[data-step]");
    const deps = tabs.map((t) => makeBoard($("[data-dep]", t)));
    let cur = 0, auto = true, timers = [], inView = false, started = false;
    const clear = () => { timers.forEach(clearTimeout); timers = []; };

    function remarks(i) {
      deps.forEach((b, j) => {
        if (!b) return;
        const [txt, cls] = j < i ? ["DEPARTED", "is-d"] : j === i ? ["BOARDING", "is-y"] : ["SCHEDULED", null];
        color(b, cls);
        setTimeout(() => b.set(txt, { speed: 58, stagger: 22, maxFlips: 7 }), j * 70);
      });
    }
    function show(i, fromUser) {
      clear();
      cur = i;
      if (fromUser) auto = false;
      tabs.forEach((t) => t.setAttribute("aria-selected", String(+t.dataset.step === i)));
      remarks(i);
      const s = STEPS[i];
      title.textContent = s.title;
      caption.textContent = s.caption;
      body.innerHTML = "";
      let delay = 0;
      s.lines.forEach((html) => {
        const span = document.createElement("span");
        span.className = "line";
        span.innerHTML = html || "&nbsp;";
        const d = reduced ? 0 : delay;
        span.style.animationDelay = `${d}ms`;
        body.appendChild(span);
        const typed = span.querySelector("[data-type]");
        if (typed) {
          const text = typed.dataset.type;
          if (reduced) typed.textContent = text;
          else {
            for (let k = 1; k <= text.length; k++) timers.push(setTimeout(() => (typed.textContent = text.slice(0, k)), d + 350 + k * 60 + (k % 4 === 0 ? 40 : 0)));
            delay += 350 + text.length * 62 + 400;
          }
        }
        delay += html.startsWith(P) ? 240 : 60;
      });
      const total = Math.max(6500, delay + 3400);
      timer.classList.remove("is-run"); void timer.offsetWidth;
      if (auto && !reduced) {
        timer.style.setProperty("--dur", `${total}ms`);
        timer.classList.add("is-run");
        timers.push(setTimeout(() => { if (auto && inView) show((cur + 1) % STEPS.length); }, total));
      }
    }
    tabs.forEach((t) => {
      t.addEventListener("click", () => show(+t.dataset.step, true));
      t.addEventListener("keydown", (e) => {
        if (!["ArrowRight", "ArrowLeft", "ArrowDown", "ArrowUp"].includes(e.key)) return;
        e.preventDefault();
        const n = (cur + (e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : -1) + STEPS.length) % STEPS.length;
        show(n, true); tabs[n].focus();
      });
    });
    new IntersectionObserver(([e]) => {
      inView = e.isIntersecting;
      if (inView && !started) { started = true; show(0); }
      else if (inView && auto && timers.length === 0) show(cur);
      else if (!inView) clear();
    }, { threshold: 0.25 }).observe(term);
  }

  /* ================= why: failure boards ================= */
  $$("[data-fail]").forEach((card) => {
    const b = makeBoard($("[data-flip]", card));
    onView(card, () => {
      color(b, "is-r");
      b.set(card.dataset.from, { speed: 60, maxFlips: 8 });
      setTimeout(() => { color(b, "is-g"); b.set(card.dataset.to, { speed: 66, maxFlips: 10 }); card.classList.add("is-fixed"); }, reduced ? 0 : 2300);
    }, { threshold: 0.6 });
  });

  /* ================= rules ================= */
  const RULE_COLOR = { INVALID: "is-r", ROLL_BACK: "is-r", KEEP_RUNNING: "is-y", SHIP: "is-g", INCONCLUSIVE: "is-d" };
  const rulesEl = $("[data-rules]");
  onView(rulesEl, () => {
    $$("[data-rule]", rulesEl).forEach((el, i) => {
      const b = makeBoard(el);
      color(b, RULE_COLOR[el.dataset.rule]);
      setTimeout(() => b.set(el.dataset.rule, { speed: 60, stagger: 24, maxFlips: 8 }), reduced ? 0 : i * 260);
    });
  }, { threshold: 0.3 });

  $$("[data-leds]").forEach((el) => { for (let i = 0; i < 20; i++) el.appendChild(document.createElement("i")); });
  onView($("[data-calib]"), () => {
    $$("[data-leds]").forEach((el) => {
      const n = +el.dataset.leds;
      $$("i", el).forEach((led, i) => { if (i < n) setTimeout(() => led.classList.add("on"), reduced ? 0 : 200 + i * 70); });
    });
  }, { threshold: 0.5 });

  /* ================= closer ================= */
  const closer = $("[data-closer]");
  onView(closer, () => {
    $$("[data-line]", closer).forEach((el, i) => {
      const b = makeBoard(el);
      if (i === 3) color(b, "is-y");
      setTimeout(() => b.set(el.dataset.line, { speed: 66, stagger: 30, maxFlips: 12 }), reduced ? 0 : i * 420);
    });
  }, { threshold: 0.4 });
  $$("[data-line]", closer || document.createElement("div")).forEach((el) => makeBoard(el));

  /* ================= audit chain ================= */
  const chainEl = $("[data-chain]");
  const tailEl = $("[data-chain-tail]");
  const HEAD = [
    { seq: 0, type: "prereg.drafted", actor: "agent", prev: "00000000", hash: "c3cbcd3a" },
    { seq: 1, type: "llm.call", actor: "agent", prev: "c3cbcd3a", hash: "2136d791" },
    { seq: 2, type: "prereg.locked", actor: "system", prev: "2136d791", hash: "b3d5f7ba" },
    { seq: 3, type: "flagsmith.call", actor: "system", prev: "b3d5f7ba", hash: "d8c23a6d" },
    { gap: "entries 4 to 48: Gate 1 approval, Flagsmith calls, simulated traffic, readouts" },
  ];
  const TAIL = [
    { seq: 49, type: "approval.granted", actor: "human", prev: "13c4f102", hash: "570ca3c5" },
    { seq: 53, type: "experiment.closed", actor: "system", prev: "e0e2493c", hash: "44dc5e87" },
    { seq: 54, type: "cleanup.generated", actor: "system", prev: "44dc5e87", hash: "f05e5454" },
  ];
  function row(e, isNew) {
    const li = document.createElement("li");
    if (e.gap) { li.className = "is-gap"; li.innerHTML = `<span class="i">⋮</span><span class="ev">${e.gap}</span><span></span>`; return li; }
    if (isNew) li.className = "is-new";
    const actor = e.actor === "human" ? `<span class="actor-human">human</span>` : `<span class="dim">${e.actor}</span>`;
    li.innerHTML = `<span class="i">${e.seq}</span><span class="ev">${e.type} <span class="dim">·</span> ${actor}</span><span class="h">${e.prev} → <b>${e.hash}</b></span>`;
    return li;
  }
  if (chainEl) HEAD.forEach((e) => chainEl.appendChild(row(e)));

  /* ================= gate 2 ================= */
  const dossier = $("[data-dossier]");
  if (dossier) {
    const input = $("#gateInput"), msg = $("[data-gate-msg]"), diff = $("[data-diff]");
    let shipped = false;
    const say = (text, tone) => { msg.textContent = text; msg.className = `gate-msg is-${tone}`; };
    const shake = () => { dossier.classList.remove("is-shake"); void dossier.offsetWidth; dossier.classList.add("is-shake"); };
    function submit() {
      if (shipped) return;
      const v = input.value.trim();
      if (!v) { say("Type the variation key. A gate needs the exact text.", "warn"); input.focus(); return; }
      if (v === "control") {
        say('error: Refused: choosing "control" contradicts the decision SHIP. ExPilot only closes against the decision with --override "<reason>" (the reason is logged).', "bad");
        return shake();
      }
      if (v === "complete_secure_checkout") {
        shipped = true;
        input.readOnly = true;
        say("Closed: rolled out complete_secure_checkout (decision SHIP). Three entries appended to the Audit Record.", "good");
        dossier.classList.add("is-shipped");
        setTimeout(() => { diff.hidden = false; }, 500);
        if (tailEl) tailEl.innerHTML = "";
        TAIL.forEach((e, i) => setTimeout(() => {
          chainEl?.appendChild(row(e, true));
          tailEl?.appendChild(row(e, true));
        }, 500 + i * 320));
        return;
      }
      if (v.toLowerCase() === "complete_secure_checkout") { say("Close, but the text must match exactly. Gates are case-sensitive.", "warn"); return shake(); }
      say(`"${v}" is not a variation in this Experiment Plan. Choices: complete_secure_checkout, control.`, "bad");
      shake();
    }
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") submit(); });
    $("[data-gate-submit]").addEventListener("click", submit);
  }
})();
