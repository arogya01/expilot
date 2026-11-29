import { Flagsmith, type Flag } from "@flagsmith/nodejs";

const client = new Flagsmith({
  environmentKey: "ser.replace-me",
  apiUrl: "http://localhost:8000/api/v1/",
  enableEvents: true,
  eventProcessorConfig: { eventsApiUrl: "http://localhost:8000/api/" },
});

export interface CheckoutQuote {
  userId: string;
  total: number;
  cta: string;
  freeReturns: boolean;
}

export async function quoteCheckout(userId: string, cartTotal: number): Promise<CheckoutQuote> {
  // getExperimentFlag is typed Flag | DefaultFlag; identity evaluations always return a Flag.
  const flag = (await client.getExperimentFlag("checkout_cta_copy", userId, { plan: "pro" })) as Flag;

  if (flag.variant === "complete_secure_checkout") {
    return { userId, total: cartTotal, cta: String(flag.value), freeReturns: true };
  }

  return { userId, total: cartTotal, cta: "Buy now", freeReturns: false };
}

export async function recordCheckout(userId: string, total: number): Promise<void> {
  client.trackEvent("checkout_completed", { identifier: userId, value: total });
  await client.flushEvents();
}

// Unrelated flag: a plain boolean, evaluated for the environment.
export async function expressCheckoutEnabled(): Promise<boolean> {
  const flags = await client.getEnvironmentFlags();
  return flags.isFeatureEnabled("express_checkout");
}
