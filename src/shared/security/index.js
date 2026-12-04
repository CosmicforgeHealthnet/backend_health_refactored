// src/shared/security/index.js
// Small, dependency-free security helpers shared across features.
const crypto = require('node:crypto');

const isProduction = () => process.env.NODE_ENV === 'production';

/**
 * Secrets the server must have in production. Each one protects something
 * that silently falls back to an insecure behaviour when it is missing.
 */
const REQUIRED_PRODUCTION_SECRETS = [
    'JWT_SECRET',            // signs every access/refresh token
    'URL_SIGNING_SECRET',    // signs document download links
    'SYSTEM_ENCRYPTION_KEY', // encrypts stored data; must be stable across restarts
    'AUDIT_SIGNING_KEY',     // signs audit log entries
    'REPORT_SIGNING_KEY',    // signs compliance reports
];

const MIN_SECRET_LENGTH = 32;

/**
 * Throw at startup if a production secret is missing or too short, so the
 * server refuses to boot instead of running with a guessable default.
 */
function assertProductionSecrets() {
    if (!isProduction()) return;

    const problems = [];
    for (const name of REQUIRED_PRODUCTION_SECRETS) {
        const value = process.env[name];
        if (!value) problems.push(`${name} is not set`);
        else if (value.length < MIN_SECRET_LENGTH) problems.push(`${name} is shorter than ${MIN_SECRET_LENGTH} characters`);
    }

    // Used directly as an AES-256 key in hex, so it must be exactly 32 bytes.
    const encryptionKey = process.env.SYSTEM_ENCRYPTION_KEY;
    if (encryptionKey && !/^[0-9a-fA-F]{64}$/.test(encryptionKey)) {
        problems.push('SYSTEM_ENCRYPTION_KEY must be exactly 64 hex characters (generate with: openssl rand -hex 32)');
    }

    if (problems.length) {
        throw new Error(`Refusing to start in production: ${problems.join('; ')}`);
    }
}

/**
 * Return a required secret, or throw. Use instead of `process.env.X || 'default'`.
 */
function requireSecret(name) {
    const value = process.env[name];
    if (!value) throw new Error(`${name} is not configured`);
    return value;
}

/**
 * Constant-time string comparison. Returns false (never throws) when either
 * value is missing, so a missing secret can never compare equal to a missing header.
 */
function safeEqual(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
    const bufA = Buffer.from(a);
    const bufB = Buffer.from(b);
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}

const SORT_FIELD_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/**
 * Apply ORDER BY safely. TypeORM's orderBy() inserts the column text into SQL
 * as-is, so a user-supplied sort field must be validated first. The field is
 * accepted only if it is a plain identifier AND a real column of the entity
 * behind `alias`; otherwise `fallback` is used.
 */
function safeOrderBy(queryBuilder, alias, sortBy, sortOrder, fallback = 'createdAt') {
    let field = fallback;

    if (typeof sortBy === 'string' && SORT_FIELD_PATTERN.test(sortBy)) {
        let metadata = null;
        try {
            metadata = queryBuilder.expressionMap.findAliasByName(alias).metadata;
        } catch {
            metadata = null;
        }
        if (metadata && metadata.findColumnWithPropertyName(sortBy)) {
            field = sortBy;
        }
    }

    const order = String(sortOrder || 'DESC').toUpperCase() === 'ASC' ? 'ASC' : 'DESC';
    return queryBuilder.orderBy(`${alias}.${field}`, order);
}

/**
 * Remove development-only CORS origins (localhost and the '*' wildcard) in production.
 */
function productionSafeOrigins(origins) {
    if (!isProduction()) return origins;
    return origins.filter((origin) => origin && origin !== '*' && !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin));
}

module.exports = {
    REQUIRED_PRODUCTION_SECRETS,
    assertProductionSecrets,
    requireSecret,
    safeEqual,
    safeOrderBy,
    productionSafeOrigins,
    isProduction,
};
