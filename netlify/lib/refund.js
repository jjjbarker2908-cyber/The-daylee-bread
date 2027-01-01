// Full refund of one Daily Bread checkout. Safe to call twice: the same key is
// always used, and an already-refunded payment counts as done.
export async function refundCheckout(stripe, checkoutId, paymentIntent) {
  const pi = paymentIntent || (await stripe.checkout.sessions.retrieve(checkoutId)).payment_intent;
  if (!pi) return; // nothing was charged (100% promo code)
  try {
    await stripe.refunds.create(
      { payment_intent: pi, reason: "requested_by_customer", metadata: { app: "daily-bread" } },
      { idempotencyKey: `full-refund-${checkoutId}` }
    );
  } catch (e) {
    if (e?.code !== "charge_already_refunded") throw e;
  }
}
