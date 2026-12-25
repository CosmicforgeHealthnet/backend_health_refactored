/**
 * CosmicForge Pay (sandbox) behind the Paystack calls this backend already makes.
 *
 * STAGING ONLY. It is on when PAYMENT_PROVIDER=cosmicforge, and never when NODE_ENV=production, so production
 * keeps Paystack whatever its env says. The rest of the code is unchanged: each Paystack call is answered in
 * Paystack's own shape (see paystackHttp.js). No real money moves in CosmicForge Pay's sandbox.
 *
 * Env (staging .env only): COSMICFORGE_API_URL, COSMICFORGE_MERCHANT_ID, COSMICFORGE_SECRET_KEY,
 * COSMICFORGE_WEBHOOK_SECRET, and COSMICFORGE_RETURN_URL for payments started without a callback_url.
 * The sandbox takes NGN only: a USD amount is turned into naira at COSMICFORGE_USD_RATE (default 1500, a test
 * figure, not a market rate), and the original amount is kept in the payment's metadata and reported back.
 */
const axios = require("axios");
const crypto = require("node:crypto");

const REFERENCE = /^[A-Za-z0-9._:-]{1,100}$/;
const PAYOUT_REFERENCE = /^[A-Za-z0-9_.:-]{1,64}$/;

function enabled() {
  return process.env.PAYMENT_PROVIDER === "cosmicforge" && process.env.NODE_ENV !== "production";
}

function settings() {
  const base = (process.env.COSMICFORGE_API_URL || "").replace(/\/+$/, "");
  const merchant = process.env.COSMICFORGE_MERCHANT_ID || "";
  const key = process.env.COSMICFORGE_SECRET_KEY || "";
  if (!base.startsWith("https://") || !/^[0-9a-f-]{36}$/i.test(merchant) || !key) {
    throw failure(503, "CosmicForge Pay is not set up on this server (COSMICFORGE_API_URL, COSMICFORGE_MERCHANT_ID, COSMICFORGE_SECRET_KEY)");
  }
  return { base, merchant, key };
}

/** An error the callers already read as a Paystack failure: error.response.data.message. */
function failure(status, message) {
  const e = new Error(message);
  e.response = { status, data: { status: false, message } };
  return e;
}

/** Paystack's answer: axios' response with { status: true, message, data }. */
function answer(data, message = "Successful") {
  return { status: 200, data: { status: true, message, data } };
}

const MESSAGES = {
  invalid_request: "The request was not accepted",
  account_not_found: "Could not resolve account name. Check parameters or try again.",
  bank_unavailable: "The bank did not answer. Try again shortly.",
  card_removed: "This card was removed",
  card_expired: "This card has expired",
  not_enough_available: "Not enough money is available for this transfer",
  recipient_disabled: "This recipient was disabled",
  conflict: "Duplicate reference or request",
  not_found: "Transaction reference not found",
};

/** One call to CosmicForge Pay's API. A refusal becomes a Paystack-style error. */
async function cufs(method, path, body, idempotencyKey) {
  const { base, merchant, key } = settings();
  const headers = { Authorization: `Bearer ${key}`, Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  let r;
  try {
    r = await axios.request({
      method,
      url: `${base}/v1/merchants/${merchant}${path}`,
      data: body,
      headers,
      timeout: 15000,
      maxRedirects: 0,
      validateStatus: () => true,
    });
  } catch {
    throw failure(502, "CosmicForge Pay could not be reached");
  }
  if (r.status >= 200 && r.status < 300) return r.data;
  const code = r.data && r.data.code;
  throw failure(r.status === 404 ? 404 : 400, MESSAGES[code] || `CosmicForge Pay refused the request (${code || r.status})`);
}

/** A key for one request: the same request again gets the same answer, never a second payment. */
function keyFor(...parts) {
  return "hn-" + crypto.createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 48);
}

function kobo(amount) {
  const n = Math.round(Number(amount));
  if (!Number.isFinite(n) || n < 1) throw failure(400, "Invalid amount");
  return n;
}

function naira(currency) {
  const c = String(currency || "NGN").toUpperCase();
  if (c !== "NGN") throw failure(400, `CosmicForge Pay (sandbox) takes NGN only, not ${c}`);
  return c;
}

/** Naira per US dollar in the sandbox: a fixed test figure, so the same price always gives the same amount. */
function usdRate() {
  const r = Number(process.env.COSMICFORGE_USD_RATE || 1500);
  if (!Number.isFinite(r) || r <= 0 || r > 100000) throw failure(503, "COSMICFORGE_USD_RATE is not a valid number");
  return r;
}

/** An amount in minor units of `currency`, as kobo: NGN as it is, USD at the sandbox rate; anything else refused. */
function inKobo(amount, currency) {
  const c = String(currency || "NGN").toUpperCase();
  if (c === "USD") return { amount_minor: kobo(Number(amount) * usdRate()), currency: "NGN", original: { amount: kobo(amount), currency: c } };
  return { amount_minor: kobo(amount), currency: naira(c), original: null };
}

/** The customer record for a payer ("user:<id>" or "vendor:<id>"): found if it exists, so each payer has one. */
async function customerFor(userIdOrValue) {
  const value = /^(user|vendor):/.test(String(userIdOrValue)) ? String(userIdOrValue) : `user:${userIdOrValue}`;
  const found = await cufs("GET", `/customers?q=${encodeURIComponent(value)}&limit=100`);
  const same = (found.items || []).find((c) => c.value === value);
  if (same) return same.id;
  try {
    return (await cufs("POST", "/customers", { value })).id;
  } catch (e) {
    const again = await cufs("GET", `/customers?q=${encodeURIComponent(value)}&limit=100`);
    const made = (again.items || []).find((c) => c.value === value);
    if (made) return made.id;
    throw e;
  }
}

// ---------- payments ----------

const ID = /^[A-Za-z0-9_-]{1,80}$/;

/** Who pays, from what the caller put in the metadata: a user (patient), or a vendor paying for a promotion. */
async function payerOf(metadata) {
  if (!metadata) return null;
  const user = metadata.user_id || metadata.userId || metadata.patientId;
  if (user && ID.test(String(user))) return `user:${user}`;
  if (metadata.promotionId && metadata.vendorId && ID.test(String(metadata.vendorId))) return `vendor:${metadata.vendorId}`;
  if (metadata.transaction_id) {
    // Subscriptions and consultations name only their transaction; its patient is the payer.
    const transactions = require("../../features/payments/repositories/transactionRepository");
    const t = await transactions.findById(metadata.transaction_id);
    if (t && t.patientId && ID.test(String(t.patientId))) return `user:${t.patientId}`;
  }
  return null;
}

/** Paystack sends the customer back with ?trxref=…&reference=…; the pages that check a payment read them. */
function withReference(returnUrl, reference) {
  let url;
  try { url = new URL(returnUrl); } catch { throw failure(400, "Invalid callback_url"); }
  url.searchParams.set("trxref", reference);
  url.searchParams.set("reference", reference);
  return url.toString();
}

async function initialize(body = {}) {
  const reference = body.reference || `HN-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  if (!REFERENCE.test(reference)) throw failure(400, "Invalid reference");
  const returnUrl = body.callback_url || process.env.COSMICFORGE_RETURN_URL;
  if (!returnUrl) throw failure(400, "callback_url is required (or set COSMICFORGE_RETURN_URL)");
  let metadata = body.metadata;
  if (typeof metadata === "string") {
    try { metadata = JSON.parse(metadata); } catch { metadata = { value: metadata }; }
  }
  if (!(metadata && typeof metadata === "object" && !Array.isArray(metadata))) metadata = undefined;
  const money = inKobo(body.amount, body.currency);
  if (money.original) {
    metadata = { ...metadata, sandbox_original_amount: money.original.amount, sandbox_original_currency: money.original.currency };
  }
  const session = {
    amount_minor: money.amount_minor,
    currency: money.currency,
    reference,
    return_url: withReference(returnUrl, reference),
    metadata,
  };
  if (Array.isArray(body.channels) && body.channels.length) {
    const methods = [];
    if (body.channels.includes("card")) methods.push("card");
    if (body.channels.some((c) => c === "bank_transfer" || c === "bank")) methods.push("bank_transfer");
    if (methods.length) session.methods = methods;
  }
  if (body.email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email)) session.customer = { email: body.email };
  // Each payment is linked to its payer's customer record, so the console shows who paid. Saving a card
  // (Paystack's "authorization") needs that record, and the customer's own tick.
  const payer = await payerOf(metadata).catch(() => null);
  if (metadata && metadata.tokenization_flow && payer) {
    session.customer_id = await customerFor(payer);
    session.save_card = true;
    session.methods = ["card"];
  } else if (payer) {
    try {
      session.customer_id = await customerFor(payer);
    } catch (e) {
      // A payment never fails for want of a customer record.
      console.warn("[CosmicForgePay] no customer record:", e.message);
    }
  }
  const made = await cufs("POST", "/checkout-sessions", session, keyFor("init", reference, JSON.stringify(session)));
  return answer({ authorization_url: made.url, access_code: made.id, reference: made.reference }, "Authorization URL created");
}

async function sessionOf(reference) {
  const found = await cufs("GET", `/checkout-sessions?reference=${encodeURIComponent(reference)}&limit=1`);
  return (found.items || [])[0];
}
async function paymentOf(reference) {
  const found = await cufs("GET", `/intents?kind=payment&q=${encodeURIComponent(reference)}&limit=100`);
  return (found.items || []).find((i) => i.reference === reference);
}

const SESSION_STATUS = { paid: "success", cancelled: "abandoned", expired: "abandoned" };

/** Paystack's transaction, from CosmicForge Pay's own record: never from what a webhook or browser said. */
async function transaction(reference) {
  if (!REFERENCE.test(reference || "")) throw failure(400, "Invalid reference");
  const s = await sessionOf(reference);
  if (!s) {
    const p = await paymentOf(reference); // a saved card charged with no checkout
    if (!p) throw failure(404, MESSAGES.not_found);
    return chargeAnswer(p);
  }
  const intent = s.state === "paid" ? await cufs("GET", `/intents/${s.payment_id}`) : null;
  let authorization = null;
  if (s.method === "card" || s.card_last4) {
    authorization = {
      authorization_code: s.saved_card_id || null,
      last4: s.card_last4 || null,
      brand: s.card_brand || null,
      card_type: s.card_brand || null,
      bank: "CosmicForge Test Bank",
      bin: null,
      country_code: "NG",
      channel: "card",
      reusable: Boolean(s.saved_card_id),
      exp_month: null,
      exp_year: null,
    };
    if (s.saved_card_id) {
      const card = await cufs("GET", `/cards/${s.saved_card_id}`);
      authorization.exp_month = String(card.exp_month).padStart(2, "0");
      authorization.exp_year = String(card.exp_year);
    }
  }
  // A USD price paid in naira is reported in the currency the caller asked for.
  const m = s.metadata || {};
  const original = Number.isInteger(m.sandbox_original_amount) && m.sandbox_original_currency === "USD";
  return {
    id: s.payment_id,
    reference: s.reference,
    status: SESSION_STATUS[s.state] || "ongoing",
    gateway_response: s.state === "paid" ? "Approved" : s.state,
    amount: original ? m.sandbox_original_amount : s.amount_minor,
    currency: original ? "USD" : s.currency,
    channel: s.method === "bank_transfer" ? "bank_transfer" : "card",
    fees: intent ? intent.fee_minor || 0 : 0,
    paid_at: s.paid_at || null,
    paidAt: s.paid_at || null,
    created_at: s.created_at,
    createdAt: s.created_at,
    metadata: s.metadata || {},
    customer: { id: s.customer_id || null, email: s.customer_email || null },
    authorization,
    provider: "cosmicforge",
  };
}

function chargeAnswer(i) {
  return {
    id: i.id,
    reference: i.reference,
    status: i.state === "sandbox_confirmed" ? "success" : i.state === "sandbox_failed" ? "failed" : "ongoing",
    gateway_response: i.state === "sandbox_confirmed" ? "Approved" : "Declined",
    amount: i.amount_minor,
    currency: i.currency,
    channel: "card",
    fees: i.fee_minor || 0,
    paid_at: i.state === "sandbox_confirmed" ? i.updated_at : null,
    metadata: {},
    customer: { id: i.customer_id || null },
    authorization: i.card_id ? { authorization_code: i.card_id, reusable: true, channel: "card" } : null,
    provider: "cosmicforge",
  };
}

async function verify(reference) {
  return answer(await transaction(reference), "Verification successful");
}

async function chargeAuthorization(body = {}) {
  const card = String(body.authorization_code || "");
  if (!/^[0-9a-f-]{36}$/i.test(card)) throw failure(400, "Invalid authorization code");
  const money = inKobo(body.amount, body.currency);
  const charge = { amount_minor: money.amount_minor, currency: money.currency };
  if (body.reference) {
    if (!REFERENCE.test(body.reference)) throw failure(400, "Invalid reference");
    charge.reference = body.reference;
  }
  // Without a reference of its own, each call is a new charge, as with Paystack.
  const key = body.reference ? keyFor("charge", card, body.reference) : keyFor("charge", card, crypto.randomUUID());
  const i = await cufs("POST", `/cards/${card}/charge`, charge, key);
  return answer(chargeAnswer(i), i.state === "sandbox_confirmed" ? "Charge attempted" : "Charge declined");
}

// ---------- refunds ----------

async function refund(body = {}) {
  const ref = String(body.transaction || "");
  let payment;
  if (/^[0-9a-f-]{36}$/i.test(ref)) payment = await cufs("GET", `/intents/${ref}`);
  else {
    const s = REFERENCE.test(ref) ? await sessionOf(ref) : null;
    payment = s ? await cufs("GET", `/intents/${s.payment_id}`) : await paymentOf(ref);
  }
  if (!payment || payment.kind !== "payment") throw failure(404, MESSAGES.not_found);
  const left = payment.amount_minor - (payment.refunded_minor || 0) - (payment.refund_pending_minor || 0);
  // A USD refund of a USD price is turned into naira the same way, and never more than is left.
  const amount = body.amount ? Math.min(inKobo(body.amount, body.currency).amount_minor, left) : left;
  const reason = String(body.merchant_note || body.customer_note || "Refund").replace(/\s+/g, " ").trim().slice(0, 200) || "Refund";
  const r = await cufs("POST", "/intents", { kind: "refund", amount_minor: amount, currency: payment.currency, payment_id: payment.id, reason },
    keyFor("refund", crypto.randomUUID()));
  // Every refund waits for a person to approve it in the CosmicForge Pay console.
  return answer({
    id: r.id,
    transaction: { id: payment.id, reference: payment.reference },
    amount: r.amount_minor,
    currency: r.currency,
    status: "pending",
    refunded_at: null,
    customer_note: body.customer_note || null,
    merchant_note: body.merchant_note || null,
    provider: "cosmicforge",
  }, "Refund has been queued for processing");
}

// ---------- banks and transfers ----------

async function banks() {
  const list = await cufs("GET", "/banks");
  return answer((list.items || list || []).map((b, n) => ({
    id: n + 1, name: b.name, code: b.code, slug: b.name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
    longcode: b.code, active: true, country: "Nigeria", currency: "NGN", type: "nuban",
  })), "Banks retrieved");
}

async function resolve(query) {
  const accountNumber = query.get("account_number") || "";
  const bankCode = query.get("bank_code") || "";
  const r = await cufs("POST", "/banks/resolve", { bank_code: bankCode, account_number: accountNumber });
  return answer({ account_number: accountNumber, account_name: r.account_name, bank_id: bankCode }, "Account number resolved");
}

async function transferRecipient(body = {}) {
  naira(body.currency);
  // The same account is the same recipient. The reference never holds the account number itself.
  const reference = "hn-" + crypto.createHash("sha256").update(`${body.bank_code}:${body.account_number}`).digest("hex").slice(0, 40);
  const r = await cufs("POST", "/recipients", { bank_code: String(body.bank_code || ""), account_number: String(body.account_number || ""), reference },
    keyFor("recipient", reference));
  return answer({
    recipient_code: r.id, active: r.state === "active", name: r.account_name, type: "nuban", currency: "NGN",
    details: { account_number: `******${r.last4}`, account_name: r.account_name, bank_code: r.bank_code, bank_name: r.bank },
  }, "Transfer recipient created successfully");
}

async function transfer(body = {}) {
  const payout = {
    amount_minor: kobo(body.amount),
    currency: naira(body.currency),
    recipient_id: String(body.recipient || ""),
    reason: String(body.reason || "Payout").replace(/\s+/g, " ").trim().slice(0, 200) || "Payout",
  };
  if (body.reference && PAYOUT_REFERENCE.test(body.reference)) payout.reference = body.reference;
  const key = body.reference ? keyFor("transfer", body.reference) : keyFor("transfer", crypto.randomUUID());
  const p = await cufs("POST", "/payouts", payout, key);
  // A payout waits for a person to approve it in the CosmicForge Pay console; transfer.success follows.
  return answer({ id: p.id, transfer_code: p.id, reference: p.reference, amount: p.amount_minor, currency: p.currency, status: "pending", provider: "cosmicforge" },
    "Transfer has been queued");
}

async function balance() {
  const b = await cufs("GET", "/balances");
  return answer([{ currency: "NGN", balance: Number(b.available_minor || 0) }], "Balances retrieved");
}

// ---------- the Paystack paths ----------

/** Answers one Paystack API call. path is what follows https://api.paystack.co, with its query. */
async function request(method, path, body) {
  const url = new URL(path, "https://api.paystack.co");
  const p = url.pathname.replace(/\/+$/, "");
  if (method === "POST" && p === "/transaction/initialize") return initialize(body);
  if (method === "GET" && p.startsWith("/transaction/verify/")) return verify(decodeURIComponent(p.slice("/transaction/verify/".length)));
  if (method === "POST" && p === "/transaction/charge_authorization") return chargeAuthorization(body);
  if (method === "POST" && p === "/refund") return refund(body);
  if (method === "GET" && p === "/bank") return banks();
  if (method === "GET" && p === "/bank/resolve") return resolve(url.searchParams);
  if (method === "POST" && p === "/transferrecipient") return transferRecipient(body);
  if (method === "POST" && p === "/transfer") return transfer(body);
  if (method === "GET" && p === "/balance") return balance();
  throw failure(400, `CosmicForge Pay (sandbox) has no equivalent of Paystack ${method} ${p}`);
}

// ---------- webhooks ----------

/** Checks CosmicForge-Signature: t=…,v1=… is HMAC-SHA256 of `${t}.${rawBody}`, at most 5 minutes old. */
function verifySignature(rawBody, header, secret, now = Date.now()) {
  if (!secret || !header || typeof rawBody !== "string") return false;
  const parts = String(header).split(",").map((p) => p.trim());
  const t = (parts.find((p) => p.startsWith("t=")) || "").slice(2);
  if (!/^\d{1,12}$/.test(t) || Math.abs(now / 1000 - Number(t)) > 300) return false;
  const want = crypto.createHmac("sha256", secret).update(`${t}.`).update(rawBody, "utf8").digest();
  return parts.filter((p) => p.startsWith("v1=")).some((p) => {
    const got = Buffer.from(p.slice(3), "hex");
    return got.length === want.length && crypto.timingSafeEqual(got, want);
  });
}

/**
 * Turns a CosmicForge Pay webhook into the Paystack event this backend already handles, built from the record
 * read again from the API. Returns null for events with nothing to do here.
 */
async function paystackEvent(delivery) {
  const type = delivery && delivery.type;
  const data = (delivery && delivery.data) || {};
  if (type === "checkout.completed") {
    const t = await transaction(String(data.reference || ""));
    return t.status === "success" ? { event: "charge.success", data: t } : null;
  }
  if (type === "payout.succeeded" || type === "payout.failed") {
    if (!/^[0-9a-f-]{36}$/i.test(String(data.id || ""))) return null;
    const p = await cufs("GET", `/payouts/${data.id}`);
    if (p.state === "approved") {
      return { event: "transfer.success", data: { transfer_code: p.id, reference: p.reference, amount: p.amount_minor, currency: p.currency, status: "success" } };
    }
    if (p.state === "rejected") {
      return { event: "transfer.failed", data: { transfer_code: p.id, reference: p.reference, amount: p.amount_minor, currency: p.currency, status: "failed", gateway_response: p.decision_reason || "Rejected" } };
    }
  }
  return null;
}

module.exports = { enabled, request, verifySignature, paystackEvent, transaction, _cufs: cufs };
