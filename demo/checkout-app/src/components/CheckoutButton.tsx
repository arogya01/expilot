import { useState } from "react";
import { useExperiment } from "@flagsmith/flagsmith/react";
import flagsmith from "../flagsmith";

interface CheckoutButtonProps {
  total: number;
  onPay: () => Promise<void>;
}

export function CheckoutButton({ total, onPay }: CheckoutButtonProps) {
  // Experiment: which call-to-action copy converts better?
  const flag = useExperiment("checkout_cta_copy");
  const variant = flag?.variant ?? "control";
  const isSecure = variant === "complete_secure_checkout";
  const [busy, setBusy] = useState(false);

  async function handlePay() {
    setBusy(true);
    try {
      await onPay();
      flagsmith.trackEvent("checkout_completed", { value: total });
    } catch {
      console.error("payment failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <button className={isSecure ? "cta cta--benefit" : "cta"} onClick={handlePay} disabled={busy}>
        {isSecure ? "Complete secure checkout" : "Buy now"}
      </button>
      {isSecure && <p className="cta-note">Free returns within 30 days</p>}
    </>
  );
}
