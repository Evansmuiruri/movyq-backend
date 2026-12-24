const express = require('express');
const bcrypt = require('bcrypt');
const { getDb } = require('../db');
const { generateToken, authenticateToken } = require('../middleware/auth');
const { bindDeviceToUser } = require('../utils/activation');
const {
    CODE_TTL_SECONDS, RESEND_COOLDOWN_SECONDS, MAX_SENDS_PER_HOUR, MAX_WRONG_CODES,
    normalizeEmail, isValidEmail, nowSeconds, newCode, hashCode, codeMatches,
    sendVerificationEmail, sendPasswordResetEmail,
} = require('../utils/emailVerification');

const router = express.Router();

// ============================================
// REGISTER
// ============================================

// Creates the user, plan, device record and token. Used once the email address has been confirmed
// (or straight away when EMAIL_VERIFICATION_REQUIRED=false).
function createAccount({ name, email, passwordHash, activation_key, device_id, device_name, device_type }) {
    const db = getDb();
    const result = db.prepare(`
        INSERT INTO users (name, email, password_hash)
        VALUES (?, ?, ?)
    `).run(name, email, passwordHash);
    const userId = result.lastInsertRowid;

    // Handle activation key if provided
    let plan = null;
    const assignFreePlan = () => {
        const freePlan = db.prepare('SELECT id FROM subscription_plans WHERE code = ?').get('free');
        if (freePlan) {
            db.prepare(`
                INSERT INTO user_subscriptions (user_id, plan_id, activation_key, status, start_date)
                VALUES (?, ?, ?, 'active', CURRENT_TIMESTAMP)
            `).run(userId, freePlan.id, 'FREE_' + Date.now());
        }
    };
    if (activation_key) {
        const { useActivationKey } = require('../utils/activation');
        const activationResult = useActivationKey(activation_key, userId, device_id);
        if (!activationResult.success) {
            // Still create user but with free plan
            assignFreePlan();
            db.prepare(`
                INSERT INTO audit_logs (user_id, action, module, details, status)
                VALUES (?, ?, ?, ?, ?)
            `).run(userId, 'register_activation_failed', 'subscription',
                JSON.stringify({ key: activation_key, error: activationResult.error }), 'failure');
        } else {
            plan = activationResult.plan;
        }
    } else {
        assignFreePlan();
    }

    // Register device if provided
    if (device_id) {
        bindDeviceToUser(userId, device_id, device_name, device_type);
    }

    // Log registration
    db.prepare(`
        INSERT INTO audit_logs (user_id, action, module, details, status)
        VALUES (?, ?, ?, ?, ?)
    `).run(userId, 'register', 'auth',
        JSON.stringify({ email, has_activation: !!activation_key, email_verified: EMAIL_VERIFICATION_REQUIRED() }), 'success');

    const user = { id: userId, email, name };
    const token = generateToken(user, device_id);
    return {
        message: 'User registered successfully',
        user: { id: user.id, name: user.name, email: user.email },
        token,
        plan: plan || { name: 'Free', features: ['personal_finance'] }
    };
}

const EMAIL_VERIFICATION_REQUIRED = () => String(process.env.EMAIL_VERIFICATION_REQUIRED || 'true').toLowerCase() !== 'false';

const verificationInfo = (email) => ({
    verification_required: true,
    email,
    expires_in_seconds: CODE_TTL_SECONDS,
    resend_after_seconds: RESEND_COOLDOWN_SECONDS,
});

async function emailTheCode(email, name, code) {
    try {
        await sendVerificationEmail(email, name, code);
        return null;
    } catch (error) {
        console.error('Verification email failed:', error.code === 'EMAIL_NOT_CONFIGURED' ? error.message : error);
        return error;
    }
}

router.post('/register', async (req, res) => {
    const { name, password, activation_key, device_id, device_name, device_type } = req.body;
    const email = normalizeEmail(req.body.email);

    if (!name || !email || !password) {
        return res.status(400).json({ error: 'Name, email, and password are required' });
    }

    if (!isValidEmail(email)) {
        return res.status(400).json({ error: 'Please enter a valid email address' });
    }

    if (password.length < 6) {
        return res.status(400).json({ error: 'Password must be at least 6 characters' });
    }

    try {
        const db = getDb();

        // Check if user exists
        const existing = db.prepare('SELECT id FROM users WHERE lower(email) = ?').get(email);
        if (existing) {
            return res.status(409).json({ error: 'User already exists with this email' });
        }

        // Hash password
        const passwordHash = await bcrypt.hash(password, 10);

        if (!EMAIL_VERIFICATION_REQUIRED()) {
            const account = createAccount({ name, email, passwordHash, activation_key, device_id, device_name, device_type });
            return res.status(201).json(account);
        }

        // Step 1 of 2: keep the details aside and email a code. The account is created after the code is confirmed.
        const now = nowSeconds();
        const code = newCode();
        const pending = db.prepare('SELECT * FROM pending_signups WHERE email = ?').get(email);
        const freshWindow = pending && now - pending.first_sent_at < 3600;
        if (freshWindow && pending.sends >= MAX_SENDS_PER_HOUR) {
            return res.status(429).json({ error: 'Too many codes were sent to this email. Please try again in a while.' });
        }
        db.prepare(`
            INSERT INTO pending_signups
                (email, name, password_hash, activation_key, device_id, device_name, device_type, code_hash, expires_at, attempts, sends, first_sent_at, last_sent_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
            ON CONFLICT(email) DO UPDATE SET
                name = excluded.name, password_hash = excluded.password_hash, activation_key = excluded.activation_key,
                device_id = excluded.device_id, device_name = excluded.device_name, device_type = excluded.device_type,
                code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0,
                sends = excluded.sends, first_sent_at = excluded.first_sent_at, last_sent_at = excluded.last_sent_at
        `).run(
            email, String(name).trim(), passwordHash, activation_key || null, device_id || null, device_name || null, device_type || null,
            hashCode(code, email), now + CODE_TTL_SECONDS,
            freshWindow ? pending.sends + 1 : 1, freshWindow ? pending.first_sent_at : now, now
        );

        const failure = await emailTheCode(email, name, code);
        if (failure) {
            db.prepare('DELETE FROM pending_signups WHERE email = ?').run(email);
            return res.status(503).json({ error: 'We could not send the verification email. Check the address and try again.' });
        }
        return res.status(200).json(verificationInfo(email));

    } catch (error) {
        console.error('Registration error:', error);
        res.status(500).json({ error: 'Registration failed' });
    }
});

// ============================================
// VERIFY EMAIL CODE (step 2 of sign-up)
// ============================================

router.post('/verify-email', async (req, res) => {
    const email = normalizeEmail(req.body && req.body.email);
    const code = String((req.body && req.body.code) || '').trim();
    if (!email || !/^\d{6}$/.test(code)) {
        return res.status(400).json({ error: 'Enter the 6-digit code from your email' });
    }
    const password = String((req.body && req.body.password) || '');

    try {
        const db = getDb();
        const pending = db.prepare('SELECT * FROM pending_signups WHERE email = ?').get(email);
        if (!pending) {
            return res.status(400).json({ error: 'No sign-up is waiting for this email. Please sign up again.', restart: true });
        }
        if (pending.attempts >= MAX_WRONG_CODES) {
            db.prepare('DELETE FROM pending_signups WHERE email = ?').run(email);
            return res.status(429).json({ error: 'Too many wrong codes. Please sign up again.', restart: true });
        }
        if (nowSeconds() > pending.expires_at) {
            return res.status(400).json({ error: 'That code has expired. Tap "Send a new code".', expired: true });
        }
        if (!codeMatches(code, email, pending.code_hash)) {
            const attempts = pending.attempts + 1;
            if (attempts >= MAX_WRONG_CODES) {
                db.prepare('DELETE FROM pending_signups WHERE email = ?').run(email);
                return res.status(429).json({ error: 'Too many wrong codes. Please sign up again.', restart: true });
            }
            db.prepare('UPDATE pending_signups SET attempts = ? WHERE email = ?').run(attempts, email);
            const left = MAX_WRONG_CODES - attempts;
            return res.status(400).json({ error: `That code is not right. ${left} ${left === 1 ? 'try' : 'tries'} left.` });
        }

        // The person with the code must also know the password that was typed at sign-up. This stops someone
        // else's sign-up for this address from being confirmed by its real owner.
        if (!(await bcrypt.compare(password, pending.password_hash))) {
            db.prepare('DELETE FROM pending_signups WHERE email = ?').run(email);
            return res.status(400).json({ error: 'Please sign up again so we can confirm your password.', restart: true });
        }

        // Someone may have created this account in the meantime.
        if (db.prepare('SELECT id FROM users WHERE lower(email) = ?').get(email)) {
            db.prepare('DELETE FROM pending_signups WHERE email = ?').run(email);
            return res.status(409).json({ error: 'User already exists with this email' });
        }

        const account = db.transaction(() => {
            const created = createAccount({
                name: pending.name, email, passwordHash: pending.password_hash,
                activation_key: pending.activation_key, device_id: pending.device_id,
                device_name: pending.device_name, device_type: pending.device_type,
            });
            db.prepare('DELETE FROM pending_signups WHERE email = ?').run(email);
            return created;
        })();
        return res.status(201).json(account);
    } catch (error) {
        console.error('Verify email error:', error);
        res.status(500).json({ error: 'Verification failed' });
    }
});

// ============================================
// SEND A NEW CODE
// ============================================

router.post('/resend-code', async (req, res) => {
    const email = normalizeEmail(req.body && req.body.email);
    if (!email) return res.status(400).json({ error: 'Email is required' });

    try {
        const db = getDb();
        const pending = db.prepare('SELECT * FROM pending_signups WHERE email = ?').get(email);
        if (!pending) {
            return res.status(400).json({ error: 'No sign-up is waiting for this email. Please sign up again.', restart: true });
        }
        const now = nowSeconds();
        const wait = pending.last_sent_at + RESEND_COOLDOWN_SECONDS - now;
        if (wait > 0) {
            return res.status(429).json({ error: `Please wait ${wait} seconds before asking for another code.`, retry_after_seconds: wait });
        }
        const freshWindow = now - pending.first_sent_at < 3600;
        if (freshWindow && pending.sends >= MAX_SENDS_PER_HOUR) {
            return res.status(429).json({ error: 'Too many codes were sent to this email. Please try again in a while.' });
        }
        const code = newCode();
        db.prepare(`
            UPDATE pending_signups
            SET code_hash = ?, expires_at = ?, attempts = 0, sends = ?, first_sent_at = ?, last_sent_at = ?
            WHERE email = ?
        `).run(hashCode(code, email), now + CODE_TTL_SECONDS, freshWindow ? pending.sends + 1 : 1, freshWindow ? pending.first_sent_at : now, now, email);

        const failure = await emailTheCode(email, pending.name, code);
        if (failure) return res.status(503).json({ error: 'We could not send the email. Please try again.' });
        return res.json(verificationInfo(email));
    } catch (error) {
        console.error('Resend code error:', error);
        res.status(500).json({ error: 'Could not send a new code' });
    }
});

// ============================================
// PASSWORD RESET
// ============================================

router.post('/forgot-password', async (req, res) => {
    const email = normalizeEmail(req.body && req.body.email);
    if (!isValidEmail(email)) return res.status(400).json({ error: 'Please enter a valid email address' });

    try {
        const db = getDb();
        const user = db.prepare('SELECT id FROM users WHERE lower(email) = ?').get(email);
        if (!user) {
            return res.json({ message: 'If an account exists for this email, a password reset code has been sent.' });
        }

        const now = nowSeconds();
        const pending = db.prepare('SELECT * FROM password_resets WHERE email = ?').get(email);
        if (pending) {
            if (pending.last_sent_at + RESEND_COOLDOWN_SECONDS > now) {
                return res.json({ message: 'If an account exists for this email, a password reset code has been sent.' });
            }
            const freshWindow = now - pending.first_sent_at < 3600;
            if (freshWindow && pending.sends >= MAX_SENDS_PER_HOUR) {
                return res.json({ message: 'If an account exists for this email, a password reset code has been sent.' });
            }
        }

        const code = newCode();
        const freshWindow = pending && now - pending.first_sent_at < 3600;
        db.prepare(`
            INSERT INTO password_resets (email, user_id, code_hash, expires_at, attempts, sends, first_sent_at, last_sent_at)
            VALUES (?, ?, ?, ?, 0, 1, ?, ?)
            ON CONFLICT(email) DO UPDATE SET
                user_id = excluded.user_id, code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0,
                sends = ?, first_sent_at = ?, last_sent_at = ?
        `).run(
            email, user.id, hashCode(code, email), now + CODE_TTL_SECONDS, now, now,
            freshWindow ? pending.sends + 1 : 1, freshWindow ? pending.first_sent_at : now, now
        );

        try {
            await sendPasswordResetEmail(email, code);
        } catch (error) {
            db.prepare('DELETE FROM password_resets WHERE email = ?').run(email);
            console.error('Password reset email failed:', error.code === 'EMAIL_NOT_CONFIGURED' ? error.message : error);
            return res.status(503).json({ error: 'We could not send the password reset email. Please try again later.' });
        }
        return res.json({ message: 'If an account exists for this email, a password reset code has been sent.' });
    } catch (error) {
        console.error('Password reset request error:', error);
        return res.status(500).json({ error: 'Could not request a password reset' });
    }
});

router.post('/reset-password', async (req, res) => {
    const email = normalizeEmail(req.body && req.body.email);
    const code = String((req.body && req.body.code) || '').trim();
    const newPassword = req.body && req.body.new_password;
    if (!isValidEmail(email) || !/^\d{6}$/.test(code)) {
        return res.status(400).json({ error: 'Enter a valid email and the 6-digit code from your email' });
    }
    if (typeof newPassword !== 'string' || !newPassword) {
        return res.status(400).json({ error: 'A new password is required' });
    }

    try {
        const db = getDb();
        const pending = db.prepare('SELECT * FROM password_resets WHERE email = ?').get(email);
        if (!pending) return res.status(400).json({ error: 'No password reset is waiting for this email. Request a new code.' });
        if (pending.attempts >= MAX_WRONG_CODES) {
            db.prepare('DELETE FROM password_resets WHERE email = ?').run(email);
            return res.status(429).json({ error: 'Too many wrong codes. Request a new code.' });
        }
        if (nowSeconds() > pending.expires_at) {
            db.prepare('DELETE FROM password_resets WHERE email = ?').run(email);
            return res.status(400).json({ error: 'That code has expired. Request a new code.' });
        }
        if (!codeMatches(code, email, pending.code_hash)) {
            const attempts = pending.attempts + 1;
            if (attempts >= MAX_WRONG_CODES) {
                db.prepare('DELETE FROM password_resets WHERE email = ?').run(email);
                return res.status(429).json({ error: 'Too many wrong codes. Request a new code.' });
            }
            db.prepare('UPDATE password_resets SET attempts = ? WHERE email = ?').run(attempts, email);
            const left = MAX_WRONG_CODES - attempts;
            return res.status(400).json({ error: `That code is not right. ${left} ${left === 1 ? 'try' : 'tries'} left.` });
        }

        const passwordHash = await bcrypt.hash(newPassword, 10);
        db.transaction(() => {
            const result = db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(passwordHash, pending.user_id);
            if (!result.changes) throw new Error('The account for this reset code no longer exists.');
            db.prepare('DELETE FROM password_resets WHERE email = ?').run(email);
        })();
        return res.json({ message: 'Password reset successfully. Sign in with your new password.' });
    } catch (error) {
        console.error('Password reset error:', error);
        return res.status(500).json({ error: 'Could not reset your password' });
    }
});

// ============================================
// LOGIN (with security checks)
// ============================================

router.post('/login', async (req, res) => {
    const { email, password, device_id, device_name, device_type } = req.body;

    if (!email || !password) {
        return res.status(400).json({ error: 'Email and password are required' });
    }

    try {
        const db = getDb();
        
        // Get user
        const user = db.prepare('SELECT * FROM users WHERE lower(email) = lower(?)').get(String(email).trim());
        if (!user) {
            // Log failed attempt
            db.prepare(`
                INSERT INTO audit_logs (user_id, action, module, details, status)
                VALUES (?, ?, ?, ?, ?)
            `).run(null, 'login_failed', 'auth', 
                JSON.stringify({ email, reason: 'user_not_found' }), 'failure');
            return res.status(401).json({ error: 'Invalid email or password' });
        }

        // Verify password
        const validPassword = await bcrypt.compare(password, user.password_hash);
        if (!validPassword) {
            // Log failed attempt
            db.prepare(`
                INSERT INTO audit_logs (user_id, action, module, details, status)
                VALUES (?, ?, ?, ?, ?)
            `).run(user.id, 'login_failed', 'auth', 
                JSON.stringify({ email, reason: 'invalid_password' }), 'failure');
            return res.status(401).json({ error: 'Invalid email or password' });
        }

        // Check if user has active subscription
        const subStmt = db.prepare(`
            SELECT us.*, sp.name as plan_name, sp.features
            FROM user_subscriptions us
            JOIN subscription_plans sp ON us.plan_id = sp.id
            WHERE us.user_id = ? AND us.status = 'active'
            ORDER BY us.start_date DESC
            LIMIT 1
        `);
        let subscription = subStmt.get(user.id);

        // If no subscription, assign free plan
        if (!subscription) {
            const freePlan = db.prepare('SELECT id FROM subscription_plans WHERE code = ?').get('free');
            if (freePlan) {
                db.prepare(`
                    INSERT INTO user_subscriptions (user_id, plan_id, activation_key, status, start_date)
                    VALUES (?, ?, ?, 'active', CURRENT_TIMESTAMP)
                `).run(user.id, freePlan.id, 'FREE_' + Date.now());
                
                subscription = subStmt.get(user.id);
            }
        }

        // Check subscription expiry
        if (subscription && subscription.end_date && new Date(subscription.end_date) < new Date()) {
            db.prepare('UPDATE user_subscriptions SET status = ? WHERE id = ?')
                .run('expired', subscription.id);
            return res.status(403).json({ 
                error: 'Subscription expired. Please renew.',
                expired: true
            });
        }

        // Register device if provided
        if (device_id) {
            const bound = bindDeviceToUser(user.id, device_id, device_name, device_type);
            if (!bound.success) return res.status(403).json({ error: bound.error });
        }

        // Log successful login
        db.prepare(`
            INSERT INTO audit_logs (user_id, action, module, details, status)
            VALUES (?, ?, ?, ?, ?)
        `).run(user.id, 'login', 'auth', 
            JSON.stringify({ email, device_id }), 'success');

        // Generate token
        const token = generateToken(user, device_id);

        // Check if user has pending activation
        const pendingKey = db.prepare(`
            SELECT COUNT(*) as count FROM activation_keys 
            WHERE assigned_to = ? AND status = 'used'
        `).get(user.id);

        res.json({
            message: 'Login successful',
            user: { id: user.id, name: user.name, email: user.email },
            token,
            subscription: {
                plan: subscription?.plan_name || 'Free',
                features: subscription ? JSON.parse(subscription.features || '[]') : ['personal_finance'],
                expires_at: subscription?.end_date || null,
                is_active: subscription?.status === 'active'
            },
            has_activation: pendingKey?.count > 0
        });

    } catch (error) {
        console.error('Login error:', error);
        res.status(500).json({ error: 'Login failed' });
    }
});

// ============================================
// VERIFY ACTIVATION STATUS
// ============================================

router.get('/verify-activation', authenticateToken, (req, res) => {
    try {
        // This is a protected route, user is already authenticated
        const userId = req.user.id;
        const db = getDb();
        
        const stmt = db.prepare(`
            SELECT us.*, sp.name as plan_name, sp.features
            FROM user_subscriptions us
            JOIN subscription_plans sp ON us.plan_id = sp.id
            WHERE us.user_id = ? AND us.status = 'active'
            ORDER BY us.start_date DESC
            LIMIT 1
        `);
        const subscription = stmt.get(userId);
        
        if (!subscription) {
            return res.json({ 
                activated: false, 
                plan: 'Free',
                features: ['personal_finance']
            });
        }
        
        res.json({
            activated: true,
            plan: subscription.plan_name,
            features: JSON.parse(subscription.features || '[]'),
            expires_at: subscription.end_date
        });
    } catch (error) {
        console.error('Verify activation error:', error);
        res.status(500).json({ error: 'Failed to verify activation' });
    }
});

module.exports = router;