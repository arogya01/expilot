import { Badge, Card } from "../components/ui.js";
import { formatTime, int, pct, shortHash } from "../format.js";
import type { TabProps } from "./ExperimentPage.js";

const show = (v: unknown): string => {
  if (typeof v === "string") return v;
  if (v && typeof v === "object" && "value" in v && "type" in v) return String((v as { value: unknown }).value);
  return JSON.stringify(v);
};

export function PreregTab({ view }: TabProps) {
  const { body: b, lock, amendments } = view.prereg;
  const treatmentTotal = b.variations.reduce((s, v) => s + v.weight, 0);
  const amended = lock.currentSha256 !== lock.originalSha256;
  return (
    <div className="stack">
      <Card title="Lock" hint="The body below is hashed (sha256 of canonical JSON). Edits are recorded as amendments, never silent.">
        <dl className="kv">
          <dt>Locked at</dt>
          <dd>{formatTime(lock.lockedAt)}</dd>
          <dt>Original hash</dt>
          <dd><code title={lock.originalSha256}>{shortHash(lock.originalSha256)}</code></dd>
          <dt>Current hash</dt>
          <dd>
            <code title={lock.currentSha256}>{shortHash(lock.currentSha256)}</code>{" "}
            {amended ? <Badge tone="warn">amended {amendments.length}x</Badge> : <Badge tone="good">unamended</Badge>}
          </dd>
          <dt>Approvals bind to</dt>
          <dd>the current hash, so an edit after approval invalidates it</dd>
        </dl>
      </Card>

      <div className="grid">
        <Card title="Arms">
          <div className="scroll-x">
            <table>
              <thead>
                <tr><th>Key</th><th>Value</th><th className="num">Traffic</th></tr>
              </thead>
              <tbody>
                <tr><td><code>control</code></td><td>{show(b.control.value)}</td><td className="num">{(100 - treatmentTotal).toFixed(0)}%</td></tr>
                {b.variations.map((v) => (
                  <tr key={v.key}><td><code>{v.key}</code></td><td>{show(v.value)}</td><td className="num">{v.weight}%</td></tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="small muted" style={{ marginTop: 8 }}>Flag <code>{b.flagKey}</code>, rolled out to {b.rolloutPercentage}% of identities.</p>
        </Card>

        <Card title="Metrics" hint="Occurrence metrics. The primary is attached first because the Flagsmith dashboard only graphs metrics[0].">
          <div className="scroll-x">
            <table>
              <thead>
                <tr><th>Role</th><th>Event</th><th>Better</th><th className="num">Tolerance</th></tr>
              </thead>
              <tbody>
                <tr><td><Badge tone="accent">primary</Badge></td><td><code>{b.primaryMetric.metric.event}</code></td><td>{b.primaryMetric.metric.direction === "up" ? "higher" : "lower"}</td><td className="num">n/a</td></tr>
                {b.guardrails.map((g) => (
                  <tr key={g.metric.event}><td><Badge tone="warn">guardrail</Badge></td><td><code>{g.metric.event}</code></td><td>{g.metric.direction === "up" ? "higher" : "lower"}</td><td className="num">{pct(g.tolerance, 1)} worse</td></tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      </div>

      <div className="grid">
        <Card title="Sample size" hint="Computed by the stats engine, not by the LLM.">
          <dl className="kv">
            <dt>Baseline rate</dt><dd>{pct(b.baselineRate, 1)}</dd>
            <dt>Min detectable effect</dt><dd>{pct(b.mde, 0)} relative</dd>
            <dt>Alpha / power</dt><dd>{b.sampleSize.alpha} / {b.sampleSize.power}</dd>
            <dt>Required per arm</dt><dd>{int(b.sampleSize.perArm)} ({int(b.sampleSize.total)} total)</dd>
            <dt>Min identities per arm</dt><dd>{int(b.minIdentitiesPerArm)}</dd>
            <dt>Max identities per arm</dt><dd>{int(b.maxIdentitiesPerArm)}</dd>
            <dt>Min duration</dt><dd>{b.minDurationHours} h</dd>
          </dl>
        </Card>
        <Card title="Decision rules" hint="Applied mechanically at readout, in this order.">
          <ol style={{ margin: 0, paddingLeft: "1.2em" }}>
            <li>Sample ratio mismatch at p &lt; {b.stoppingRules.srmAlpha}: INVALID.</li>
            <li>Any guardrail harm probability at or above {pct(b.stoppingRules.guardrailHarmThreshold, 0)}: ROLL_BACK, even early.</li>
            <li>Below minimum sample or duration: KEEP_RUNNING.</li>
            <li>Primary P(beats control) at or above {pct(b.winThreshold, 0)}: SHIP.</li>
            <li>Maximum sample reached without a winner: INCONCLUSIVE.</li>
          </ol>
        </Card>
      </div>

      {b.rationale && (
        <Card title="Rationale">
          <p>{b.rationale}</p>
        </Card>
      )}

      <Card title="Amendments" hint={amendments.length ? undefined : "None. The pre-registration is exactly as locked."}>
        {amendments.length === 0 ? (
          <p className="muted">No amendments.</p>
        ) : (
          <ul style={{ margin: 0, paddingLeft: "1.2em", display: "grid", gap: 12 }}>
            {amendments.map((a) => (
              <li key={a.index}>
                <strong>#{a.index}</strong> by {a.by} at {formatTime(a.at)}: {a.reason}
                <div className="small muted">
                  <code>{shortHash(a.previousSha256)}</code> → <code>{shortHash(a.newSha256)}</code>
                </div>
                <div className="scroll-x">
                  <table>
                    <thead><tr><th>Path</th><th>From</th><th>To</th></tr></thead>
                    <tbody>
                      {a.changes.map((c) => (
                        <tr key={c.path}><td><code>{c.path}</code></td><td><code>{show(c.from)}</code></td><td><code>{show(c.to)}</code></td></tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
