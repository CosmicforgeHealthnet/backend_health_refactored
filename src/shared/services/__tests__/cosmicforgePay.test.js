jest.mock("axios");
jest.mock("../../../features/payments/repositories/transactionRepository", () => ({ findById: jest.fn() }));
const axios = require("axios");
const transactions = require("../../../features/payments/repositories/transactionRepository");
const crypto = require("node:crypto");
const paystackHttp = require("../paystackHttp");
const cf = require("../cosmicforgePay");

const MERCHANT = "11111111-2222-4333-8444-555555555555";
const ENV = { ...process.env };

function on() {
  Object.assign(process.env, {
    PAYMENT_PROVIDER: "cosmicforge",
    NODE_ENV: "development",
    COSMICFORGE_API_URL: "https://pay-api.example",
    COSMICFORGE_MERCHANT_ID: MERCHANT,
    COSMICFORGE_SECRET_KEY: "sk_test_x",
  });
}
/** Answers CosmicForge Pay calls from a table of "METHOD /path" → [status, body]. */
function api(routes) {
  axios.request.mockImplementation(async ({ method, url }) => {
    const path = url.replace(`https://pay-api.example/v1/merchants/${MERCHANT}`, "");
    const hit = Object.entries(routes).find(([k]) => k === `${method} ${path}` || k === `${method} ${path.split("?")[0]}`);
    if (!hit) throw new Error(`unexpected ${method} ${path}`);
    const [status, data] = hit[1];
    return { status, data };
  });
}
const sent = (method, path) => axios.request.mock.calls.map((c) => c[0]).find((c) => c.method.toUpperCase() === method.toUpperCase() && c.url.includes(path));

beforeEach(() => {
  jest.resetAllMocks();
  process.env = { ...ENV };
});
afterAll(() => {
  process.env = ENV;
});

describe("the switch", () => {
  test("off: every call is axios to Paystack, unchanged", async () => {
    axios.post.mockResolvedValue({ data: { status: true } });
    axios.get.mockResolvedValue({ data: { status: true } });
    const cfg = { headers: { Authorization: "Bearer sk" } };
    await paystackHttp.post("https://api.paystack.co/transaction/initialize", { amount: 100 }, cfg);
    await paystackHttp.get("https://api.paystack.co/bank", cfg);
    expect(axios.post).toHaveBeenCalledWith("https://api.paystack.co/transaction/initialize", { amount: 100 }, cfg);
    expect(axios.get).toHaveBeenCalledWith("https://api.paystack.co/bank", cfg);
    expect(axios.request).not.toHaveBeenCalled();
  });

  test("never in production, whatever PAYMENT_PROVIDER says", async () => {
    on();
    process.env.NODE_ENV = "production";
    axios.post.mockResolvedValue({ data: { status: true } });
    await paystackHttp.post("https://api.paystack.co/transaction/initialize", {}, {});
    expect(axios.post).toHaveBeenCalled();
    expect(axios.request).not.toHaveBeenCalled();
    expect(cf.enabled()).toBe(false);
  });

  test("other hosts are never routed", async () => {
    on();
    axios.post.mockResolvedValue({ data: {} });
    await paystackHttp.post("https://api.flutterwave.com/v3/payments", {}, {});
    expect(axios.post).toHaveBeenCalled();
  });

  test("not set up: a clear Paystack-style error", async () => {
    on();
    delete process.env.COSMICFORGE_SECRET_KEY;
    await expect(paystackHttp.get("https://api.paystack.co/bank")).rejects.toMatchObject({ response: { data: { status: false } } });
  });
});

describe("payments", () => {
  test("initialize starts a checkout with the metadata and sends the customer back with the reference", async () => {
    on();
    api({ "POST /checkout-sessions": [201, { id: "cs1", url: "https://checkout.example/pay/cs_test_X", reference: "PST-1" }] });
    const r = await paystackHttp.post("https://api.paystack.co/transaction/initialize", {
      email: "ada@example.com", amount: 250000, currency: "NGN", reference: "PST-1",
      callback_url: "https://app.example/payment/callback?x=1", metadata: { type: "wallet_topup", patientId: "p1" },
    });
    expect(r.data).toEqual({ status: true, message: "Authorization URL created", data: { authorization_url: "https://checkout.example/pay/cs_test_X", access_code: "cs1", reference: "PST-1" } });
    const call = sent("post", "/checkout-sessions");
    expect(call.headers.Authorization).toBe("Bearer sk_test_x");
    expect(call.headers["Idempotency-Key"]).toMatch(/^hn-[0-9a-f]{48}$/);
    expect(call.data).toMatchObject({ amount_minor: 250000, currency: "NGN", reference: "PST-1", customer: { email: "ada@example.com" }, metadata: { type: "wallet_topup" } });
    expect(new URL(call.data.return_url).searchParams.get("reference")).toBe("PST-1");
    expect(new URL(call.data.return_url).searchParams.get("x")).toBe("1");
  });

  test("NGN and USD only", async () => {
    on();
    await expect(paystackHttp.post("https://api.paystack.co/transaction/initialize", { amount: 100, currency: "GHS", reference: "R1", callback_url: "https://a.example" }))
      .rejects.toMatchObject({ response: { data: { message: expect.stringContaining("NGN only") } } });
    process.env.COSMICFORGE_USD_RATE = "abc";
    await expect(paystackHttp.post("https://api.paystack.co/transaction/initialize", { amount: 100, currency: "USD", reference: "R1", callback_url: "https://a.example" }))
      .rejects.toMatchObject({ response: { status: 503 } });
  });

  test("a USD price is paid in naira at the sandbox rate, and verify reports it in USD", async () => {
    on();
    api({ "POST /checkout-sessions": [201, { id: "cs1", url: "https://c.example/pay/x", reference: "PST-9" }] });
    await paystackHttp.post("https://api.paystack.co/transaction/initialize", {
      amount: 1999, currency: "USD", reference: "PST-9", callback_url: "https://a.example", metadata: { transaction_id: "t9" },
    });
    expect(sent("post", "/checkout-sessions").data).toMatchObject({ amount_minor: 2998500, currency: "NGN",
      metadata: { transaction_id: "t9", sandbox_original_amount: 1999, sandbox_original_currency: "USD" } });

    process.env.COSMICFORGE_USD_RATE = "1000";
    api({ "POST /cards/11111111-1111-4111-8111-111111111111/charge": [201, { id: "p", reference: "R", state: "sandbox_confirmed", amount_minor: 1999000, currency: "NGN" }] });
    await paystackHttp.post("https://api.paystack.co/transaction/charge_authorization", { authorization_code: "11111111-1111-4111-8111-111111111111", amount: 1999, currency: "USD" });
    expect(sent("post", "/charge").data).toEqual({ amount_minor: 1999000, currency: "NGN" });

    api({ "GET /checkout-sessions": [200, { items: [{ payment_id: "p9", reference: "PST-9", state: "open", amount_minor: 2998500, currency: "NGN",
      metadata: { sandbox_original_amount: 1999, sandbox_original_currency: "USD" } }] }] });
    const r = await paystackHttp.get("https://api.paystack.co/transaction/verify/PST-9");
    expect(r.data.data).toMatchObject({ amount: 1999, currency: "USD" });
  });

  test("a USD refund is turned into naira, never more than is left", async () => {
    on();
    api({
      "GET /checkout-sessions": [200, { items: [{ payment_id: "pay1", reference: "PST-1" }] }],
      "GET /intents/pay1": [200, { id: "pay1", kind: "payment", reference: "PST-1", amount_minor: 2998500, currency: "NGN", refunded_minor: 0 }],
      "POST /intents": [201, { id: "rf1", amount_minor: 1500000, currency: "NGN" }],
    });
    await paystackHttp.post("https://api.paystack.co/refund", { transaction: "PST-1", amount: 1000, currency: "USD" });
    expect(sent("post", "/intents").data).toMatchObject({ amount_minor: 1500000, currency: "NGN" });
    axios.request.mockClear();
    await paystackHttp.post("https://api.paystack.co/refund", { transaction: "PST-1", amount: 5000, currency: "USD" });
    expect(sent("post", "/intents").data).toMatchObject({ amount_minor: 2998500 });
  });

  test("each payment is linked to its payer's one customer record", async () => {
    on();
    const init = (metadata) => paystackHttp.post("https://api.paystack.co/transaction/initialize", {
      email: "a@b.co", amount: 990000, currency: "NGN", reference: `PST-${Math.random().toString(36).slice(2)}`, callback_url: "https://a.example", metadata,
    });
    // A subscription names only its transaction: its patient is the payer, and a new record is made once.
    transactions.findById.mockResolvedValue({ id: "t1", patientId: "p1" });
    api({
      "GET /customers": [200, { items: [{ id: "cu0", value: "user:p10" }] }],
      "POST /customers": [201, { id: "cu1", value: "user:p1" }],
      "POST /checkout-sessions": [201, { id: "cs1", url: "https://c.example/pay/x", reference: "R" }],
    });
    await init({ transaction_id: "t1", service_type: "subscription" });
    expect(transactions.findById).toHaveBeenCalledWith("t1");
    expect(sent("post", "/customers").data).toEqual({ value: "user:p1" });
    expect(sent("post", "/checkout-sessions").data).toMatchObject({ customer_id: "cu1" });
    expect(sent("post", "/checkout-sessions").data.save_card).toBeUndefined();

    // Paying again: the same record is found, never a second one.
    axios.request.mockClear();
    api({
      "GET /customers": [200, { items: [{ id: "cu1", value: "user:p1" }] }],
      "POST /checkout-sessions": [201, { id: "cs2", url: "https://c.example/pay/y", reference: "R" }],
    });
    await init({ patientId: "p1", type: "wallet_topup" });
    expect(sent("post", "/customers")).toBeUndefined();
    expect(sent("post", "/checkout-sessions").data).toMatchObject({ customer_id: "cu1" });

    // A vendor paying for a promotion is its own customer.
    axios.request.mockClear();
    api({
      "GET /customers": [200, { items: [] }],
      "POST /customers": [201, { id: "cu9", value: "vendor:v9" }],
      "POST /checkout-sessions": [201, { id: "cs3", url: "https://c.example/pay/z", reference: "R" }],
    });
    await init({ promotionId: "pr1", vendorId: "v9" });
    expect(sent("post", "/customers").data).toEqual({ value: "vendor:v9" });
  });

  test("a payment goes ahead without a customer record when none can be had", async () => {
    on();
    jest.spyOn(console, "warn").mockImplementation(() => {});
    transactions.findById.mockRejectedValue(new Error("db down"));
    api({ "POST /checkout-sessions": [201, { id: "cs1", url: "https://c.example/pay/x", reference: "R1" }] });
    await paystackHttp.post("https://api.paystack.co/transaction/initialize", {
      amount: 5000, currency: "NGN", reference: "R1", callback_url: "https://a.example", metadata: { transaction_id: "t1" },
    });
    expect(sent("post", "/checkout-sessions").data.customer_id).toBeUndefined();

    api({ "GET /customers": [500, { code: "internal" }], "POST /checkout-sessions": [201, { id: "cs2", url: "https://c.example/pay/y", reference: "R2" }] });
    const r = await paystackHttp.post("https://api.paystack.co/transaction/initialize", {
      amount: 5000, currency: "NGN", reference: "R2", callback_url: "https://a.example", metadata: { patientId: "p1" },
    });
    expect(r.data.data.authorization_url).toBe("https://c.example/pay/y");
    expect(sent("post", "/checkout-sessions").data.customer_id).toBeUndefined();
  });

  test("card saving asks for the customer's record and the tick", async () => {
    on();
    api({
      "GET /customers": [200, { items: [] }],
      "POST /customers": [201, { id: "cu1", value: "user:u1" }],
      "POST /checkout-sessions": [201, { id: "cs1", url: "https://c.example/pay/x", reference: "PST-TOKEN-u1-1" }],
    });
    await paystackHttp.post("https://api.paystack.co/transaction/initialize", {
      email: "a@b.co", amount: 5000, currency: "NGN", reference: "PST-TOKEN-u1-1", callback_url: "https://a.example", channels: ["card"],
      metadata: { user_id: "u1", tokenization_flow: true },
    });
    expect(sent("post", "/customers").data).toEqual({ value: "user:u1" });
    expect(sent("post", "/checkout-sessions").data).toMatchObject({ customer_id: "cu1", save_card: true, methods: ["card"] });
  });

  test("verify reads the record: a paid checkout is a success, with its metadata and saved card", async () => {
    on();
    api({
      "GET /checkout-sessions": [200, { items: [{ id: "cs1", payment_id: "pay1", reference: "PST-1", state: "paid", amount_minor: 250000, currency: "NGN", method: "card",
        card_brand: "visa", card_last4: "1111", saved_card_id: "card1", paid_at: "2026-12-24T10:00:00Z", metadata: { invoiceId: "inv1" }, customer_email: "a@b.co" }] }],
      "GET /intents/pay1": [200, { id: "pay1", fee_minor: 3750 }],
      "GET /cards/card1": [200, { exp_month: 12, exp_year: 2030 }],
    });
    const r = await paystackHttp.get("https://api.paystack.co/transaction/verify/PST-1");
    expect(sent("get", "/checkout-sessions").url).toContain("reference=PST-1");
    expect(r.data.data).toMatchObject({ status: "success", reference: "PST-1", amount: 250000, fees: 3750, metadata: { invoiceId: "inv1" },
      authorization: { authorization_code: "card1", last4: "1111", brand: "visa", exp_month: "12", exp_year: "2030", reusable: true } });
  });

  test("verify: an open checkout is not a success, and an unknown reference is not found", async () => {
    on();
    api({ "GET /checkout-sessions": [200, { items: [{ payment_id: "p", reference: "R", state: "open", amount_minor: 1, currency: "NGN" }] }] });
    expect((await paystackHttp.get("https://api.paystack.co/transaction/verify/R")).data.data.status).toBe("ongoing");
    api({ "GET /checkout-sessions": [200, { items: [] }], "GET /intents": [200, { items: [{ reference: "OTHER" }] }] });
    await expect(paystackHttp.get("https://api.paystack.co/transaction/verify/R")).rejects.toMatchObject({ response: { status: 404 } });
  });

  test("charging a saved card gives the final answer", async () => {
    on();
    api({ "POST /cards/11111111-1111-4111-8111-111111111111/charge": [201, { id: "pay2", reference: "PAY-2", state: "sandbox_failed", amount_minor: 5000, currency: "NGN" }] });
    const r = await paystackHttp.post("https://api.paystack.co/transaction/charge_authorization", { authorization_code: "11111111-1111-4111-8111-111111111111", amount: 5000, currency: "NGN" });
    expect(r.data.data).toMatchObject({ id: "pay2", status: "failed" });
    expect(sent("post", "/charge").data).toEqual({ amount_minor: 5000, currency: "NGN" });
  });

  test("a refund is asked for the payment of the reference, for a person to approve", async () => {
    on();
    api({
      "GET /checkout-sessions": [200, { items: [{ payment_id: "pay1", reference: "PST-1" }] }],
      "GET /intents/pay1": [200, { id: "pay1", kind: "payment", reference: "PST-1", amount_minor: 250000, currency: "NGN", refunded_minor: 0 }],
      "POST /intents": [201, { id: "rf1", amount_minor: 100000, currency: "NGN" }],
    });
    const r = await paystackHttp.post("https://api.paystack.co/refund", { transaction: "PST-1", amount: 100000, merchant_note: "Appointment cancelled" });
    expect(sent("post", "/intents").data).toEqual({ kind: "refund", amount_minor: 100000, currency: "NGN", payment_id: "pay1", reason: "Appointment cancelled" });
    expect(r.data.data).toMatchObject({ id: "rf1", status: "pending", transaction: { reference: "PST-1" } });
  });
});

describe("banks and transfers", () => {
  test("bank list, account check, recipient and transfer", async () => {
    on();
    api({
      "GET /banks": [200, { items: [{ code: "900001", name: "CosmicForge Test Bank" }] }],
      "POST /banks/resolve": [200, { account_name: "ADA OBI", last4: "4821" }],
      "POST /recipients": [201, { id: "rc1", state: "active", account_name: "ADA OBI", last4: "4821", bank_code: "900001", bank: "CosmicForge Test Bank" }],
      "POST /payouts": [201, { id: "po1", reference: "WDW-PS-1", amount_minor: 500000, currency: "NGN" }],
    });
    expect((await paystackHttp.get("https://api.paystack.co/bank?currency=NGN")).data.data[0]).toMatchObject({ code: "900001", name: "CosmicForge Test Bank" });
    const resolved = await paystackHttp.get("https://api.paystack.co/bank/resolve?account_number=0123454821&bank_code=900001");
    expect(resolved.data.data.account_name).toBe("ADA OBI");
    const rc = await paystackHttp.post("https://api.paystack.co/transferrecipient", { type: "nuban", name: "Ada", account_number: "0123454821", bank_code: "900001", currency: "NGN" });
    expect(rc.data.data.recipient_code).toBe("rc1");
    const reference = sent("post", "/recipients").data.reference;
    expect(reference).toMatch(/^hn-[0-9a-f]{40}$/);
    expect(reference).not.toContain("0123454821");
    const t = await paystackHttp.post("https://api.paystack.co/transfer", { source: "balance", amount: 500000, recipient: "rc1", reason: "Withdrawal", reference: "WDW-PS-1" });
    expect(t.data.data).toMatchObject({ transfer_code: "po1", status: "pending" });
    expect(sent("post", "/payouts").data).toEqual({ amount_minor: 500000, currency: "NGN", recipient_id: "rc1", reason: "Withdrawal", reference: "WDW-PS-1" });
  });

  test("a refusal reads as Paystack's", async () => {
    on();
    api({ "POST /banks/resolve": [422, { code: "account_not_found" }] });
    await expect(paystackHttp.get("https://api.paystack.co/bank/resolve?account_number=0000000000&bank_code=900001"))
      .rejects.toMatchObject({ response: { data: { status: false, message: expect.stringContaining("Could not resolve") } } });
  });
});

describe("webhooks", () => {
  const secret = "whsec_test";
  const sign = (body, t = Math.floor(Date.now() / 1000)) => `t=${t},v1=${crypto.createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;

  test("signature: right, wrong, old", () => {
    const body = JSON.stringify({ type: "checkout.completed" });
    expect(cf.verifySignature(body, sign(body), secret)).toBe(true);
    expect(cf.verifySignature(body + " ", sign(body), secret)).toBe(false);
    expect(cf.verifySignature(body, sign(body, Math.floor(Date.now() / 1000) - 600), secret)).toBe(false);
    expect(cf.verifySignature(body, sign(body), "")).toBe(false);
  });

  test("a checkout.completed becomes charge.success from the record, not from the body", async () => {
    on();
    api({
      "GET /checkout-sessions": [200, { items: [{ payment_id: "pay1", reference: "PST-1", state: "paid", amount_minor: 250000, currency: "NGN", method: "bank_transfer", metadata: { type: "vendor_order" } }] }],
      "GET /intents/pay1": [200, { id: "pay1", fee_minor: 0 }],
    });
    const e = await cf.paystackEvent({ type: "checkout.completed", data: { reference: "PST-1", amount_minor: 1 } });
    expect(e).toMatchObject({ event: "charge.success", data: { reference: "PST-1", amount: 250000, status: "success", metadata: { type: "vendor_order" } } });
  });

  test("an unpaid checkout and other events do nothing", async () => {
    on();
    api({ "GET /checkout-sessions": [200, { items: [{ payment_id: "p", reference: "R", state: "expired" }] }] });
    expect(await cf.paystackEvent({ type: "checkout.completed", data: { reference: "R" } })).toBeNull();
    expect(await cf.paystackEvent({ type: "settlement.paid", data: {} })).toBeNull();
  });

  test("payouts become transfer events, read again", async () => {
    on();
    const id = "22222222-2222-4222-8222-222222222222";
    api({ [`GET /payouts/${id}`]: [200, { id, reference: "W", amount_minor: 1, currency: "NGN", state: "rejected", decision_reason: "Wrong account" }] });
    expect(await cf.paystackEvent({ type: "payout.succeeded", data: { id } })).toMatchObject({ event: "transfer.failed", data: { transfer_code: id, gateway_response: "Wrong account" } });
  });
});
