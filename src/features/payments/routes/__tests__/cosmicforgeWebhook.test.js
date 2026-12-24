jest.mock("../../../pharmacy/controllers/pharmacyWebhookController", () => ({ _handlePaystack: jest.fn() }));
jest.mock("../../../vendor/services/orderService", () => ({ handlePaymentSuccess: jest.fn() }));
jest.mock("../../../vendor/services/promotionService", () => ({ activatePromotion: jest.fn() }));
jest.mock("../../services/paymentService", () => ({ processPaymentWebhook: jest.fn() }));
jest.mock("../../../../shared/services/cosmicforgePay", () => ({ enabled: jest.fn(), verifySignature: jest.fn(), paystackEvent: jest.fn() }));

const pharmacy = require("../../../pharmacy/controllers/pharmacyWebhookController");
const orders = require("../../../vendor/services/orderService");
const promotions = require("../../../vendor/services/promotionService");
const payments = require("../../services/paymentService");
const cf = require("../../../../shared/services/cosmicforgePay");
const router = require("../cosmicforgeWebhook");
const { dispatch } = router;

const charge = (metadata) => ({ event: "charge.success", data: { reference: "REF-1", status: "success", metadata } });

describe("dispatch: each flow's own handler", () => {
  beforeEach(() => jest.resetAllMocks());

  test.each([
    ["wallet top-up", { type: "wallet_topup" }],
    ["prescription cart", { type: "prescription_cart", cartId: "c1" }],
    ["pharmacy invoice", { invoiceId: "inv1" }],
  ])("%s goes to the pharmacy handler", async (_, meta) => {
    await dispatch(charge(meta));
    expect(pharmacy._handlePaystack).toHaveBeenCalledWith(charge(meta));
    expect(payments.processPaymentWebhook).not.toHaveBeenCalled();
  });

  test("vendor order and promotion", async () => {
    await dispatch(charge({ type: "vendor_order", orderId: "o1" }));
    expect(orders.handlePaymentSuccess).toHaveBeenCalledWith("REF-1");
    await dispatch(charge({ promotionId: "p1" }));
    expect(promotions.activatePromotion).toHaveBeenCalledWith("REF-1");
  });

  test("consultations, subscriptions and the cart go to the main handler; a failure is an error so it is retried", async () => {
    payments.processPaymentWebhook.mockResolvedValue({ success: true });
    await dispatch(charge({}));
    expect(payments.processPaymentWebhook).toHaveBeenCalledWith(charge({}), "paystack");
    payments.processPaymentWebhook.mockResolvedValue({ success: false, error: "Transaction not found" });
    await expect(dispatch(charge({}))).rejects.toThrow("Transaction not found");
  });

  test("lab payments are left to the lab service", async () => {
    await dispatch(charge({ lab_order_id: "l1" }));
    expect(payments.processPaymentWebhook).not.toHaveBeenCalled();
  });

  test("transfers go to the pharmacy payout handler", async () => {
    const e = { event: "transfer.success", data: { transfer_code: "po1" } };
    await dispatch(e);
    expect(pharmacy._handlePaystack).toHaveBeenCalledWith(e);
  });
});

describe("the route", () => {
  const handler = router.stack.find((l) => l.route && l.route.path === "/").route.stack[0].handle;
  function call(headers = {}) {
    const res = { code: 0, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
    return handler({ headers, body: { type: "checkout.completed", data: { reference: "REF-1" } }, rawBody: "{}" }, res).then(() => res);
  }
  const OLD = process.env.COSMICFORGE_WEBHOOK_SECRET;
  beforeEach(() => { jest.resetAllMocks(); process.env.COSMICFORGE_WEBHOOK_SECRET = "whsec"; });
  afterAll(() => { process.env.COSMICFORGE_WEBHOOK_SECRET = OLD; });

  test("off (production or not switched on): not found", async () => {
    cf.enabled.mockReturnValue(false);
    expect((await call()).code).toBe(404);
  });
  test("no secret: refused, never accepted", async () => {
    cf.enabled.mockReturnValue(true);
    delete process.env.COSMICFORGE_WEBHOOK_SECRET;
    expect((await call()).code).toBe(503);
  });
  test("bad signature: refused before anything is read", async () => {
    cf.enabled.mockReturnValue(true);
    cf.verifySignature.mockReturnValue(false);
    expect((await call()).code).toBe(401);
    expect(cf.paystackEvent).not.toHaveBeenCalled();
  });
  test("good: handled; CosmicForge Pay unreachable: tried again later", async () => {
    cf.enabled.mockReturnValue(true);
    cf.verifySignature.mockReturnValue(true);
    cf.paystackEvent.mockResolvedValue(charge({ type: "vendor_order" }));
    expect((await call({ "cosmicforge-signature": "t=1,v1=x" })).code).toBe(200);
    expect(orders.handlePaymentSuccess).toHaveBeenCalledWith("REF-1");
    cf.paystackEvent.mockRejectedValue(new Error("down"));
    expect((await call()).code).toBe(502);
  });
});
