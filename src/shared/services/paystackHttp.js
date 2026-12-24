/**
 * Every Paystack API call goes through here. Normally it is exactly axios: the same call, to Paystack.
 * On staging with PAYMENT_PROVIDER=cosmicforge (never when NODE_ENV=production) the call is answered by
 * CosmicForge Pay's sandbox instead, in Paystack's shape, so the rest of the code does not change.
 */
const axios = require("axios");
const cosmicforgePay = require("./cosmicforgePay");

const PAYSTACK = "https://api.paystack.co";

function routed(url) {
  return cosmicforgePay.enabled() && typeof url === "string" && url.startsWith(PAYSTACK + "/");
}

module.exports = {
  post(url, data, config) {
    return routed(url) ? cosmicforgePay.request("POST", url.slice(PAYSTACK.length), data) : axios.post(url, data, config);
  },
  get(url, config) {
    return routed(url) ? cosmicforgePay.request("GET", url.slice(PAYSTACK.length)) : axios.get(url, config);
  },
};
