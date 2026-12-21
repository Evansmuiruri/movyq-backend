/**
 * Integration test: install tracking, update checks and the admin API.
 * Runs the real server.js in-process (no network port) against a throwaway database.
 *
 *   npm run test:admin
 */
const os = require('os');
const path = require('path');
const fs = require('fs');
const assert = require('assert');
const Module = require('module');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pesamind-admin-'));
process.env.DB_PATH = path.join(tmpDir, 'test.db');
process.env.JWT_SECRET = 'test-secret-test-secret-test-secret-123456';
process.env.NODE_ENV = 'test';
process.env.EMAIL_VERIFICATION_REQUIRED = 'false';
process.env.ADMIN_EMAILS = 'boss@example.com';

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

let passed = 0;
const failures = [];
async function test(name, fn) {
    try { await fn(); passed += 1; realLog(`  ok   ${name}`); }
    catch (err) { failures.push(name); realLog(`  FAIL ${name}\n       ${String(err.message).split('\n').join('\n       ')}`); }
}
const ok = (r, status = 200) => assert.strictEqual(r.status, status, `expected ${status} but got ${r.status}: ${JSON.stringify(r.body)}`);

(async () => {
    const INSTALL_A = 'install-aaaa-1111';
    const INSTALL_B = 'install-bbbb-2222';
    const INSTALL_C = 'install-cccc-3333';

    realLog('\nInstall tracking (public)');
    await test('first ping registers an install and a repeat ping counts an open, not a second install', async () => {
        ok(await api('POST', '/api/app/ping', { body: { install_id: INSTALL_A, platform: 'android', app_version: '1.0.0', version_code: 1, device_model: 'Tecno Spark', os_version: '13' } }));
        ok(await api('POST', '/api/app/ping', { body: { install_id: INSTALL_A, platform: 'android', app_version: '1.0.0', version_code: 1 } }));
        const rows = db.prepare('SELECT * FROM app_installs WHERE install_id = ?').all(INSTALL_A);
        assert.strictEqual(rows.length, 1);
        assert.strictEqual(rows[0].open_count, 2);
        assert.strictEqual(rows[0].device_model, 'Tecno Spark');
    });
    await test('bad install ids are refused and nothing is stored', async () => {
        ok(await api('POST', '/api/app/ping', { body: { install_id: 'x', platform: 'android' } }), 400);
        ok(await api('POST', '/api/app/ping', { body: { install_id: "a'; DROP TABLE users;--", platform: 'android' } }), 400);
        assert.ok(db.prepare('SELECT COUNT(*) AS n FROM users').get().n >= 0);
    });
    await test('an install is linked to the account when the app sends its login token', async () => {
        const reg = await api('POST', '/api/auth/register', { body: { name: 'Wanjiru', email: 'wanjiru@example.com', password: 'Wanjiru2026x' } });
        ok(reg, 201);
        ok(await api('POST', '/api/app/ping', { token: reg.body.token, body: { install_id: INSTALL_A, platform: 'android', app_version: '1.0.0', version_code: 1 } }));
        const row = db.prepare('SELECT user_id FROM app_installs WHERE install_id = ?').get(INSTALL_A);
        assert.strictEqual(row.user_id, reg.body.user.id);
    });
    await test('a garbage token does not break tracking', async () => {
        ok(await api('POST', '/api/app/ping', { token: 'not-a-real-token', body: { install_id: INSTALL_B, platform: 'web', app_version: '1.0.0', version_code: 0 } }));
    });
    await test('an upgrade is recorded as an event', async () => {
        ok(await api('POST', '/api/app/ping', { body: { install_id: INSTALL_A, platform: 'android', app_version: '1.1.0', version_code: 2 } }));
        const ev = db.prepare("SELECT event FROM app_install_events WHERE install_id = ? ORDER BY id").all(INSTALL_A).map((e) => e.event);
        assert.deepStrictEqual(ev, ['first_open', 'updated']);
    });

    realLog('\nAdmin sign-in');
    await test('a normal user cannot sign in to the admin dashboard, and the message does not reveal why', async () => {
        const r = await api('POST', '/api/admin/login', { body: { email: 'wanjiru@example.com', password: 'Wanjiru2026x' } });
        ok(r, 401);
        const ghost = await api('POST', '/api/admin/login', { body: { email: 'nobody@example.com', password: 'whatever1' } });
        assert.strictEqual(r.body.error, ghost.body.error);
    });
    await test('app tokens cannot be used on admin endpoints', async () => {
        const reg = await api('POST', '/api/auth/login', { body: { email: 'wanjiru@example.com', password: 'Wanjiru2026x' } });
        ok(await api('GET', '/api/admin/overview', { token: reg.body.token }), 403);
        ok(await api('GET', '/api/admin/overview'), 401);
    });
    let admin;
    await test('an email listed in ADMIN_EMAILS can sign in', async () => {
        ok(await api('POST', '/api/auth/register', { body: { name: 'Boss', email: 'boss@example.com', password: 'Bossman2026x' } }), 201);
        const r = await api('POST', '/api/admin/login', { body: { email: 'boss@example.com', password: 'Bossman2026x' } });
        ok(r); admin = r.body.token; assert.ok(admin);
        ok(await api('POST', '/api/admin/login', { body: { email: 'boss@example.com', password: 'wrong-password' } }), 401);
    });
    await test('users.is_admin also grants access', async () => {
        ok(await api('POST', '/api/auth/register', { body: { name: 'Second', email: 'second@example.com', password: 'Second2026x' } }), 201);
        db.prepare("UPDATE users SET is_admin = 1 WHERE email = 'second@example.com'").run();
        ok(await api('POST', '/api/admin/login', { body: { email: 'second@example.com', password: 'Second2026x' } }));
    });
    await test('sign-in attempts are rate limited', async () => {
        let last;
        for (let i = 0; i < 10; i++) last = await api('POST', '/api/admin/login', { ip: '9.9.9.9', body: { email: 'boss@example.com', password: 'nope' + i } });
        ok(last, 429);
    });

    realLog('\nAdmin dashboard data');
    await test('overview counts installs, active and users', async () => {
        const r = await api('GET', '/api/admin/overview', { token: admin });
        ok(r);
        assert.strictEqual(r.body.installs.total, 2);
        assert.strictEqual(r.body.installs.active_1d, 2);
        assert.strictEqual(r.body.installs.inactive, 0);
        assert.ok(r.body.users.total >= 3);
        assert.ok(r.body.by_platform.some((p) => p.label === 'android'));
    });
    await test('an install that goes quiet shows up as inactive (possible uninstall)', async () => {
        ok(await api('POST', '/api/app/ping', { body: { install_id: INSTALL_C, platform: 'android', app_version: '1.0.0', version_code: 1 } }));
        db.prepare("UPDATE app_installs SET last_seen = datetime('now', '-45 days') WHERE install_id = ?").run(INSTALL_C);
        const o = (await api('GET', '/api/admin/overview', { token: admin })).body;
        assert.strictEqual(o.installs.inactive, 1);
        const list = (await api('GET', '/api/admin/installs?status=inactive', { token: admin })).body;
        assert.strictEqual(list.installs.length, 1);
        assert.strictEqual(list.installs[0].status, 'inactive');
    });
    await test('daily series has one row per day and counts today', async () => {
        const r = (await api('GET', '/api/admin/series?days=14', { token: admin })).body;
        assert.strictEqual(r.series.length, 14);
        assert.ok(r.series[13].new_installs >= 3);
        assert.ok(r.series[13].active_installs >= 3);
    });
    await test('users list shows counts but never password hashes', async () => {
        const r = await api('GET', '/api/admin/users', { token: admin });
        ok(r);
        assert.ok(r.body.users.length >= 3);
        assert.ok(!JSON.stringify(r.body).includes('password_hash'));
        assert.ok(!JSON.stringify(r.body).includes('$2b$'));
        const w = r.body.users.find((u) => u.email === 'wanjiru@example.com');
        assert.strictEqual(w.installs, 1);
    });
    await test('the installs list is searchable', async () => {
        const r = (await api('GET', '/api/admin/installs?q=Tecno', { token: admin })).body;
        assert.strictEqual(r.total, 1);
    });
    await test('activity feed returns audit rows and install events', async () => {
        const r = await api('GET', '/api/admin/activity', { token: admin });
        ok(r);
        assert.ok(r.body.audit.length > 0);
        assert.ok(r.body.install_events.length > 0);
    });

    realLog('\nUpdates');
    await test('with default settings nobody is asked to update', async () => {
        const r = await api('GET', '/api/app/config?version_code=1');
        ok(r); assert.strictEqual(r.body.update.status, 'none');
    });
    await test('admin raises the latest build: old builds get an optional prompt, current builds do not', async () => {
        ok(await api('PUT', '/api/admin/config', { token: admin, body: { latest_version_code: '5', latest_version_name: '1.4.0', update_message: 'Faster sales screen.' } }));
        const old = (await api('POST', '/api/app/ping', { body: { install_id: INSTALL_A, platform: 'android', app_version: '1.1.0', version_code: 2 } })).body;
        assert.strictEqual(old.update.status, 'optional');
        assert.strictEqual(old.update.latest_version_name, '1.4.0');
        const cur = (await api('GET', '/api/app/config?version_code=5')).body;
        assert.strictEqual(cur.update.status, 'none');
    });
    await test('admin sets a minimum build: older builds are blocked until they update', async () => {
        ok(await api('PUT', '/api/admin/config', { token: admin, body: { min_version_code: '3' } }));
        assert.strictEqual((await api('GET', '/api/app/config?version_code=2')).body.update.status, 'required');
        assert.strictEqual((await api('GET', '/api/app/config?version_code=3')).body.update.status, 'optional');
    });
    await test('invalid settings are rejected and nothing is saved', async () => {
        ok(await api('PUT', '/api/admin/config', { token: admin, body: { min_version_code: '99' } }), 400); // above latest
        ok(await api('PUT', '/api/admin/config', { token: admin, body: { update_url: 'http://insecure.example.com' } }), 400);
        ok(await api('PUT', '/api/admin/config', { token: admin, body: { latest_version_code: 'abc' } }), 400);
        assert.strictEqual((await api('GET', '/api/admin/config', { token: admin })).body.config.min_version_code, '3');
    });
    await test('only admins can change settings', async () => {
        const t = (await api('POST', '/api/auth/login', { body: { email: 'wanjiru@example.com', password: 'Wanjiru2026x' } })).body.token;
        ok(await api('PUT', '/api/admin/config', { token: t, body: { latest_version_code: '9' } }), 403);
    });

    realLog('\nExisting modules are unaffected');
    await test('health check and a normal module route still work', async () => {
        ok(await api('GET', '/api/health'));
        const t = (await api('POST', '/api/auth/login', { body: { email: 'wanjiru@example.com', password: 'Wanjiru2026x' } })).body.token;
        ok(await api('GET', '/api/transactions', { token: t }));
    });

    realLog(`\n${passed} passed, ${failures.length} failed`);
    if (failures.length) realLog(`Failed: ${failures.join('; ')}`);
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    process.exit(failures.length ? 1 : 0);
})().catch((err) => { console.error('Test crashed:', err); process.exit(1); });
