/**
 * Extra protections that sit in front of the existing routes (no route or module code is changed):
 *  - loginGuard:      locks owner sign-in after repeated wrong passwords, per email + IP and per email overall
 *  - registerGuard:   slows mass account creation from one address
 *  - passwordPolicy:  rejects weak or very common passwords when one is being set
 *  - apiHardening:    stops browsers and proxies from caching API answers
 */
const jwt = require('jsonwebtoken');
const { getDb } = require('../db');

const WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILS_PER_IP_EMAIL = 5;   // same address + same email
const MAX_FAILS_PER_EMAIL = 10;     // any address, same email (slows down distributed guessing)
const MAX_REGISTRATIONS_PER_HOUR = 10;

const failsByIpEmail = new Map();
const failsByEmail = new Map();
const registrations = new Map();

const recent = (map, key, now, windowMs) => (map.get(key) || []).filter((t) => now - t < windowMs);
const push = (map, key, now, windowMs) => { const r = recent(map, key, now, windowMs); r.push(now); map.set(key, r); return r.length; };

// Forget old entries so the maps cannot grow forever.
const sweep = setInterval(() => {
    const now = Date.now();
    [[failsByIpEmail, WINDOW_MS], [failsByEmail, WINDOW_MS], [registrations, 60 * 60 * 1000]].forEach(([map, win]) => {
        for (const key of map.keys()) {
            const keep = recent(map, key, now, win);
            if (keep.length) map.set(key, keep); else map.delete(key);
        }
    });
}, 10 * 60 * 1000);
if (sweep.unref) sweep.unref();

const audit = (action, details) => {
    try {
        getDb().prepare('INSERT INTO audit_logs (user_id, action, module, details, status) VALUES (?, ?, ?, ?, ?)')
            .run(null, action, 'security', JSON.stringify(details), 'failure');
    } catch (e) { /* never block a request because auditing failed */ }
};

/** Mount with app.use('/api/auth', loginGuard). Only POST /login is guarded. */
function loginGuard(req, res, next) {
    if (req.method !== 'POST' || req.path !== '/login') return next();
    const email = String((req.body && req.body.email) || '').trim().toLowerCase().slice(0, 200);
    if (!email) return next();
    const ip = req.ip || 'unknown';
    const keyA = `${ip}|${email}`;
    const now = Date.now();

    const a = recent(failsByIpEmail, keyA, now, WINDOW_MS);
    const b = recent(failsByEmail, email, now, WINDOW_MS);
    if (a.length >= MAX_FAILS_PER_IP_EMAIL || b.length >= MAX_FAILS_PER_EMAIL) {
        const oldest = a.length >= MAX_FAILS_PER_IP_EMAIL ? a[0] : b[0];
        const seconds = Math.max(1, Math.ceil((oldest + WINDOW_MS - now) / 1000));
        if (res.setHeader) res.setHeader('Retry-After', String(seconds));
        return res.status(429).json({
            error: `Too many wrong passwords. Try again in ${Math.ceil(seconds / 60)} minute${seconds > 60 ? 's' : ''}.`,
            locked: true,
            retry_after_seconds: seconds,
        });
    }

    const send = res.json;
    res.json = function guardedJson(body) {
        if (res.statusCode === 401) {
            const countA = push(failsByIpEmail, keyA, Date.now(), WINDOW_MS);
            push(failsByEmail, email, Date.now(), WINDOW_MS);
            if (countA === MAX_FAILS_PER_IP_EMAIL) audit('login_locked', { email, minutes: WINDOW_MS / 60000 });
        } else if (res.statusCode === 200) {
            failsByIpEmail.delete(keyA);
        }
        return send.call(this, body);
    };
    return next();
}

/** Mount with app.use('/api/auth/register', registerGuard). */
function registerGuard(req, res, next) {
    if (req.method !== 'POST') return next();
    const ip = req.ip || 'unknown';
    const count = push(registrations, ip, Date.now(), 60 * 60 * 1000);
    if (count > MAX_REGISTRATIONS_PER_HOUR) {
        return res.status(429).json({ error: 'Too many accounts created from this connection. Please try again later.' });
    }
    return next();
}

const COMMON = new Set([
    'password', 'password1', 'password12', 'password123', '12345678', '123456789', '1234567890', 'qwerty123', 'qwertyuiop',
    'iloveyou', 'welcome1', 'welcome123', 'admin123', 'letmein1', 'abc12345', 'abcd1234', 'pass1234', 'passw0rd', 'p@ssw0rd',
    'monkey123', 'dragon123', 'football1', 'baseball1', 'sunshine1', 'princess1', 'changeme', 'changeme1', 'kenya2024',
    'kenya2025', 'kenya2026', 'nairobi123', 'mpesa123', 'pesamind1', 'pesamind123', 'movyq1', 'movyq123', '11111111', '00000000', '87654321',
]);

/** Returns a message describing the problem, or null if the password is acceptable. */
function passwordProblem(password, email) {
    if (typeof password !== 'string') return 'Password is required';
    if (password.length < 8) return 'Password must be at least 8 characters';
    if (password.length > 128) return 'Password must be 128 characters or fewer';
    if (!/[A-Za-z]/.test(password) || !/\d/.test(password)) return 'Password must include at least one letter and one number';
    if (COMMON.has(password.toLowerCase())) return 'That password is too common. Please choose another';
    if (email && password.toLowerCase() === String(email).toLowerCase()) return 'Password cannot be the same as your email';
    return null;
}

/** passwordPolicy('password') for sign-up, passwordPolicy('new_password') for change-password. */
function passwordPolicy(field, methods = ['POST']) {
    return (req, res, next) => {
        if (!methods.includes(req.method)) return next();
        const value = req.body && req.body[field];
        if (value === undefined) return next(); // the route reports the missing field itself
        const problem = passwordProblem(value, req.body && req.body.email);
        if (problem) return res.status(400).json({ error: problem });
        return next();
    };
}

function apiHardening(req, res, next) {
    if (res.setHeader) {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('X-Content-Type-Options', 'nosniff');
    }
    next();
}

// Paths that must keep working with an old or missing login (signing in again, install check-in, admin has its own tokens).
const REVOCATION_SKIP = ['/api/auth', '/api/admin', '/api/app', '/api/health'];

/**
 * Refuses owner tokens issued before the owner's last password change or "sign out of all devices", and tokens
 * belonging to a device the owner has removed.
 * Mount with app.use('/api/*', sessionRevocation) before the protected routes.
 */
function sessionRevocation(req, res, next) {
    if (REVOCATION_SKIP.some((p) => req.originalUrl === p || req.originalUrl.startsWith(p + '/') || req.originalUrl.startsWith(p + '?'))) return next();
    const header = req.headers['authorization'] || '';
    if (!header.startsWith('Bearer ')) return next();
    let decoded;
    try { decoded = jwt.verify(header.slice(7), process.env.JWT_SECRET); } catch (e) { return next(); } // the normal check reports bad tokens
    if (!decoded || decoded.role === 'staff' || decoded.adm || !decoded.id) return next();
    try {
        const row = getDb().prepare('SELECT tokens_valid_after, token_version FROM users WHERE id = ?').get(decoded.id);
        const tokenRevoked = row && (
            decoded.sv !== undefined
                ? Number(decoded.sv) !== Number(row.token_version || 0)
                : Number(decoded.iat || 0) < Number(row.tokens_valid_after || 0)
        );
        if (tokenRevoked) {
            return res.status(401).json({ error: 'Your session was ended. Please sign in again.', session_ended: true });
        }
    } catch (e) { /* if the column is missing on an old database, do not block anyone */ }
    if (decoded.did) {
        try {
            const removed = getDb().prepare('SELECT 1 FROM user_devices WHERE device_id = ? AND user_id = ? AND is_active = 0')
                .get(decoded.did, decoded.id);
            if (removed) return res.status(401).json({ error: 'This device was removed. Please sign in again.', session_ended: true });
        } catch (e) {
            console.error('Device check failed:', e.message);
            return res.status(500).json({ error: 'Could not check this device' });
        }
    }
    return next();
}

module.exports = { loginGuard, registerGuard, passwordPolicy, passwordProblem, apiHardening, sessionRevocation };
