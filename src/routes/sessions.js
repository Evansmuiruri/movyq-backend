const express = require('express');
const { getDb } = require('../db');

const router = express.Router();

/**
 * POST /api/security/sign-out-everywhere
 * Ends every login this owner has, on every phone, including the one making the request.
 */
router.post('/sign-out-everywhere', (req, res) => {
    try {
        const db = getDb();
        if (req.user.role === 'staff') return res.status(403).json({ error: 'Only the account owner can do this.' });
        db.prepare(`
            UPDATE users
            SET tokens_valid_after = CAST(strftime('%s', 'now') AS INTEGER) + 1,
                token_version = token_version + 1
            WHERE id = ?
        `).run(req.user.id);
        db.prepare('UPDATE user_devices SET is_active = 0 WHERE user_id = ?').run(req.user.id);
        db.prepare('INSERT INTO audit_logs (user_id, action, module, details, status) VALUES (?, ?, ?, ?, ?)')
            .run(req.user.id, 'sign_out_everywhere', 'security', '{}', 'success');
        res.json({ success: true, message: 'Signed out of all devices. Please sign in again.' });
    } catch (err) {
        console.error('Sign out everywhere error:', err.message);
        res.status(500).json({ error: 'Could not sign out of all devices' });
    }
});

module.exports = router;
