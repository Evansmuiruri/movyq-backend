/**
 * Security hardening tests: sign-in lockout, password rules, caching headers, password handling, account deletion.
 *   npm run test:security
 */
const os = require('os');
const path = require('path');
const fs = require('fs');
const assert = require('assert');
const jwt = require('jsonwebtoken');
const Module = require('module');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pesamind-sec-'));
process.env.DB_PATH = path.join(tmpDir, 'test.db');
process.env.JWT_SECRET = 'test-secret-test-secret-test-secret-123456';
process.env.NODE_ENV = 'test';
process.env.EMAIL_VERIFICATION_REQUIRED = 'false';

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
const { passwordProblem } = require('../../src/middleware/hardening');

let passed = 0;
const failures = [];
async function test(name, fn) {
    try { await fn(); passed += 1; realLog(`  ok   ${name}`); }
    catch (err) { failures.push(name); realLog(`  FAIL ${name}\n       ${String(err.message).split('\n').join('\n       ')}`); }
}
const ok = (r, status = 200) => assert.strictEqual(r.status, status, `expected ${status} but got ${r.status}: ${JSON.stringify(r.body)}`);

(async () => {
    realLog('\nPassword rules');
    await test('weak passwords are described clearly', () => {
        assert.match(passwordProblem('short1'), /at least 8/);
        assert.match(passwordProblem('onlyletters'), /letter and one number/);
        assert.match(passwordProblem('12345678'), /letter and one number/);
        assert.match(passwordProblem('Password1'), /too common/);
        assert.match(passwordProblem('a@b.com1', 'a@b.com1'), /same as your email/);
        assert.strictEqual(passwordProblem('Mchele2026!'), null);
    });
    await test('sign-up refuses weak passwords and accepts a good one', async () => {
        ok(await api('POST', '/api/auth/register', { body: { name: 'A', email: 'a@example.com', password: 'abc123' } }), 400);
        ok(await api('POST', '/api/auth/register', { body: { name: 'A', email: 'a@example.com', password: 'password123' } }), 400);
        ok(await api('POST', '/api/auth/register', { body: { name: 'A', email: 'a@example.com', password: 'Mchele2026!' } }), 201);
    });
    await test('passwords with < and > characters are stored exactly as typed', async () => {
        const pw = 'Tr<b>ee2026#';
        ok(await api('POST', '/api/auth/register', { body: { name: 'B', email: 'b@example.com', password: pw } }), 201);
        ok(await api('POST', '/api/auth/login', { body: { email: 'b@example.com', password: pw } }));
        ok(await api('POST', '/api/auth/login', { body: { email: 'b@example.com', password: 'Tree2026#' } }), 401);
    });
    await test('changing a password follows the same rules', async () => {
        const login = (await api('POST', '/api/auth/login', { body: { email: 'a@example.com', password: 'Mchele2026!' } })).body;
        ok(await api('PUT', '/api/settings/password', { token: login.token, body: { current_password: 'Mchele2026!', new_password: 'weakweak' } }), 400);
        ok(await api('PUT', '/api/settings/password', { token: login.token, body: { current_password: 'Mchele2026!', new_password: 'Nyama2026!' } }));
        ok(await api('POST', '/api/auth/login', { body: { email: 'a@example.com', password: 'Nyama2026!' } }));
    });

    realLog('\nSign-in lockout');
    await test('five wrong passwords lock that email from that address, and the lock is logged', async () => {
        let last;
        for (let i = 0; i < 5; i++) {
            last = await api('POST', '/api/auth/login', { ip: '5.5.5.5', body: { email: 'a@example.com', password: 'wrong-pass-' + i } });
            ok(last, 401);
        }
        const blocked = await api('POST', '/api/auth/login', { ip: '5.5.5.5', body: { email: 'a@example.com', password: 'Nyama2026!' } });
        ok(blocked, 429);
        assert.strictEqual(blocked.body.locked, true);
        assert.ok(blocked.headers['Retry-After']);
        assert.strictEqual(db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'login_locked'").get().n, 1);
    });
    await test('the correct owner can still sign in from their own address while another address is locked out', async () => {
        ok(await api('POST', '/api/auth/login', { ip: '6.6.6.6', body: { email: 'a@example.com', password: 'Nyama2026!' } }));
    });
    await test('guessing one email from many addresses is stopped after 10 misses', async () => {
        let blocked = null;
        for (let i = 0; i < 12; i++) {
            const r = await api('POST', '/api/auth/login', { ip: `7.7.7.${i}`, body: { email: 'victim@example.com', password: 'guess-' + i } });
            if (r.status === 429) { blocked = i; break; }
        }
        assert.ok(blocked !== null && blocked <= 10, 'expected a lock by the 11th attempt, got ' + blocked);
    });
    await test('a successful sign-in clears the count', async () => {
        for (let i = 0; i < 3; i++) await api('POST', '/api/auth/login', { ip: '8.8.8.8', body: { email: 'b@example.com', password: 'nope-' + i } });
        ok(await api('POST', '/api/auth/login', { ip: '8.8.8.8', body: { email: 'b@example.com', password: 'Tr<b>ee2026#' } }));
        for (let i = 0; i < 4; i++) ok(await api('POST', '/api/auth/login', { ip: '8.8.8.8', body: { email: 'b@example.com', password: 'nope-' + i } }), 401);
    });
    await test('sign-ups from one address are limited', async () => {
        let last;
        for (let i = 0; i < 12; i++) last = await api('POST', '/api/auth/register', { ip: '4.4.4.4', body: { name: 'X', email: `bulk${i}@example.com`, password: 'Mchele2026!' } });
        ok(last, 429);
    });

    realLog('\nEnding sessions');
    await test('"Sign out of all devices" ends every existing login but not the next sign-in', async () => {
        ok(await api('POST', '/api/auth/register', { body: { name: 'C', email: 'c@example.com', password: 'Kiatu2026x!' } }), 201);
        const first = (await api('POST', '/api/auth/login', { body: { email: 'c@example.com', password: 'Kiatu2026x!' } })).body.token;
        const phone2 = (await api('POST', '/api/auth/login', { body: { email: 'c@example.com', password: 'Kiatu2026x!' } })).body.token;
        ok(await api('GET', '/api/transactions', { token: first }));
        ok(await api('POST', '/api/security/sign-out-everywhere', { token: first }));
        const refused = await api('GET', '/api/transactions', { token: first });
        ok(refused, 401); assert.strictEqual(refused.body.session_ended, true);
        ok(await api('GET', '/api/transactions', { token: phone2 }), 401);
        // an old token in the header must not stop a fresh sign-in
        const again = await api('POST', '/api/auth/login', { token: first, body: { email: 'c@example.com', password: 'Kiatu2026x!' } });
        ok(again);
        await new Promise((r) => setTimeout(r, 1100));
        const fresh = (await api('POST', '/api/auth/login', { body: { email: 'c@example.com', password: 'Kiatu2026x!' } })).body.token;
        ok(await api('GET', '/api/transactions', { token: fresh }));
    });
    await test('changing the password signs out older logins', async () => {
        ok(await api('POST', '/api/auth/register', { body: { name: 'D', email: 'd@example.com', password: 'Kiatu2026x!' } }), 201);
        const now = (await api('POST', '/api/auth/login', { body: { email: 'd@example.com', password: 'Kiatu2026x!' } })).body.token;
        const payload = jwt.decode(now);
        const oldPhone = jwt.sign({ ...payload, iat: payload.iat - 100 }, process.env.JWT_SECRET);
        ok(await api('GET', '/api/transactions', { token: oldPhone }));
        ok(await api('PUT', '/api/settings/password', { token: now, body: { current_password: 'Kiatu2026x!', new_password: 'Chupa2026xyz!' } }));
        ok(await api('GET', '/api/transactions', { token: oldPhone }), 401);
        ok(await api('POST', '/api/auth/login', { body: { email: 'd@example.com', password: 'Chupa2026xyz!' } }));
    });
    await test('employee logins are not touched by an owner ending sessions', async () => {
        const staffLike = jwt.sign({ id: 999999, role: 'staff', iat: 1 }, process.env.JWT_SECRET);
        const r = await api('GET', '/api/transactions', { token: staffLike });
        assert.notStrictEqual(r.body && r.body.session_ended, true);
    });

    realLog('\nResponse headers');
    await test('API answers are marked as not cacheable', async () => {
        const r = await api('GET', '/api/health');
        assert.strictEqual(r.headers['Cache-Control'], 'no-store');
        assert.strictEqual(r.headers['X-Content-Type-Options'], 'nosniff');
    });

    realLog('\nAccount deletion');
    await test('deleting an account removes everything linked to it and nothing of anyone else', async () => {
        const owner = (await api('POST', '/api/auth/login', { body: { email: 'a@example.com', password: 'Nyama2026!' } })).body;
        const other = (await api('POST', '/api/auth/login', { body: { email: 'b@example.com', password: 'Tr<b>ee2026#' } })).body;
        const biz = await api('POST', '/api/business', { token: owner.token, body: { name: 'Duka', business_type: 'retail' } });
        assert.ok(biz.status < 300, 'create business: ' + JSON.stringify(biz.body));
        const ins = db.prepare('INSERT INTO transactions (user_id, type, amount, description, transaction_date) VALUES (?, ?, ?, ?, ?)');
        const ownerId = db.prepare("SELECT id FROM users WHERE email = 'a@example.com'").get().id;
        const otherId = db.prepare("SELECT id FROM users WHERE email = 'b@example.com'").get().id;
        ins.run(ownerId, 'expense', 100, 'test', '2026-12-01');
        await api('POST', '/api/app/ping', { token: owner.token, body: { install_id: 'delete-test-0001', platform: 'android', version_code: 1 } });
        ins.run(otherId, 'expense', 5, 'keep', '2026-12-01');

        ok(await api('DELETE', '/api/settings/account', { token: owner.token, body: { password: 'wrong' } }), 401);
        ok(await api('DELETE', '/api/settings/account', { token: owner.token, body: { password: 'Nyama2026!' } }));

        const gone = db.prepare("SELECT id FROM users WHERE email = 'a@example.com'").get();
        assert.strictEqual(gone, undefined);
        assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM transactions WHERE description = ?').get('test').n, 0);
        assert.strictEqual(db.prepare("SELECT COUNT(*) AS n FROM businesses WHERE name = 'Duka'").get().n, 0);
        assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM transactions WHERE description = ?').get('keep').n, 1);
        const install = db.prepare("SELECT user_id FROM app_installs WHERE install_id = 'delete-test-0001'").get();
        assert.ok(install, 'the anonymous install record is kept');
        assert.strictEqual(install.user_id, null, 'but it no longer points at the deleted person');
        ok(await api('POST', '/api/auth/login', { ip: '3.3.3.3', body: { email: 'a@example.com', password: 'Nyama2026!' } }), 401);
    });

    realLog(`\n${passed} passed, ${failures.length} failed`);
    if (failures.length) realLog(`Failed: ${failures.join('; ')}`);
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    process.exit(failures.length ? 1 : 0);
})().catch((err) => { console.error('Test crashed:', err); process.exit(1); });
