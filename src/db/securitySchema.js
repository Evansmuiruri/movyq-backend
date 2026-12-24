/**
 * Session revocation. A login token carries the time it was issued. If it was issued before users.tokens_valid_after
 * it is refused. That column moves forward when a password changes (database trigger) or when the owner chooses
 * "Sign out of all devices". Additive only.
 */
function migrateSecurity(db) {
    const cols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
    if (!cols.includes('tokens_valid_after')) {
        db.exec('ALTER TABLE users ADD COLUMN tokens_valid_after INTEGER NOT NULL DEFAULT 0');
    }
    if (!cols.includes('token_version')) {
        db.exec('ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 0');
    }
    db.exec(`
        CREATE TRIGGER IF NOT EXISTS trg_users_password_changed
        AFTER UPDATE OF password_hash ON users
        WHEN NEW.password_hash IS NOT OLD.password_hash
        BEGIN
            UPDATE users
            SET tokens_valid_after = CAST(strftime('%s', 'now') AS INTEGER),
                token_version = token_version + 1
            WHERE id = NEW.id;
        END;
    `);
}

module.exports = { migrateSecurity };
