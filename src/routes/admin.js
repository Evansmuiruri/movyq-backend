const express = require('express');
const bcrypt = require('bcrypt');
const { getDb } = require('../db');
const { getConfig } = require('../db/adminSchema');
const { requireAdmin, signAdminToken, isAdminUser, adminLoginLimiter } = require('../middleware/admin');

const router = express.Router();

const audit = (userId, action, details, status = 'success') => {
    try {
        getDb().prepare('INSERT INTO audit_logs (user_id, action, module, details, status) VALUES (?, ?, ?, ?, ?)')
            .run(userId || null, action, 'admin', JSON.stringify(details || {}), status);
    } catch (e) { /* auditing must not break the request */ }
};

/** COUNT(*) that returns 0 instead of throwing if a table is missing on an older database. */
const count = (sql, ...params) => {
    try { return getDb().prepare(sql).get(...params).n; } catch (e) { return 0; }
};

// ============================================
// SIGN IN
// ============================================
router.post('/login', adminLoginLimiter, async (req, res) => {
    const { email, password } = req.body || {};
    if (!email || !password) return res.status(400).json({ error: 'Email and password are required' });
    try {
        const user = getDb().prepare('SELECT * FROM users WHERE email = ?').get(String(email));
        const ok = user && await bcrypt.compare(String(password), user.password_hash);
        if (!ok || !isAdminUser(user)) {
            audit(user ? user.id : null, 'admin_login_failed', { email: String(email).slice(0, 120) }, 'failure');
            // Same message for "wrong password" and "not an admin" so the page does not reveal which emails exist.
            return res.status(401).json({ error: 'Invalid credentials or no admin access.' });
        }
        audit(user.id, 'admin_login', {});
        res.json({ token: signAdminToken(user), admin: { id: user.id, name: user.name, email: user.email } });
    } catch (err) {
        console.error('Admin login error:', err.message);
        res.status(500).json({ error: 'Sign-in failed' });
    }
});

// Everything below needs an admin session (requireAdmin is on each route)

router.get('/me', requireAdmin, (req, res) => res.json({ admin: req.admin }));

// ============================================
// OVERVIEW (numbers for the top of the dashboard)
// ============================================
router.get('/overview', requireAdmin, (req, res) => {
    const db = getDb();
    const cfg = getConfig(db);
    const inactiveDays = Math.max(1, parseInt(cfg.inactive_days, 10) || 30);
    const since = (d) => `datetime('now', '-${d} days')`;

    const installs = {
        total: count('SELECT COUNT(*) AS n FROM app_installs'),
        new_today: count(`SELECT COUNT(*) AS n FROM app_installs WHERE first_seen >= ${since(1)}`),
        new_7d: count(`SELECT COUNT(*) AS n FROM app_installs WHERE first_seen >= ${since(7)}`),
        new_30d: count(`SELECT COUNT(*) AS n FROM app_installs WHERE first_seen >= ${since(30)}`),
        active_1d: count(`SELECT COUNT(*) AS n FROM app_installs WHERE last_seen >= ${since(1)}`),
        active_7d: count(`SELECT COUNT(*) AS n FROM app_installs WHERE last_seen >= ${since(7)}`),
        active_30d: count(`SELECT COUNT(*) AS n FROM app_installs WHERE last_seen >= ${since(30)}`),
        // The app cannot tell the server it was removed. An install that has gone quiet for a long time is the best signal we have.
        inactive: count(`SELECT COUNT(*) AS n FROM app_installs WHERE last_seen < ${since(inactiveDays)}`),
        inactive_days: inactiveDays,
    };
    const by_version = db.prepare(`
        SELECT COALESCE(app_version, 'unknown') AS label, version_code, COUNT(*) AS n
        FROM app_installs GROUP BY app_version, version_code ORDER BY version_code DESC, n DESC LIMIT 12
    `).all();
    const by_platform = db.prepare('SELECT platform AS label, COUNT(*) AS n FROM app_installs GROUP BY platform ORDER BY n DESC').all();
    const by_device = db.prepare(`
        SELECT COALESCE(device_model, 'unknown') AS label, COUNT(*) AS n
        FROM app_installs WHERE platform = 'android' GROUP BY device_model ORDER BY n DESC LIMIT 8
    `).all();

    const users = {
        total: count('SELECT COUNT(*) AS n FROM users'),
        new_7d: count(`SELECT COUNT(*) AS n FROM users WHERE created_at >= ${since(7)}`),
        new_30d: count(`SELECT COUNT(*) AS n FROM users WHERE created_at >= ${since(30)}`),
        logged_in_7d: count(`SELECT COUNT(DISTINCT user_id) AS n FROM audit_logs WHERE action = 'login' AND created_at >= ${since(7)}`),
        staff_accounts: count('SELECT COUNT(*) AS n FROM staff_accounts'),
    };

    // Record counts only. Amounts and personal details are never summarised here.
    const records = {
        personal_transactions: count('SELECT COUNT(*) AS n FROM transactions'),
        businesses: count('SELECT COUNT(*) AS n FROM businesses'),
        pos_sales: count('SELECT COUNT(*) AS n FROM sales'),
        business_transactions: count('SELECT COUNT(*) AS n FROM business_transactions'),
        farms: count('SELECT COUNT(*) AS n FROM farms'),
        farm_seasons: count('SELECT COUNT(*) AS n FROM farm_seasons'),
        livestock: count('SELECT COUNT(*) AS n FROM animals'),
        milk_records: count('SELECT COUNT(*) AS n FROM milk_production'),
        reports_generated: count('SELECT COUNT(*) AS n FROM generated_reports'),
    };

    const failed = (actions) => count(
        `SELECT COUNT(*) AS n FROM audit_logs WHERE action IN (${actions.map(() => '?').join(',')}) AND created_at >= datetime('now', '-1 day')`, ...actions);
    const security = {
        failed_logins_24h: failed(['login_failed']),
        failed_admin_logins_24h: failed(['admin_login_failed']),
        lockouts_24h: failed(['login_locked']),
    };

    res.json({ generated_at: new Date().toISOString(), installs, by_version, by_platform, by_device, users, records, security });
});

// ============================================
// DAILY SERIES (charts)
// ============================================
router.get('/series', requireAdmin, (req, res) => {
    const db = getDb();
    const days = Math.min(180, Math.max(7, parseInt(req.query.days, 10) || 30));
    const from = `datetime('now', '-${days - 1} days')`;

    const toMap = (rows) => Object.fromEntries(rows.map((r) => [r.day, r.n]));
    const newInstalls = toMap(db.prepare(`SELECT date(first_seen) AS day, COUNT(*) AS n FROM app_installs WHERE date(first_seen) >= date(${from}) GROUP BY day`).all());
    const active = toMap(db.prepare(`SELECT day, COUNT(*) AS n FROM app_daily_active WHERE day >= date(${from}) GROUP BY day`).all());
    const newUsers = toMap(db.prepare(`SELECT date(created_at) AS day, COUNT(*) AS n FROM users WHERE date(created_at) >= date(${from}) GROUP BY day`).all());

    const series = [];
    for (let i = days - 1; i >= 0; i -= 1) {
        const day = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
        series.push({ day, new_installs: newInstalls[day] || 0, active_installs: active[day] || 0, new_users: newUsers[day] || 0 });
    }
    res.json({ days, series });
});

// ============================================
// INSTALLS LIST
// ============================================
router.get('/installs', requireAdmin, (req, res) => {
    const db = getDb();
    const cfg = getConfig(db);
    const inactiveDays = Math.max(1, parseInt(cfg.inactive_days, 10) || 30);
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = 25;
    const where = [];
    const params = [];

    if (req.query.status === 'inactive') where.push(`i.last_seen < datetime('now', '-${inactiveDays} days')`);
    if (req.query.status === 'active') where.push(`i.last_seen >= datetime('now', '-${inactiveDays} days')`);
    if (['android', 'ios', 'web'].includes(req.query.platform)) { where.push('i.platform = ?'); params.push(req.query.platform); }
    if (req.query.q) {
        where.push('(i.device_model LIKE ? OR i.app_version LIKE ? OR u.email LIKE ? OR u.name LIKE ?)');
        const like = `%${String(req.query.q).slice(0, 60)}%`;
        params.push(like, like, like, like);
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const from = 'FROM app_installs i LEFT JOIN users u ON u.id = i.user_id';

    const total = db.prepare(`SELECT COUNT(*) AS n ${from} ${clause}`).get(...params).n;
    const rows = db.prepare(`
        SELECT i.id, substr(i.install_id, 1, 8) AS short_id, i.platform, i.app_version, i.version_code, i.device_model, i.os_version,
               i.first_seen, i.last_seen, i.open_count, u.name AS user_name, u.email AS user_email,
               CASE WHEN i.last_seen < datetime('now', '-${inactiveDays} days') THEN 'inactive' ELSE 'active' END AS status
        ${from} ${clause} ORDER BY i.last_seen DESC LIMIT ? OFFSET ?
    `).all(...params, limit, (page - 1) * limit);

    res.json({ page, pages: Math.max(1, Math.ceil(total / limit)), total, inactive_days: inactiveDays, installs: rows });
});

// ============================================
// USERS LIST (account level, no passwords, no financial amounts)
// ============================================
router.get('/users', requireAdmin, (req, res) => {
    const db = getDb();
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = 25;
    const params = [];
    let clause = '';
    if (req.query.q) {
        clause = 'WHERE (u.name LIKE ? OR u.email LIKE ?)';
        const like = `%${String(req.query.q).slice(0, 60)}%`;
        params.push(like, like);
    }
    const total = db.prepare(`SELECT COUNT(*) AS n FROM users u ${clause}`).get(...params).n;
    const rows = db.prepare(`
        SELECT u.id, u.name, u.email, u.created_at, u.is_admin,
               (SELECT MAX(created_at) FROM audit_logs a WHERE a.user_id = u.id AND a.action = 'login') AS last_login,
               (SELECT COUNT(*) FROM transactions t WHERE t.user_id = u.id) AS personal_records,
               (SELECT COUNT(*) FROM businesses b WHERE b.user_id = u.id) AS businesses,
               (SELECT COUNT(*) FROM farms f WHERE f.user_id = u.id) AS farms,
               (SELECT COUNT(*) FROM animals an WHERE an.user_id = u.id) AS livestock,
               (SELECT COUNT(*) FROM app_installs i WHERE i.user_id = u.id) AS installs
        FROM users u ${clause} ORDER BY u.created_at DESC LIMIT ? OFFSET ?
    `).all(...params, limit, (page - 1) * limit);
    res.json({ page, pages: Math.max(1, Math.ceil(total / limit)), total, users: rows });
});

// ============================================
// RECENT ACTIVITY
// ============================================
router.get('/activity', requireAdmin, (req, res) => {
    const rows = getDb().prepare(`
        SELECT a.id, a.action, a.module, a.status, a.created_at, u.email AS user_email
        FROM audit_logs a LEFT JOIN users u ON u.id = a.user_id
        ORDER BY a.id DESC LIMIT 60
    `).all();
    const events = getDb().prepare(`
        SELECT id, substr(install_id, 1, 8) AS short_id, event, app_version, created_at
        FROM app_install_events ORDER BY id DESC LIMIT 30
    `).all();
    res.json({ audit: rows, install_events: events });
});

// ============================================
// APP VERSION / UPDATE SETTINGS
// ============================================
const CONFIG_RULES = {
    latest_version_code: (v) => /^\d{1,9}$/.test(v),
    latest_version_name: (v) => /^[0-9A-Za-z.\-+]{1,30}$/.test(v),
    min_version_code: (v) => /^\d{1,9}$/.test(v),
    update_url: (v) => /^https:\/\/[^\s]{4,300}$/.test(v),
    update_message: (v) => v.length >= 1 && v.length <= 300,
    inactive_days: (v) => /^\d{1,3}$/.test(v) && Number(v) >= 1,
};

router.get('/config', requireAdmin, (req, res) => res.json({ config: getConfig(getDb()) }));

router.put('/config', requireAdmin, (req, res) => {
    const db = getDb();
    const body = req.body || {};
    const errors = [];
    const updates = {};
    Object.keys(CONFIG_RULES).forEach((key) => {
        if (body[key] === undefined) return;
        const value = String(body[key]).trim();
        if (!CONFIG_RULES[key](value)) errors.push(key); else updates[key] = value;
    });
    if (errors.length) return res.status(400).json({ error: `Invalid value for: ${errors.join(', ')}` });

    const merged = { ...getConfig(db), ...updates };
    if (Number(merged.min_version_code) > Number(merged.latest_version_code)) {
        return res.status(400).json({ error: 'The minimum version cannot be higher than the latest version.' });
    }
    const save = db.prepare(`
        INSERT INTO app_config (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
    `);
    db.transaction(() => Object.entries(updates).forEach(([k, v]) => save.run(k, v)))();
    audit(req.admin.id, 'admin_config_update', updates);
    res.json({ config: getConfig(db) });
});

module.exports = router;
