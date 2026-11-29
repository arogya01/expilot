import { useExperiment } from "@flagsmith/flagsmith/react";

interface OrderSummaryProps {
  items: { name: string; price: number }[];
}

const HEADLINES: Record<string, string> = {
  control: "Review your order",
  complete_secure_checkout: "Almost yours",
};

export function OrderSummary({ items }: OrderSummaryProps) {
  const flag = useExperiment("checkout_cta_copy");
  // A different, unrelated experiment that must keep running untouched.
  const layout = useExperiment("shipping_estimate_layout");
  const total = items.reduce((sum, item) => sum + item.price, 0);

  function footnote(): string {
    switch (flag?.variant) {
      case "complete_secure_checkout":
        return "Free returns within 30 days.";
      default:
        return "Taxes calculated at checkout.";
    }
  }

  return (
    <section>
      <h2>{HEADLINES[flag?.variant ?? "control"]}</h2>
      <ul>
        {items.map((item) => (
          <li key={item.name}>
            {item.name}: {item.price}
          </li>
        ))}
      </ul>
      <p>Total: {total}</p>
      {layout?.variant === "compact" ? <span>Ships in 2-3 days</span> : <div>Estimated delivery: 2-3 days</div>}
      <small>{footnote()}</small>
    </section>
  );
}
