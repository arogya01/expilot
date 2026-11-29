import { useFlags } from "@flagsmith/flagsmith/react";
import flagsmith from "../flagsmith";

// Unrelated flag. ExPilot must never touch this file.
export function PaymentForm() {
  const flags = useFlags(["express_checkout"]);

  if (flags.express_checkout.enabled) {
    return <button onClick={() => flagsmith.trackEvent("express_checkout_opened")}>Pay with wallet</button>;
  }
  return <form>Card number</form>;
}
