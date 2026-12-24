/**
 * Sign-up with an emailed code: details are held back, a 6-digit code is emailed, the account is created only
 * after the right code comes back.
 *   npm run test:email
 */
const os = require('os');
const path = require('path');
const fs = require('fs');
const assert = require('assert');
const Module = require('module');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'movyq-email-'));
process.env.DB_PATH = path.join(tmpDir, 'test.db');
process.env.JWT_SECRET = 'test-secret-test-secret-test-secret-123456';
process.env.NODE_ENV = 'test';
process.env.EMAIL_VERIFICATION_REQUIRED = 'true';

const { express: miniExpress } = require('../helpers/mini-express');
const passthrough = () => (req, res, next) => next();
const stubs = { express: miniExpress, helmet: passthrough, cors: passthrough, dotenv: { config() {} } };
const originalLoad = Module._load;
Module._load = function (request) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    return originalLoad.apply(this, arguments);
};
const { api: rawApi } = require('../helpers/api');
const realLog = console.log;
console.log = () => {};
require(path.join(__dirname, '..', '..', 'server.js'));
console.log = realLog;
Module._load = originalLoad;
const app = miniExpress.__lastApp;
const { getDb } = require('../../src/db');
const db = getDb();
const api = (...a) => rawApi(app, ...a);
const mailer = require('../../src/utils/mailer');

const inbox = [];
let failNextSend = false;
mailer.__setSender(async (msg) => {
    if (failNextSend) { failNextSend = false; throw new Error('smtp down'); }
    inbox.push(msg);
    return { ok: true };
});
const lastCode = (to) => {
    const msgs = inbox.filter((m) => m.to === to);
    const m = msgs[msgs.length - 1];
    return m && (m.text.match(/code is (\d{6})/) || [])[1];
};

let passed = 0;
const failures = [];
async function test(name, fn) {
    try { await fn(); passed += 1; realLog(`  ok   ${name}`); }
    catch (err) { failures.push(name); realLog(`  FAIL ${name}\n       ${String(err.message).split('\n').join('\n       ')}`); }
}
const ok = (r, status = 200) => assert.strictEqual(r.status, status, `expected ${status} but got ${r.status}: ${JSON.stringify(r.body)}`);
const reg = (email, ip = '9.9.9.9') => api('POST', '/api/auth/register', { ip, body: { name: 'Wanjiru Kamau', email, password: 'Mchele2026!' } });
const userCount = (email) => db.prepare('SELECT COUNT(*) AS n FROM users WHERE lower(email) = ?').get(email).n;

(async () => {
    realLog('\nSign-up with an emailed code');

    await test('sign-up emails a code and does not create the account yet', async () => {
        const r = await reg('Wanjiru@Example.com');
        ok(r, 200);
        assert.strictEqual(r.body.verification_required, true);
        assert.strictEqual(r.body.email, 'wanjiru@example.com');
        assert.strictEqual(r.body.token, undefined);
        assert.strictEqual(userCount('wanjiru@example.com'), 0);
        assert.match(lastCode('wanjiru@example.com'), /^\d{6}$/);
    });

    await test('the code is stored hashed, not as plain text', () => {
        const row = db.prepare('SELECT * FROM pending_signups WHERE email = ?').get('wanjiru@example.com');
        assert.ok(row);
        assert.notStrictEqual(row.code_hash, lastCode('wanjiru@example.com'));
        assert.strictEqual(row.code_hash.length, 64);
        assert.notStrictEqual(row.password_hash, 'Mchele2026!');
    });

    await test('a wrong code is refused and counted', async () => {
        const r = await api('POST', '/api/auth/verify-email', { body: { email: 'wanjiru@example.com', code: '000000', password: 'Mchele2026!' } });
        ok(r, 400);
        assert.match(r.body.error, /4 tries left/);
        assert.strictEqual(userCount('wanjiru@example.com'), 0);
    });

    await test('a code that is not 6 digits is refused', async () => {
        ok(await api('POST', '/api/auth/verify-email', { body: { email: 'wanjiru@example.com', code: '12ab', password: 'Mchele2026!' } }), 400);
    });

    await test('the right code creates the account and signs the person in', async () => {
        const r = await api('POST', '/api/auth/verify-email', { body: { email: 'wanjiru@example.com', code: lastCode('wanjiru@example.com'), password: 'Mchele2026!' } });
        ok(r, 201);
        assert.ok(r.body.token);
        assert.strictEqual(r.body.user.email, 'wanjiru@example.com');
        assert.strictEqual(userCount('wanjiru@example.com'), 1);
        assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM pending_signups WHERE email = ?').get('wanjiru@example.com').n, 0);
        const plan = db.prepare('SELECT COUNT(*) AS n FROM user_subscriptions WHERE user_id = ?').get(r.body.user.id).n;
        assert.strictEqual(plan, 1);
    });

    await test('the same code cannot be used twice', async () => {
        const r = await api('POST', '/api/auth/verify-email', { body: { email: 'wanjiru@example.com', code: lastCode('wanjiru@example.com'), password: 'Mchele2026!' } });
        ok(r, 400);
        assert.strictEqual(r.body.restart, true);
    });

    await test('the new account can log in, even if the email is typed in capitals', async () => {
        ok(await api('POST', '/api/auth/login', { ip: '5.5.5.5', body: { email: 'WANJIRU@example.com', password: 'Mchele2026!' } }), 200);
    });

    await test('password reset sends a code and changes the password only after code confirmation', async () => {
        ok(await reg('reset-me@example.com'), 200);
        ok(await api('POST', '/api/auth/verify-email', {
            body: { email: 'reset-me@example.com', code: lastCode('reset-me@example.com'), password: 'Mchele2026!' },
        }), 201);

        const request = await api('POST', '/api/auth/forgot-password', { body: { email: 'RESET-ME@example.com' } });
        ok(request);
        assert.match(request.body.message, /If an account exists/);
        assert.match(lastCode('reset-me@example.com'), /^\d{6}$/);
        const oldSession = await api('POST', '/api/auth/login', {
            body: { email: 'reset-me@example.com', password: 'Mchele2026!' },
        });
        ok(oldSession);

        const weakPassword = await api('POST', '/api/auth/reset-password', {
            body: { email: 'reset-me@example.com', code: lastCode('reset-me@example.com'), new_password: '12345678' },
        });
        ok(weakPassword, 400);

        const wrong = await api('POST', '/api/auth/reset-password', {
            body: { email: 'reset-me@example.com', code: '000000', new_password: 'NewSafePass2026' },
        });
        ok(wrong, 400);
        assert.strictEqual((await api('POST', '/api/auth/login', {
            body: { email: 'reset-me@example.com', password: 'Mchele2026!' },
        })).status, 200);

        const reset = await api('POST', '/api/auth/reset-password', {
            body: { email: 'reset-me@example.com', code: lastCode('reset-me@example.com'), new_password: 'NewSafePass2026' },
        });
        ok(reset);
        assert.match(reset.body.message, /reset successfully/);
        assert.strictEqual((await api('POST', '/api/auth/login', {
            body: { email: 'reset-me@example.com', password: 'Mchele2026!' },
        })).status, 401);
        const newSession = await api('POST', '/api/auth/login', {
            body: { email: 'reset-me@example.com', password: 'NewSafePass2026' },
        });
        ok(newSession);
        ok(await api('GET', '/api/settings/profile', { token: oldSession.body.token }), 401);
        assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM password_resets WHERE email = ?').get('reset-me@example.com').n, 0);

        ok(await api('POST', '/api/auth/forgot-password', { body: { email: 'reset-me@example.com' } }));
        ok(await api('DELETE', '/api/settings/account', {
            token: newSession.body.token, body: { password: 'NewSafePass2026' },
        }));
        assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM password_resets WHERE email = ?').get('reset-me@example.com').n, 0);
    });

    await test('password reset responses do not reveal whether an email is registered', async () => {
        const existing = await api('POST', '/api/auth/forgot-password', { body: { email: 'wanjiru@example.com' } });
        const missing = await api('POST', '/api/auth/forgot-password', { body: { email: 'missing@example.com' } });
        ok(existing);
        ok(missing);
        assert.deepStrictEqual(existing.body, missing.body);
    });

    await test('missing SMTP configuration fails signup instead of claiming an email was sent', async () => {
        const smtpEnv = ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS'].map((key) => [key, process.env[key]]);
        smtpEnv.forEach(([key]) => delete process.env[key]);
        mailer.__setSender(null);
        try {
            const result = await reg('smtp-missing@example.com');
            ok(result, 503);
            assert.strictEqual(userCount('smtp-missing@example.com'), 0);
            assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM pending_signups WHERE email = ?').get('smtp-missing@example.com').n, 0);
        } finally {
            smtpEnv.forEach(([key, value]) => { if (value !== undefined) process.env[key] = value; });
            mailer.__setSender(async (msg) => {
                if (failNextSend) { failNextSend = false; throw new Error('smtp down'); }
                inbox.push(msg);
                return { ok: true };
            });
        }
    });

    await test('signing up again with a registered email is refused', async () => {
        ok(await reg('wanjiru@example.com'), 409);
    });

    await test('an invalid email address is refused', async () => {
        ok(await reg('not-an-email'), 400);
    });

    await test('a new code can be asked for after the wait, and the old one stops working', async () => {
        ok(await reg('amina@example.com'), 200);
        const first = lastCode('amina@example.com');
        const tooSoon = await api('POST', '/api/auth/resend-code', { body: { email: 'amina@example.com' } });
        ok(tooSoon, 429);
        assert.ok(tooSoon.body.retry_after_seconds > 0);
        db.prepare('UPDATE pending_signups SET last_sent_at = last_sent_at - 120 WHERE email = ?').run('amina@example.com');
        ok(await api('POST', '/api/auth/resend-code', { body: { email: 'amina@example.com' } }), 200);
        const second = lastCode('amina@example.com');
        if (first !== second) {
            ok(await api('POST', '/api/auth/verify-email', { body: { email: 'amina@example.com', code: first, password: 'Mchele2026!' } }), 400);
        }
        ok(await api('POST', '/api/auth/verify-email', { body: { email: 'amina@example.com', code: second, password: 'Mchele2026!' } }), 201);
    });

    await test('an expired code is refused until a new one is sent', async () => {
        ok(await reg('otieno@example.com'), 200);
        db.prepare('UPDATE pending_signups SET expires_at = expires_at - 3600 WHERE email = ?').run('otieno@example.com');
        const r = await api('POST', '/api/auth/verify-email', { body: { email: 'otieno@example.com', code: lastCode('otieno@example.com'), password: 'Mchele2026!' } });
        ok(r, 400);
        assert.strictEqual(r.body.expired, true);
        assert.strictEqual(userCount('otieno@example.com'), 0);
    });

    await test('five wrong codes end the attempt, even if the right code comes next', async () => {
        ok(await reg('baraka@example.com'), 200);
        const good = lastCode('baraka@example.com');
        const wrong = good === '111111' ? '222222' : '111111';
        let last;
        for (let i = 0; i < 5; i++) last = await api('POST', '/api/auth/verify-email', { body: { email: 'baraka@example.com', code: wrong, password: 'Mchele2026!' } });
        ok(last, 429);
        ok(await api('POST', '/api/auth/verify-email', { body: { email: 'baraka@example.com', code: good, password: 'Mchele2026!' } }), 400);
        assert.strictEqual(userCount('baraka@example.com'), 0);
    });

    await test('if the email cannot be sent, nothing is kept and the person is told', async () => {
        failNextSend = true;
        const r = await reg('mwende@example.com');
        ok(r, 503);
        assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM pending_signups WHERE email = ?').get('mwende@example.com').n, 0);
    });

    await test('codes cannot be requested without a waiting sign-up', async () => {
        const r = await api('POST', '/api/auth/resend-code', { body: { email: 'nobody@example.com' } });
        ok(r, 400);
        assert.strictEqual(r.body.restart, true);
    });

    await test('too many code emails to one address are stopped', async () => {
        ok(await reg('kamau@example.com'), 200);
        let status = 200;
        for (let i = 0; i < 6 && status === 200; i++) {
            db.prepare('UPDATE pending_signups SET last_sent_at = last_sent_at - 120 WHERE email = ?').run('kamau@example.com');
            status = (await api('POST', '/api/auth/resend-code', { body: { email: 'kamau@example.com' } })).status;
        }
        assert.strictEqual(status, 429);
    });

    await test('a stranger cannot get their password onto your account', async () => {
        ok(await api('POST', '/api/auth/register', { ip: '7.7.7.7', body: { name: 'X', email: 'njeri@example.com', password: 'Stranger2026' } }), 200);
        const r = await api('POST', '/api/auth/verify-email', { body: { email: 'njeri@example.com', code: lastCode('njeri@example.com'), password: 'Mchele2026!' } });
        ok(r, 400);
        assert.strictEqual(r.body.restart, true);
        assert.strictEqual(userCount('njeri@example.com'), 0);
    });

    await test('a generated activation key is accepted', () => {
        const { generateSecureActivationKey, validateActivationKey } = require('../../src/utils/activation');
        const key = generateSecureActivationKey();
        const plan = db.prepare('SELECT id FROM subscription_plans LIMIT 1').get();
        db.prepare('INSERT INTO activation_keys (key_code, plan_id, max_activations) VALUES (?, ?, 1)').run(key, plan.id);
        assert.strictEqual(validateActivationKey(key).valid, true);
    });

    await test('removing a device ends its session, and signing in again restores access', async () => {
        const login = () => api('POST', '/api/auth/login', { ip: '6.6.6.6', body: { email: 'wanjiru@example.com', password: 'Mchele2026!', device_id: 'phone-1' } });
        const { token } = (await login()).body;
        ok(await api('GET', '/api/settings/profile', { token }), 200);
        const list = await api('GET', '/api/settings/devices', { token });
        ok(await api('DELETE', `/api/settings/devices/${list.body.devices[0].id}`, { token }), 200);
        ok(await api('GET', '/api/settings/profile', { token }), 401);
        ok(await api('GET', '/api/settings/profile', { token: (await login()).body.token }), 200);
    });

    realLog(`\n${passed} passed, ${failures.length} failed`);
    process.exit(failures.length ? 1 : 0);
})();
