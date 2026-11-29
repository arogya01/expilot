import { useState } from "react";
import type { ExperimentView } from "@expilot/contracts";
import { valueText } from "../plain.js";

type Body = ExperimentView["prereg"]["body"];

interface PreviewVariant {
  key: string;
  label: string;
  weight: number;
  isControl: boolean;
}

function PreviewCard({
  arm,
  isCheckout,
  isWinner,
}: {
  arm: PreviewVariant;
  isCheckout: boolean;
  isWinner: boolean;
}) {
  const [clicked, setClicked] = useState(false);
  const isBenefit = arm.key === "complete_secure_checkout" || arm.label.toLowerCase().includes("secure checkout");

  return (
    <div className={`checkout-card ${isWinner ? "winner" : ""}`}>
      <div className="checkout-card-head">
        <strong>{arm.isControl ? "Control" : "Variant"} · <code>{arm.key}</code></strong>
        <span className="muted">{arm.weight}% traffic</span>
      </div>
      {isCheckout ? (
        <>
          <div className="checkout-items">
            <div className="checkout-row"><span>Notebook</span><span>$12.00</span></div>
            <div className="checkout-row"><span>Pen set</span><span>$8.00</span></div>
            <div className="checkout-row"><strong>Total</strong><strong>$20.00</strong></div>
          </div>
          <button
            type="button"
            className={`checkout-cta ${!arm.isControl ? "variant" : ""}`}
            onClick={() => setClicked((c) => !c)}
          >
            {arm.label}
          </button>
          {isBenefit ? (
            <div className="checkout-note">Free returns within 30 days</div>
          ) : (
            <div className="checkout-note muted">Standard checkout flow</div>
          )}
          {clicked && (
            <div className="small good-text" role="status">
              Preview event: <code>checkout_completed</code> tracked for <code>{arm.key}</code>
            </div>
          )}
        </>
      ) : (
        <div className="stack" style={{ gap: 6 }}>
          <div className="small muted">Flag value served to users</div>
          <div><strong>“{arm.label}”</strong></div>
        </div>
      )}
    </div>
  );
}

/**
 * Interactive preview of what users actually see in the app.
 * In `compare` mode it renders Control beside each Variant; in `live` mode it renders the active rolled-out version at 100%.
 */
export function CheckoutPreview({
  body,
  mode,
  activeKey,
}: {
  body: Body;
  mode: "compare" | "live";
  activeKey?: string;
}) {
  const treatmentTotal = body.variations.reduce((s, v) => s + v.weight, 0);
  const allArms: PreviewVariant[] = [
    { key: "control", label: valueText(body.control.value), weight: Math.max(0, 100 - treatmentTotal), isControl: true },
    ...body.variations.map((v) => ({ key: v.key, label: valueText(v.value), weight: v.weight, isControl: false })),
  ];
  const isCheckout =
    body.flagKey === "checkout_cta_copy" ||
    allArms.some((a) => a.label.toLowerCase().includes("checkout") || a.label.toLowerCase().includes("buy now"));

  const shown =
    mode === "live" && activeKey
      ? allArms.filter((a) => a.key === activeKey).map((a) => ({ ...a, weight: 100 }))
      : allArms;

  return (
    <div className="preview-grid">
      {shown.map((arm) => (
        <PreviewCard
          key={arm.key}
          arm={arm}
          isCheckout={isCheckout}
          isWinner={mode === "live" && arm.key === activeKey}
        />
      ))}
    </div>
  );
}
