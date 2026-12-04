// src/shared/middlewares/authRateLimiters.js
// Rate limits for unauthenticated auth endpoints, to stop password guessing,
// OTP brute force (a 6-digit code has only 1,000,000 values) and email/SMS flooding.
const rateLimit = require('express-rate-limit');

const message = (text) => ({ success: false, error: 'Too many requests', message: text });

// Key on IP + the email being targeted, so one attacker cannot spread guesses
// across many IPs for the same account without also hitting the per-IP limit.
const ipAndEmail = (req) => {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    return `${req.ip}|${email}`;
};

const common = { standardHeaders: true, legacyHeaders: false };

// Password login: 10 attempts per 15 minutes per IP+email.
const loginLimiter = rateLimit({
    ...common,
    windowMs: 15 * 60 * 1000,
    max: 10,
    keyGenerator: ipAndEmail,
    message: message('Too many login attempts. Please wait 15 minutes and try again.'),
});

// OTP / code verification: 5 attempts per 15 minutes per IP+email.
const otpVerifyLimiter = rateLimit({
    ...common,
    windowMs: 15 * 60 * 1000,
    max: 5,
    keyGenerator: ipAndEmail,
    message: message('Too many code attempts. Please wait 15 minutes and request a new code.'),
});

// Anything that sends an email/SMS (signup, resend, reset requests): 5 per hour per IP+email.
const messageSendLimiter = rateLimit({
    ...common,
    windowMs: 60 * 60 * 1000,
    max: 5,
    keyGenerator: ipAndEmail,
    message: message('Too many requests. Please wait an hour before trying again.'),
});

// Token refresh: every signed-in user calls this about every 15 minutes and the
// body has no email, so it is keyed per IP with room for many users behind one
// mobile-carrier IP (carrier-grade NAT is common on Nigerian networks).
const refreshLimiter = rateLimit({
    ...common,
    windowMs: 15 * 60 * 1000,
    max: 300,
    message: message('Too many session refreshes. Please sign in again.'),
});

// Broad per-IP ceiling for all auth endpoints combined (sized for shared carrier IPs).
const authIpLimiter = rateLimit({
    ...common,
    windowMs: 15 * 60 * 1000,
    max: 600,
    message: message('Too many requests from this network. Please try again later.'),
});

// Whole-API per-IP ceiling, generous enough for many users behind one carrier IP.
const apiLimiter = rateLimit({
    ...common,
    windowMs: 15 * 60 * 1000,
    max: 5000,
    message: message('Too many requests from this network. Please try again later.'),
});

module.exports = { loginLimiter, otpVerifyLimiter, messageSendLimiter, refreshLimiter, authIpLimiter, apiLimiter };
