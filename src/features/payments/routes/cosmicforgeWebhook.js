/**
 * POST /api/webhooks/cosmicforge — CosmicForge Pay (sandbox) webhooks. STAGING ONLY: answers 404 unless
 * PAYMENT_PROVIDER=cosmicforge and NODE_ENV is not production.
 *
 * The signature is checked with COSMICFORGE_WEBHOOK_SECRET (refused when it is not set). The body is only a
 * pointer: the payment or payout is read again from CosmicForge Pay's API, and that record, in Paystack's
 * shape, goes to the handler that already deals with the same Paystack event.
 */
const router = require("express").Router();
const cosmicforgePay = require("../../../shared/services/cosmicforgePay");

/** Sends a Paystack-shaped event to the handler of its flow, by the metadata the flow set when it started. */
async function dispatch(event) {
  const pharmacyWebhookController = require("../../pharmacy/controllers/pharmacyWebhookController");
  if (event.event === "transfer.success" || event.event === "transfer.failed") {
    return pharmacyWebhookController._handlePaystack(event);
  }
  if (event.event !== "charge.success") return undefined;
  const meta = event.data.metadata || {};
  const reference = event.data.reference;
  if (meta.type === "wallet_topup" || meta.type === "prescription_cart" || meta.invoiceId) {
    return pharmacyWebhookController._handlePaystack(event);
  }
  if (meta.type === "vendor_order") {
    return require("../../vendor/services/orderService").handlePaymentSuccess(reference);
  }
  if (meta.promotionId) {
    return require("../../vendor/services/promotionService").activatePromotion(reference);
  }
  if (meta.lab_order_id) {
    console.log(`[CosmicForgeWebhook] lab payment ${reference}: the lab service checks it itself`);
    return undefined;
  }
  // Consultations, subscriptions, the shop cart and card saving: the main Paystack webhook handler.
  const result = await require("../services/paymentService").processPaymentWebhook(event, "paystack");
  if (!result || !result.success) throw new Error((result && result.error) || "payment webhook not processed");
  return result;
}

router.post("/", async (req, res) => {
  if (!cosmicforgePay.enabled()) return res.status(404).json({ error: "Not found" });
  const secret = process.env.COSMICFORGE_WEBHOOK_SECRET;
  if (!secret) return res.status(503).json({ error: "Webhook secret not set" });
  if (!cosmicforgePay.verifySignature(req.rawBody, req.headers["cosmicforge-signature"], secret)) {
    return res.status(401).json({ error: "Invalid signature" });
  }
  let event;
  try {
    event = await cosmicforgePay.paystackEvent(req.body);
  } catch (err) {
    // CosmicForge Pay could not be read back: answer an error so the delivery is tried again.
    console.error("[CosmicForgeWebhook] read back failed:", err.message);
    return res.status(502).json({ error: "Could not confirm the event" });
  }
  if (!event) return res.status(200).json({ received: true });
  try {
    await dispatch(event);
    return res.status(200).json({ received: true });
  } catch (err) {
    console.error(`[CosmicForgeWebhook] ${event.event} ${event.data.reference || event.data.transfer_code}:`, err.message);
    return res.status(500).json({ error: "Not processed" });
  }
});

module.exports = router;
module.exports.dispatch = dispatch;
