/**
 * Sign-up is two steps: the details are saved here with a hashed code, the code is emailed, and the real account
 * is only created once the right code comes back. Nothing here touches the users table. Additive only.
 */
function migrateEmailVerification(db) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS pending_signups (
            email TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            password_hash TEXT NOT NULL,
            activation_key TEXT,
            device_id TEXT,
            device_name TEXT,
            device_type TEXT,
            code_hash TEXT NOT NULL,
            expires_at INTEGER NOT NULL,
            attempts INTEGER NOT NULL DEFAULT 0,
            sends INTEGER NOT NULL DEFAULT 1,
            first_sent_at INTEGER NOT NULL,
            last_sent_at INTEGER NOT NULL
        )
    `);
    db.exec(`
        CREATE TABLE IF NOT EXISTS password_resets (
            email TEXT PRIMARY KEY,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            code_hash TEXT NOT NULL,
            expires_at INTEGER NOT NULL,
            attempts INTEGER NOT NULL DEFAULT 0,
            sends INTEGER NOT NULL DEFAULT 1,
            first_sent_at INTEGER NOT NULL,
            last_sent_at INTEGER NOT NULL
        )
    `);
}

module.exports = { migrateEmailVerification };
