const {
    assertProductionSecrets,
    safeEqual,
    safeOrderBy,
    productionSafeOrigins,
    REQUIRED_PRODUCTION_SECRETS,
} = require('..');

const ORIGINAL_ENV = { ...process.env };

afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
});

const strong = (n = 48) => 'x'.repeat(n);

function setAllSecrets() {
    for (const name of REQUIRED_PRODUCTION_SECRETS) process.env[name] = strong();
    process.env.SYSTEM_ENCRYPTION_KEY = 'a'.repeat(64);
}

describe('assertProductionSecrets', () => {
    test('does nothing outside production', () => {
        process.env.NODE_ENV = 'development';
        for (const name of REQUIRED_PRODUCTION_SECRETS) delete process.env[name];
        expect(() => assertProductionSecrets()).not.toThrow();
    });

    test('passes in production when every secret is strong', () => {
        process.env.NODE_ENV = 'production';
        setAllSecrets();
        expect(() => assertProductionSecrets()).not.toThrow();
    });

    test('refuses to start in production when a secret is missing', () => {
        process.env.NODE_ENV = 'production';
        setAllSecrets();
        delete process.env.URL_SIGNING_SECRET;
        expect(() => assertProductionSecrets()).toThrow(/URL_SIGNING_SECRET is not set/);
    });

    test('refuses a short secret', () => {
        process.env.NODE_ENV = 'production';
        setAllSecrets();
        process.env.JWT_SECRET = 'short';
        expect(() => assertProductionSecrets()).toThrow(/JWT_SECRET is shorter/);
    });

    test('refuses an encryption key that is not 64 hex characters', () => {
        process.env.NODE_ENV = 'production';
        setAllSecrets();
        process.env.SYSTEM_ENCRYPTION_KEY = 'z'.repeat(64);
        expect(() => assertProductionSecrets()).toThrow(/64 hex characters/);
    });
});

describe('safeEqual', () => {
    test('matches identical strings', () => {
        expect(safeEqual('abc123', 'abc123')).toBe(true);
    });

    test('rejects different strings and different lengths', () => {
        expect(safeEqual('abc123', 'abc124')).toBe(false);
        expect(safeEqual('abc', 'abcd')).toBe(false);
    });

    test('never treats two missing values as equal', () => {
        expect(safeEqual(undefined, undefined)).toBe(false);
        expect(safeEqual('', '')).toBe(false);
        expect(safeEqual('undefined', undefined)).toBe(false);
    });
});

describe('safeOrderBy', () => {
    const columns = new Set(['createdAt', 'fileName', 'eventTimestamp']);
    function fakeQueryBuilder() {
        return {
            expressionMap: {
                findAliasByName: () => ({
                    metadata: { findColumnWithPropertyName: (name) => (columns.has(name) ? {} : undefined) },
                }),
            },
            orderBy: jest.fn(function orderBy() { return this; }),
        };
    }

    test('uses a real column', () => {
        const qb = fakeQueryBuilder();
        safeOrderBy(qb, 'file', 'fileName', 'asc');
        expect(qb.orderBy).toHaveBeenCalledWith('file.fileName', 'ASC');
    });

    test('falls back when the column does not exist', () => {
        const qb = fakeQueryBuilder();
        safeOrderBy(qb, 'file', 'password', 'DESC');
        expect(qb.orderBy).toHaveBeenCalledWith('file.createdAt', 'DESC');
    });

    test('blocks SQL injection in the sort field', () => {
        const qb = fakeQueryBuilder();
        safeOrderBy(qb, 'file', 'id; DROP TABLE users; --', 'DESC');
        expect(qb.orderBy).toHaveBeenCalledWith('file.createdAt', 'DESC');
        safeOrderBy(qb, 'file', '(SELECT "passwordHash" FROM users LIMIT 1)', 'DESC');
        expect(qb.orderBy).toHaveBeenLastCalledWith('file.createdAt', 'DESC');
    });

    test('only allows ASC or DESC', () => {
        const qb = fakeQueryBuilder();
        safeOrderBy(qb, 'file', 'fileName', 'DESC; DELETE FROM users');
        expect(qb.orderBy).toHaveBeenCalledWith('file.fileName', 'DESC');
    });

    test('uses the given fallback column', () => {
        const qb = fakeQueryBuilder();
        safeOrderBy(qb, 'audit', undefined, undefined, 'eventTimestamp');
        expect(qb.orderBy).toHaveBeenCalledWith('audit.eventTimestamp', 'DESC');
    });
});

describe('productionSafeOrigins', () => {
    const origins = ['http://localhost:3000', '*', 'https://cosmicforge-healthnet.com', 'http://127.0.0.1:5173'];

    test('keeps everything outside production', () => {
        process.env.NODE_ENV = 'development';
        expect(productionSafeOrigins(origins)).toEqual(origins);
    });

    test('drops localhost and the wildcard in production', () => {
        process.env.NODE_ENV = 'production';
        expect(productionSafeOrigins(origins)).toEqual(['https://cosmicforge-healthnet.com']);
    });
});
