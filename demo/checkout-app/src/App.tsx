import { CheckoutButton, OrderSummary, PaymentForm, RefundRequest } from "./components";

const ITEMS = [
  { name: "Notebook", price: 12 },
  { name: "Pen set", price: 8 },
];

export function App() {
  const total = ITEMS.reduce((sum, item) => sum + item.price, 0);
  return (
    <main>
      <OrderSummary items={ITEMS} />
      <PaymentForm />
      <CheckoutButton total={total} onPay={async () => {}} />
      <RefundRequest orderId="demo-order" />
    </main>
  );
}
