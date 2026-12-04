const router       = require("express").Router();
const orderService = require("../services/orderService");
const crypto       = require("crypto");
const { safeEqual } = require("../../../shared/security");

// Paystack sends raw body — verify signature then process.
// The signature is mandatory: without it anyone could post a fake "charge.success".
router.post("/", async (req, res) => {
    const secret    = process.env.PAYSTACK_SECRET_KEY;
    const signature = req.headers["x-paystack-signature"];

    if (!secret || !signature || !req.rawBody) {
        return res.status(401).json({ error: "Missing signature" });
    }

    const hash = crypto
        .createHmac("sha512", secret)
        .update(req.rawBody)
        .digest("hex");

    if (!safeEqual(hash, String(signature))) {
        return res.status(401).json({ error: "Invalid signature" });
    }

    const { event, data } = req.body;

    try {
        if (event === "charge.success") {
            const meta = data.metadata || {};
            if (meta.type === "vendor_order") {
                await orderService.handlePaymentSuccess(data.reference);
            }
        }
        return res.status(200).json({ received: true });
    } catch (error) {
        console.error("[VendorOrderWebhook] Error:", error.message);
        return res.status(200).json({ received: true }); // always 200 to Paystack
    }
});

module.exports = router;
