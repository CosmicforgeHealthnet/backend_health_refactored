#!/usr/bin/env node
/**
 * One-time setup for a brand-new, EMPTY database.
 *
 * The historical migrations in src/migrations were written against a database
 * that already had tables, so they cannot build a fresh one (they fail at
 * AddMessageReactions20250611094500: relation "chat_messages" does not exist).
 *
 * This script instead:
 *   1. creates the full current schema from the TypeORM entities,
 *   2. adds columns that raw SQL expects but the entities do not declare,
 *   3. records every existing migration as already applied ("fake" run),
 *      so future migrations run normally on top of this baseline.
 *
 * It refuses to touch a database that already has tables.
 *
 * Usage (inside the backend container):  node scripts/bootstrap-empty-db.js
 */
require('reflect-metadata');
const AppDataSource = require('../src/config/database');

// Columns used by raw SQL elsewhere in the code but missing from the entities.
const EXTRA_COLUMNS_SQL = [
    'ALTER TABLE chat_rooms ADD COLUMN IF NOT EXISTS "lastActivityAt" TIMESTAMPTZ',
];

async function main() {
    await AppDataSource.initialize();
    const db = AppDataSource.options.database;

    const [{ count }] = await AppDataSource.query(
        "SELECT count(*)::int AS count FROM information_schema.tables WHERE table_schema = 'public'"
    );
    if (count > 0) {
        throw new Error(`Database "${db}" already has ${count} tables. This script only runs on an empty database.`);
    }

    console.log(`Creating schema in "${db}" from entities...`);
    await AppDataSource.synchronize();

    for (const sql of EXTRA_COLUMNS_SQL) {
        await AppDataSource.query(sql);
    }

    console.log('Recording existing migrations as already applied...');
    // runMigrations() does not return faked migrations, so count the table afterwards.
    await AppDataSource.runMigrations({ fake: true, transaction: 'all' });

    const [{ tables }] = await AppDataSource.query(
        "SELECT count(*)::int AS tables FROM information_schema.tables WHERE table_schema = 'public'"
    );
    const [{ applied }] = await AppDataSource.query('SELECT count(*)::int AS applied FROM migrations');
    console.log(`Done: ${tables} tables created, ${applied} of ${AppDataSource.migrations.length} migrations marked as applied.`);
    await AppDataSource.destroy();
}

main().catch(async (err) => {
    console.error('BOOTSTRAP FAILED:', err.message);
    try { await AppDataSource.destroy(); } catch { /* ignore */ }
    process.exit(1);
});
