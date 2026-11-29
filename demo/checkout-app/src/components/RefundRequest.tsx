import flagsmith from "../flagsmith";

// Guardrail metric for the checkout_cta_copy experiment: a nudge that lifts purchases must not
// also lift refunds. Not experiment-aware on purpose, so ExPilot leaves this file alone.
export function RefundRequest({ orderId }: { orderId: string }) {
  return (
    <button onClick={() => flagsmith.trackEvent("refund_requested", { value: orderId })}>
      Request a refund
    </button>
  );
}
