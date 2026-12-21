/**
 * Tables used by the admin dashboard: app installs, daily activity and remotely managed app settings.
 * Everything here is additive (CREATE TABLE IF NOT EXISTS), so no existing table or module is touched.
 */
const DEFAULT_CONFIG = {
    latest_version_code: '1',
    latest_version_name: '1.0.0',
    min_version_code: '1',
    update_url: 'https://play.google.com/store/apps/details?id=com.movyq.app',
    update_message: 'A new version of MovyQ is available with fixes and improvements.',
    inactive_days: '30',
};

function migrateAdminTables(db) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS app_installs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            install_id TEXT UNIQUE NOT NULL,
            platform TEXT NOT NULL DEFAULT 'unknown',
            app_version TEXT,
            version_code INTEGER NOT NULL DEFAULT 0,
            device_model TEXT,
            os_version TEXT,
            user_id INTEGER,
            first_seen TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            last_seen TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            open_count INTEGER NOT NULL DEFAULT 1
        );

        CREATE TABLE IF NOT EXISTS app_daily_active (
            day TEXT NOT NULL,
            install_id TEXT NOT NULL,
            PRIMARY KEY (day, install_id)
        );

        CREATE TABLE IF NOT EXISTS app_install_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            install_id TEXT NOT NULL,
            event TEXT NOT NULL,
            app_version TEXT,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE IF NOT EXISTS app_config (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL,
            updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );

        -- When an account is deleted, keep the anonymous install record but cut the link to the person.
        CREATE TRIGGER IF NOT EXISTS trg_app_installs_user_deleted
        AFTER DELETE ON users
        BEGIN
            UPDATE app_installs SET user_id = NULL WHERE user_id = OLD.id;
        END;

        CREATE INDEX IF NOT EXISTS idx_app_installs_last_seen ON app_installs(last_seen);
        CREATE INDEX IF NOT EXISTS idx_app_installs_first_seen ON app_installs(first_seen);
        CREATE INDEX IF NOT EXISTS idx_app_daily_day ON app_daily_active(day);
        CREATE INDEX IF NOT EXISTS idx_app_events_created ON app_install_events(created_at);
    `);

    const insert = db.prepare('INSERT OR IGNORE INTO app_config (key, value) VALUES (?, ?)');
    Object.entries(DEFAULT_CONFIG).forEach(([k, v]) => insert.run(k, v));
}

function getConfig(db) {
    const rows = db.prepare('SELECT key, value FROM app_config').all();
    const cfg = { ...DEFAULT_CONFIG };
    rows.forEach((r) => { cfg[r.key] = r.value; });
    return cfg;
}

module.exports = { migrateAdminTables, getConfig, DEFAULT_CONFIG };
