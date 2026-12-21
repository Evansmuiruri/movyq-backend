const express = require('express');
const jwt = require('jsonwebtoken');
const { getDb } = require('../db');
const { getConfig } = require('../db/adminSchema');

const router = express.Router();

const clean = (v, max = 80) => (v === undefined || v === null ? null : String(v).slice(0, max));
const INSTALL_ID = /^[A-Za-z0-9_-]{8,64}$/;
const PLATFORMS = ['android', 'ios', 'web'];

/** The app may send its normal login token; if it is valid we link the install to that account. */
function optionalUserId(req) {
    const header = req.headers['authorization'] || '';
    if (!header.startsWith('Bearer ')) return null;
    try {
        const decoded = jwt.verify(header.slice(7), process.env.JWT_SECRET);
        return decoded && decoded.id ? Number(decoded.id) : null;
    } catch (e) {
        return null;
    }
}

/** What the app should do about its own version: nothing, suggest an update, or require one. */
function updateDecision(cfg, versionCode) {
    const latest = parseInt(cfg.latest_version_code, 10) || 0;
    const min = parseInt(cfg.min_version_code, 10) || 0;
    let status = 'none';
    if (versionCode > 0 && versionCode < min) status = 'required';
    else if (versionCode > 0 && versionCode < latest) status = 'optional';
    return {
        status,
        latest_version_name: cfg.latest_version_name,
        latest_version_code: latest,
        message: cfg.update_message,
        url: cfg.update_url,
    };
}

/**
 * POST /api/app/ping  (public)
 * Called when the app opens or comes back to the foreground. Registers a new install the first time,
 * counts later opens, and answers with the update decision for the version that is running.
 */
router.post('/ping', (req, res) => {
    const b = req.body || {};
    if (!INSTALL_ID.test(String(b.install_id || ''))) {
        return res.status(400).json({ error: 'Invalid install id' });
    }
    const platform = PLATFORMS.includes(b.platform) ? b.platform : 'unknown';
    const versionCode = Math.max(0, parseInt(b.version_code, 10) || 0);
    const appVersion = clean(b.app_version, 30);
    const userId = optionalUserId(req);

    try {
        const db = getDb();
        const existing = db.prepare('SELECT * FROM app_installs WHERE install_id = ?').get(b.install_id);
        const today = new Date().toISOString().slice(0, 10);

        if (!existing) {
            db.prepare(`
                INSERT INTO app_installs (install_id, platform, app_version, version_code, device_model, os_version, user_id)
                VALUES (?, ?, ?, ?, ?, ?, ?)
            `).run(b.install_id, platform, appVersion, versionCode, clean(b.device_model), clean(b.os_version, 30), userId);
            db.prepare('INSERT INTO app_install_events (install_id, event, app_version) VALUES (?, ?, ?)')
                .run(b.install_id, 'first_open', appVersion);
        } else {
            db.prepare(`
                UPDATE app_installs
                SET last_seen = CURRENT_TIMESTAMP, open_count = open_count + 1,
                    platform = ?, app_version = ?, version_code = ?,
                    device_model = COALESCE(?, device_model), os_version = COALESCE(?, os_version),
                    user_id = COALESCE(?, user_id)
                WHERE install_id = ?
            `).run(platform, appVersion, versionCode, clean(b.device_model), clean(b.os_version, 30), userId, b.install_id);
            if (existing.version_code !== versionCode && versionCode > 0) {
                db.prepare('INSERT INTO app_install_events (install_id, event, app_version) VALUES (?, ?, ?)')
                    .run(b.install_id, existing.version_code < versionCode ? 'updated' : 'downgraded', appVersion);
            }
        }
        db.prepare('INSERT OR IGNORE INTO app_daily_active (day, install_id) VALUES (?, ?)').run(today, b.install_id);

        res.json({ ok: true, update: updateDecision(getConfig(db), versionCode) });
    } catch (err) {
        // Tracking must never get in the way of the app.
        console.error('App ping error:', err.message);
        res.json({ ok: false, update: { status: 'none' } });
    }
});

/** GET /api/app/config?version_code=12  (public) – version check without registering anything. */
router.get('/config', (req, res) => {
    try {
        const versionCode = Math.max(0, parseInt(req.query.version_code, 10) || 0);
        res.json({ update: updateDecision(getConfig(getDb()), versionCode) });
    } catch (err) {
        res.json({ update: { status: 'none' } });
    }
});

module.exports = router;
module.exports.updateDecision = updateDecision;
