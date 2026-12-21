const jwt = require('jsonwebtoken');
const { getDb } = require('../db');

/** Emails listed in ADMIN_EMAILS (comma separated) are administrators, even if users.is_admin is not set yet. */
function adminEmails() {
    return String(process.env.ADMIN_EMAILS || '')
        .split(',')
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean);
}

function isAdminUser(user) {
    if (!user) return false;
    return user.is_admin === 1 || adminEmails().includes(String(user.email || '').toLowerCase());
}

/** Admin tokens are separate from app tokens (adm: true, short life) and are re-checked against the database. */
function signAdminToken(user) {
    return jwt.sign({ id: user.id, adm: true }, process.env.JWT_SECRET, {
        expiresIn: process.env.ADMIN_JWT_EXPIRES_IN || '8h',
    });
}

function requireAdmin(req, res, next) {
    const header = req.headers['authorization'] || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) return res.status(401).json({ error: 'Admin sign-in required.' });
    try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        if (!decoded.adm) return res.status(403).json({ error: 'Not an admin session.' });
        const user = getDb().prepare('SELECT id, name, email, is_admin FROM users WHERE id = ?').get(decoded.id);
        if (!isAdminUser(user)) return res.status(403).json({ error: 'Admin access has been removed.' });
        req.admin = user;
        next();
    } catch (err) {
        return res.status(401).json({ error: 'Admin session expired. Please sign in again.' });
    }
}

/** Tiny in-memory brake on admin sign-in attempts (per IP): 8 tries per 15 minutes. */
const attempts = new Map();
function adminLoginLimiter(req, res, next) {
    const key = req.ip || 'unknown';
    const now = Date.now();
    const recent = (attempts.get(key) || []).filter((t) => now - t < 15 * 60 * 1000);
    if (recent.length >= 8) {
        return res.status(429).json({ error: 'Too many sign-in attempts. Try again in a few minutes.' });
    }
    recent.push(now);
    attempts.set(key, recent);
    next();
}

module.exports = { requireAdmin, signAdminToken, isAdminUser, adminLoginLimiter, adminEmails };
