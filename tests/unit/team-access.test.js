/**
 * Integration test: employee accounts that work in the farm and livestock sections (not only business).
 *
 * Runs the REAL server.js in-process with a throwaway database.
 *
 *   npm run test:team
 */
const os = require('os');
const path = require('path');
const fs = require('fs');
const assert = require('assert');
const Module = require('module');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pesamind-team-'));
process.env.DB_PATH = path.join(tmpDir, 'test.db');
process.env.JWT_SECRET = 'test-secret-test-secret-test-secret-123456';
process.env.NODE_ENV = 'test';
process.env.EMAIL_VERIFICATION_REQUIRED = 'false';
delete process.env.ANTHROPIC_API_KEY;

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
const today = new Date(Date.now() + 3 * 3600 * 1000).toISOString().slice(0, 10);

(async () => {
    // ------------------------------------------------------------------ an owner with a farm and livestock but NO business
    const owner = (await api('POST', '/api/auth/register', { body: { name: 'Farmer Jane', email: 'jane@example.com', password: 'janepass1' } })).body.token;
    const farm = (await api('POST', '/api/agriculture/farms', { token: owner, body: { name: 'Juja Farm', location: 'Juja', size: 5, crop_type: 'maize' } })).body.farm;
    const season = (await api('POST', `/api/agriculture/farms/${farm.id}/seasons`, { token: owner, body: { name: 'Long rains 2026', start_date: '2026-03-01', crop_type: 'maize' } })).body.season;
    await api('POST', `/api/agriculture/seasons/${season.id}/outputs`, { token: owner, body: { output_type: 'harvest', quantity: 40, total_value: 120000, unit: 'bags' } });
    const cow = (await api('POST', '/api/dairy/animals', { token: owner, body: { tag_id: 'C-001', name: 'Daisy', species: 'cattle', purpose: 'dairy', purchase_price: 90000 } })).body.animal;
    const flock = (await api('POST', '/api/dairy/animals', { token: owner, body: { tag_id: 'P-001', name: 'Layers A', species: 'poultry', purpose: 'eggs', quantity: 200 } })).body.animal;
    const sold = (await api('POST', '/api/dairy/animals', { token: owner, body: { tag_id: 'C-002', name: 'Old Boy', species: 'cattle', purpose: 'meat', status: 'sold' } })).body.animal;

    // a second owner with their own farm, to test isolation
    const owner2 = (await api('POST', '/api/auth/register', { body: { name: 'Other Owner', email: 'other@example.com', password: 'otherpass1' } })).body.token;
    const farm2 = (await api('POST', '/api/agriculture/farms', { token: owner2, body: { name: 'Other Farm' } })).body.farm;
    const season2 = (await api('POST', `/api/agriculture/farms/${farm2.id}/seasons`, { token: owner2, body: { name: 'S', start_date: '2026-01-01' } })).body.season;
    const cow2 = (await api('POST', '/api/dairy/animals', { token: owner2, body: { tag_id: 'X-001', name: 'Theirs' } })).body.animal;

    realLog('\nOwner: team accounts without a business');
    let code; let hand; let milker; let both;
    await test('the owner gets one team code and an empty team, even with no business', async () => {
        const r = await api('GET', '/api/team', { token: owner });
        ok(r);
        assert.match(r.body.staff_code, /^[A-HJKMNP-Z2-9]{6}$/);
        assert.deepStrictEqual(r.body.accounts, []);
        assert.deepStrictEqual(r.body.businesses, []);
        code = r.body.staff_code;
        assert.strictEqual((await api('GET', '/api/team', { token: owner })).body.staff_code, code, 'the code is stable');
    });
    await test('farm-only, livestock-only and both-sections accounts can be created', async () => {
        let r = await api('POST', '/api/team/accounts', { token: owner, body: { display_name: 'Farm Hand', username: 'hand', password: 'secret123', can_farm: true } });
        ok(r, 201); hand = r.body.account;
        assert.deepStrictEqual([hand.can_business, hand.can_farm, hand.can_livestock], [false, true, false]);
        assert.strictEqual(hand.employee_id, null, 'no business, so no business employee record');
        r = await api('POST', '/api/team/accounts', { token: owner, body: { display_name: 'Milker', username: 'milker', password: 'secret456', can_livestock: true } });
        ok(r, 201); milker = r.body.account;
        r = await api('POST', '/api/team/accounts', { token: owner, body: { display_name: 'Manager', username: 'manager', password: 'secret789', can_farm: true, can_livestock: true } });
        ok(r, 201); both = r.body.account;
    });
    await test('account creation is validated (no section, business without a business, duplicate username)', async () => {
        ok(await api('POST', '/api/team/accounts', { token: owner, body: { display_name: 'X', username: 'nothing', password: 'secret123' } }), 400);
        ok(await api('POST', '/api/team/accounts', { token: owner, body: { display_name: 'X', username: 'bizless', password: 'secret123', can_business: true } }), 400);
        ok(await api('POST', '/api/team/accounts', { token: owner, body: { display_name: 'X', username: 'HAND', password: 'secret123', can_farm: true } }), 409);
        ok(await api('POST', '/api/team/accounts', { token: owner, body: { display_name: 'X', username: 'abc', password: '123', can_farm: true } }), 400);
    });
    await test('another owner cannot see, change or delete this team', async () => {
        assert.deepStrictEqual((await api('GET', '/api/team', { token: owner2 })).body.accounts, []);
        ok(await api('PUT', `/api/team/accounts/${hand.id}`, { token: owner2, body: { is_active: false } }), 404);
        ok(await api('DELETE', `/api/team/accounts/${hand.id}`, { token: owner2 }), 404);
        ok(await api('POST', `/api/team/accounts/${hand.id}/password`, { token: owner2, body: { password: 'hacked-pass' } }), 404);
        assert.notStrictEqual((await api('GET', '/api/team', { token: owner2 })).body.staff_code, code);
    });

    realLog('\nSign-in');
    let hToken; let mToken; let bToken;
    await test('employees sign in with the team code and get the sections they were given', async () => {
        let r = await api('POST', '/api/auth/staff-login', { body: { business_code: ` ${code.toLowerCase()} `, username: 'HAND', password: 'secret123' } });
        ok(r); hToken = r.body.token;
        assert.deepStrictEqual(r.body.user.modules, { business: false, farm: true, livestock: false });
        assert.strictEqual(r.body.user.business_id, null);
        r = await api('POST', '/api/auth/staff-login', { body: { team_code: code, username: 'milker', password: 'secret456' } });
        ok(r); mToken = r.body.token;
        assert.deepStrictEqual(r.body.user.modules, { business: false, farm: false, livestock: true });
        r = await api('POST', '/api/auth/staff-login', { body: { business_code: code, username: 'manager', password: 'secret789' } });
        ok(r); bToken = r.body.token;
        assert.deepStrictEqual(r.body.user.modules, { business: false, farm: true, livestock: true });
    });
    await test('the same username under a different owner is a different person', async () => {
        ok(await api('POST', '/api/team/accounts', { token: owner2, body: { display_name: 'Their Hand', username: 'hand', password: 'theirs-123', can_farm: true } }), 201);
        const theirCode = (await api('GET', '/api/team', { token: owner2 })).body.staff_code;
        ok(await api('POST', '/api/auth/staff-login', { body: { business_code: theirCode, username: 'hand', password: 'secret123' } }), 401);
        ok(await api('POST', '/api/auth/staff-login', { body: { business_code: code, username: 'hand', password: 'theirs-123' } }), 401);
        ok(await api('POST', '/api/auth/staff-login', { body: { business_code: theirCode, username: 'hand', password: 'theirs-123' } }));
    });

    realLog('\nFarm employee');
    await test('sees farms and seasons, but only names and dates (no totals, no income)', async () => {
        const farms = await api('GET', '/api/agriculture/farms', { token: hToken });
        ok(farms); assert.deepStrictEqual(farms.body.farms.map((f) => f.id), [farm.id]);
        assert.ok(!('season_count' in farms.body.farms[0]) && !('input_count' in farms.body.farms[0]));
        const seasons = await api('GET', `/api/agriculture/farms/${farm.id}/seasons`, { token: hToken });
        ok(seasons); assert.strictEqual(seasons.body.seasons.length, 1);
        const keys = Object.keys(seasons.body.seasons[0]);
        ['total_input_cost', 'total_output_value', 'total_labour_cost', 'expected_yield', 'notes'].forEach((k) => assert.ok(!keys.includes(k), `${k} leaked`));
    });
    let inputId; let labourId; let outputId;
    await test('records a farm expense, labour and a produce sale into the OWNER\'s season, stamped with their id', async () => {
        let r = await api('POST', `/api/agriculture/seasons/${season.id}/inputs`, { token: hToken, body: { input_type: 'fertilizer', description: 'DAP 50kg', quantity: 4, unit: 'bags', total_cost: 9200 } });
        ok(r, 201); inputId = r.body.input.id;
        r = await api('POST', `/api/agriculture/seasons/${season.id}/labour`, { token: hToken, body: { worker_name: 'Kamau', task_type: 'weeding', days_worked: 3, daily_wage: 500, work_date: today } });
        ok(r, 201); labourId = r.body.labour.id;
        r = await api('POST', `/api/agriculture/seasons/${season.id}/outputs`, { token: hToken, body: { output_type: 'sale', description: 'Maize', quantity: 10, unit: 'bags', total_value: 35000 } });
        ok(r, 201); outputId = r.body.output.id;
        assert.strictEqual(db.prepare('SELECT recorded_by_staff_id FROM farm_inputs WHERE id = ?').get(inputId).recorded_by_staff_id, hand.id);
        assert.strictEqual(db.prepare('SELECT recorded_by_staff_id FROM farm_labour WHERE id = ?').get(labourId).recorded_by_staff_id, hand.id);
        assert.strictEqual(db.prepare('SELECT recorded_by_staff_id FROM farm_outputs WHERE id = ?').get(outputId).recorded_by_staff_id, hand.id);
        // and the owner sees them like any other entry
        const ownerView = await api('GET', `/api/agriculture/seasons/${season.id}/inputs`, { token: owner });
        assert.ok(JSON.stringify(ownerView.body).includes('DAP 50kg'));
    });
    await test('bad entries are still validated by the normal rules', async () => {
        ok(await api('POST', `/api/agriculture/seasons/${season.id}/inputs`, { token: hToken, body: { description: 'no type or cost' } }), 400);
    });
    await test('cannot record into another owner\'s farm or season, even by guessing ids', async () => {
        ok(await api('GET', `/api/agriculture/farms/${farm2.id}/seasons`, { token: hToken }), 403);
        ok(await api('POST', `/api/agriculture/seasons/${season2.id}/inputs`, { token: hToken, body: { input_type: 'seed', total_cost: 1 } }), 403);
        assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM farm_inputs WHERE season_id = ?').get(season2.id).n, 0);
    });
    await test('cannot edit, delete or read back farm records, profit or anything else on the farm', async () => {
        const refused = [
            ['GET', `/api/agriculture/seasons/${season.id}/inputs`], ['GET', `/api/agriculture/seasons/${season.id}/outputs`], ['GET', `/api/agriculture/seasons/${season.id}/labour`],
            ['GET', `/api/agriculture/seasons/${season.id}/profitability`], ['PUT', `/api/agriculture/inputs/${inputId}`], ['DELETE', `/api/agriculture/inputs/${inputId}`],
            ['PUT', `/api/agriculture/outputs/${outputId}`], ['DELETE', `/api/agriculture/outputs/${outputId}`], ['PUT', `/api/agriculture/labour/${labourId}`],
            ['DELETE', `/api/agriculture/labour/${labourId}`], ['POST', '/api/agriculture/farms'], ['PUT', `/api/agriculture/farms/${farm.id}`], ['DELETE', `/api/agriculture/farms/${farm.id}`],
            ['POST', `/api/agriculture/farms/${farm.id}/seasons`], ['PUT', `/api/agriculture/seasons/${season.id}`], ['DELETE', `/api/agriculture/seasons/${season.id}`],
            ['POST', '/api/agriculture/auto-log-input'],
        ];
        const leaks = [];
        for (const [m, u] of refused) {
            const r = await api(m, u, { token: hToken, body: {} });
            if (r.status !== 403) leaks.push(`${m} ${u} -> ${r.status}`);
        }
        assert.deepStrictEqual(leaks, []);
        assert.ok(db.prepare('SELECT 1 FROM farm_inputs WHERE id = ?').get(inputId), 'record is untouched');
    });
    await test('a farm-only employee cannot reach livestock, business, reports or the team', async () => {
        const refused = [
            ['GET', '/api/dairy/animals'], ['GET', '/api/livestock/animals'], ['POST', `/api/dairy/animals/${cow.id}/milk`], ['POST', '/api/dairy/milk-sales'],
            ['GET', '/api/business'], ['GET', '/api/transactions'], ['GET', '/api/reports/reports'], ['GET', '/api/analytics/trends'], ['GET', '/api/team'],
            ['POST', '/api/team/accounts'], ['PUT', `/api/team/accounts/${both.id}`], ['GET', '/api/team/activity'], ['POST', '/api/team/code/regenerate'], ['GET', '/api/settings/profile'],
        ];
        const leaks = [];
        for (const [m, u] of refused) {
            const r = await api(m, u, { token: hToken, body: {} });
            if (r.status !== 403) leaks.push(`${m} ${u} -> ${r.status}`);
        }
        assert.deepStrictEqual(leaks, []);
    });

    realLog('\nLivestock employee');
    await test('sees only active animals and flocks, with no prices or production totals', async () => {
        const r = await api('GET', '/api/dairy/animals', { token: mToken });
        ok(r);
        assert.deepStrictEqual(r.body.animals.map((a) => a.id).sort(), [cow.id, flock.id].sort());
        assert.ok(!r.body.animals.some((a) => a.id === sold.id), 'sold animals are not offered');
        const keys = Object.keys(r.body.animals[0]);
        ['purchase_price', 'stats', 'milk_30d', 'notes'].forEach((k) => assert.ok(!keys.includes(k), `${k} leaked`));
        ok(await api('GET', '/api/livestock/animals', { token: mToken }));
    });
    let milkId; let eggId; let feedId; let vetId; let acaId; let milkSaleId; let lsId;
    await test('records milk, eggs, feed, vet, acaricide, milk sale and another sale; all stamped', async () => {
        let r = await api('POST', `/api/dairy/animals/${cow.id}/milk`, { token: mToken, body: { date: today, morning_yield: 8, evening_yield: 6 } });
        ok(r, 201); milkId = r.body.record.id;
        r = await api('POST', `/api/livestock/animals/${flock.id}/eggs`, { token: mToken, body: { date: today, eggs_collected: 150, broken: 3 } });
        ok(r, 201); eggId = r.body.record.id;
        r = await api('POST', `/api/dairy/animals/${cow.id}/feed`, { token: mToken, body: { feed_type: 'Dairy meal', total_cost: 3400 } });
        ok(r, 201); feedId = r.body.feed_cost.id;
        r = await api('POST', `/api/dairy/animals/${cow.id}/vet`, { token: mToken, body: { visit_date: today, diagnosis: 'Mastitis', cost: 1500 } });
        ok(r, 201); vetId = r.body.vet_record.id;
        r = await api('POST', `/api/dairy/animals/${cow.id}/acaricides`, { token: mToken, body: { application_date: today, product_name: 'Tick spray', total_cost: 800 } });
        ok(r, 201); acaId = r.body.acaricide_record.id;
        r = await api('POST', '/api/dairy/milk-sales', { token: mToken, body: { sale_date: today, quantity_liters: 12, price_per_liter: 55 } });
        ok(r, 201); milkSaleId = r.body.sale.id;
        r = await api('POST', '/api/dairy/livestock-sales', { token: mToken, body: { product_type: 'eggs', sale_date: today, quantity: 60, unit_price: 15 } });
        ok(r, 201); lsId = r.body.sale.id;
        const check = (table, id) => assert.strictEqual(db.prepare(`SELECT recorded_by_staff_id AS s FROM ${table} WHERE id = ?`).get(id).s, milker.id, table);
        check('milk_production', milkId); check('egg_production', eggId); check('feed_costs', feedId); check('veterinary_records', vetId);
        check('acaricide_records', acaId); check('milk_sales', milkSaleId); check('livestock_sales', lsId);
    });
    await test('selling a bird or animal never changes the owner\'s stock list when an employee records it', async () => {
        const r = await api('POST', '/api/dairy/livestock-sales', { token: mToken, body: { product_type: 'birds', animal_id: flock.id, sale_date: today, quantity: 50, unit_price: 600, remove_from_stock: true } });
        ok(r, 201);
        assert.strictEqual(db.prepare('SELECT quantity FROM animals WHERE id = ?').get(flock.id).quantity, 200);
        // the owner can still do it
        const own = await api('POST', '/api/dairy/livestock-sales', { token: owner, body: { product_type: 'birds', animal_id: flock.id, sale_date: today, quantity: 10, unit_price: 600, remove_from_stock: true } });
        ok(own, 201);
        assert.strictEqual(db.prepare('SELECT quantity FROM animals WHERE id = ?').get(flock.id).quantity, 190);
    });
    await test('cannot add, edit, remove or change animals, flock numbers, events or read profit and sales history', async () => {
        const refused = [
            ['POST', '/api/dairy/animals'], ['PUT', `/api/dairy/animals/${cow.id}`], ['DELETE', `/api/dairy/animals/${cow.id}`], ['GET', `/api/dairy/animals/${cow.id}`],
            ['POST', `/api/dairy/animals/${flock.id}/events`], ['GET', `/api/dairy/animals/${cow.id}/milk`], ['GET', `/api/dairy/animals/${cow.id}/feed`],
            ['PUT', `/api/dairy/milk/${milkId}`], ['DELETE', `/api/dairy/milk/${milkId}`], ['DELETE', `/api/dairy/eggs/${eggId}`], ['DELETE', `/api/dairy/feed/${feedId}`],
            ['GET', '/api/dairy/milk-sales'], ['PUT', `/api/dairy/milk-sales/${milkSaleId}`], ['DELETE', `/api/dairy/milk-sales/${milkSaleId}`],
            ['GET', '/api/dairy/livestock-sales'], ['DELETE', `/api/dairy/livestock-sales/${lsId}`], ['GET', '/api/dairy/profitability'], ['GET', '/api/dairy/overview'],
            ['GET', '/api/agriculture/farms'], ['POST', `/api/agriculture/seasons/${season.id}/inputs`],
        ];
        const leaks = [];
        for (const [m, u] of refused) {
            const r = await api(m, u, { token: mToken, body: {} });
            if (r.status !== 403) leaks.push(`${m} ${u} -> ${r.status}`);
        }
        assert.deepStrictEqual(leaks, []);
        assert.strictEqual(db.prepare('SELECT status FROM animals WHERE id = ?').get(cow.id).status, 'active');
    });
    await test('cannot record against another owner\'s animal', async () => {
        ok(await api('POST', `/api/dairy/animals/${cow2.id}/milk`, { token: mToken, body: { date: today, total_yield: 5 } }), 403);
        ok(await api('POST', `/api/dairy/animals/${cow2.id}/feed`, { token: mToken, body: { feed_type: 'x', total_cost: 1 } }), 403);
    });

    realLog('\nWhat employees see of their own work');
    await test('"my entries" lists today\'s entries for that employee only, in their section only', async () => {
        const mine = await api('GET', '/api/staff/my-entries', { token: mToken });
        ok(mine);
        const kinds = mine.body.entries.map((e) => e.kind).sort();
        assert.deepStrictEqual(kinds, ['acaricide', 'eggs', 'feed', 'livestock_sale', 'livestock_sale', 'milk', 'milk_sale', 'vet']);
        assert.ok(mine.body.entries.every((e) => e.module === 'livestock'));
        const farmHand = await api('GET', '/api/staff/my-entries', { token: hToken });
        ok(farmHand); assert.deepStrictEqual(farmHand.body.entries.map((e) => e.kind).sort(), ['farm_input', 'farm_labour', 'farm_sale']);
        assert.ok(!JSON.stringify(farmHand.body).includes('Daisy'));
        const manager = await api('GET', '/api/staff/my-entries', { token: bToken });
        ok(manager); assert.deepStrictEqual(manager.body.entries, []);
        ok(await api('GET', '/api/staff/my-entries', { token: owner }), 403);
    });
    await test('entries recorded on an earlier day do not show up as "today"', async () => {
        db.prepare("UPDATE milk_production SET created_at = '2020-01-01 10:00:00' WHERE id = ?").run(milkId);
        const mine = await api('GET', '/api/staff/my-entries', { token: mToken });
        assert.ok(!mine.body.entries.some((e) => e.kind === 'milk'));
    });
    await test('/api/staff/me reports the sections and no business', async () => {
        const me = await api('GET', '/api/staff/me', { token: bToken });
        ok(me); assert.deepStrictEqual(me.body.modules, { business: false, farm: true, livestock: true }); assert.strictEqual(me.body.business, null);
    });

    realLog('\nOwner stays in control');
    await test('the owner\'s live feed shows farm and livestock work with the employee\'s name', async () => {
        const r = await api('GET', '/api/team/activity', { token: owner });
        ok(r);
        const byAction = (a) => r.body.activity.filter((x) => x.action === a);
        assert.ok(byAction('farm_sale').some((x) => x.staff_name === 'Farm Hand' && x.amount === 35000));
        assert.ok(byAction('farm_input').some((x) => x.amount === 9200));
        assert.ok(byAction('farm_labour').some((x) => x.amount === 1500));
        assert.ok(byAction('milk').some((x) => x.staff_name === 'Milker' && /14/.test(x.summary)));
        ['eggs', 'feed', 'vet', 'acaricide', 'milk_sale', 'livestock_sale', 'login'].forEach((a) => assert.ok(byAction(a).length, `missing ${a}`));
        const since = await api('GET', `/api/team/activity?since_id=${r.body.latest_id}`, { token: owner });
        assert.strictEqual(since.body.activity.length, 0);
        assert.ok((await api('GET', `/api/team/activity?staff_id=${milker.id}`, { token: owner })).body.activity.every((a) => a.staff_id === milker.id));
        assert.deepStrictEqual((await api('GET', '/api/team/activity', { token: owner2 })).body.activity.filter((a) => a.staff_name === 'Milker'), []);
    });
    await test('the team list shows how many farm and livestock entries each person made today', async () => {
        const list = (await api('GET', '/api/team', { token: owner })).body.accounts;
        assert.strictEqual(list.find((a) => a.id === hand.id).today_field_entries, 3);
        assert.ok(list.find((a) => a.id === milker.id).today_field_entries >= 7);
    });
    await test('changing what someone can do signs them out so their screens update', async () => {
        const before = db.prepare('SELECT session_version FROM staff_accounts WHERE id = ?').get(hand.id).session_version;
        const r = await api('PUT', `/api/team/accounts/${hand.id}`, { token: owner, body: { can_livestock: true } });
        ok(r); assert.strictEqual(r.body.account.can_livestock, true);
        assert.strictEqual(db.prepare('SELECT session_version FROM staff_accounts WHERE id = ?').get(hand.id).session_version, before + 1);
        const stale = await api('GET', '/api/agriculture/farms', { token: hToken });
        ok(stale, 401); assert.strictEqual(stale.body.code, 'staff_revoked');
        const login = await api('POST', '/api/auth/staff-login', { body: { business_code: code, username: 'hand', password: 'secret123' } });
        ok(login); hToken = login.body.token;
        assert.deepStrictEqual(login.body.user.modules, { business: false, farm: true, livestock: true });
        ok(await api('GET', '/api/dairy/animals', { token: hToken }));
    });
    await test('taking a section away stops that section at once; an account with nothing left is refused', async () => {
        ok(await api('PUT', `/api/team/accounts/${hand.id}`, { token: owner, body: { can_farm: false } }));
        const login = await api('POST', '/api/auth/staff-login', { body: { business_code: code, username: 'hand', password: 'secret123' } });
        ok(login); hToken = login.body.token;
        ok(await api('GET', '/api/agriculture/farms', { token: hToken }), 403);
        ok(await api('GET', '/api/dairy/animals', { token: hToken }));
        ok(await api('PUT', `/api/team/accounts/${hand.id}`, { token: owner, body: { can_livestock: false } }), 400);
    });
    await test('disabling signs an employee out immediately; their past entries stay and removal only disables', async () => {
        ok(await api('PUT', `/api/team/accounts/${milker.id}`, { token: owner, body: { is_active: false } }));
        const blocked = await api('GET', '/api/dairy/animals', { token: mToken });
        ok(blocked, 401); assert.strictEqual(blocked.body.code, 'staff_revoked');
        ok(await api('POST', '/api/auth/staff-login', { body: { business_code: code, username: 'milker', password: 'secret456' } }), 403);
        const del = await api('DELETE', `/api/team/accounts/${milker.id}`, { token: owner });
        ok(del); assert.strictEqual(del.body.deactivated, true);
        assert.ok(db.prepare('SELECT 1 FROM staff_accounts WHERE id = ?').get(milker.id));
        assert.strictEqual(db.prepare('SELECT recorded_by_staff_id AS s FROM feed_costs WHERE id = ?').get(feedId).s, milker.id);
    });
    await test('an account with no entries is deleted outright', async () => {
        const fresh = (await api('POST', '/api/team/accounts', { token: owner, body: { display_name: 'Temp', username: 'temp', password: 'secret123', can_farm: true } })).body.account;
        const del = await api('DELETE', `/api/team/accounts/${fresh.id}`, { token: owner });
        ok(del); assert.ok(!del.body.deactivated);
        assert.ok(!db.prepare('SELECT 1 FROM staff_accounts WHERE id = ?').get(fresh.id));
    });
    await test('a password reset signs the employee out; the new password works', async () => {
        ok(await api('POST', `/api/team/accounts/${both.id}/password`, { token: owner, body: { password: 'fresh-pass-1' } }));
        ok(await api('GET', '/api/agriculture/farms', { token: bToken }), 401);
        ok(await api('POST', '/api/auth/staff-login', { body: { business_code: code, username: 'manager', password: 'secret789' } }), 401);
        const r = await api('POST', '/api/auth/staff-login', { body: { business_code: code, username: 'manager', password: 'fresh-pass-1' } });
        ok(r); bToken = r.body.token;
        ok(await api('POST', `/api/team/accounts/${both.id}/password`, { token: owner, body: { password: '123' } }), 400);
    });
    await test('making a new team code kills the old one', async () => {
        const r = await api('POST', '/api/team/code/regenerate', { token: owner });
        ok(r); assert.notStrictEqual(r.body.staff_code, code);
        ok(await api('POST', '/api/auth/staff-login', { body: { business_code: code, username: 'manager', password: 'fresh-pass-1' } }), 401);
        ok(await api('POST', '/api/auth/staff-login', { body: { business_code: r.body.staff_code, username: 'manager', password: 'fresh-pass-1' } }));
        code = r.body.staff_code;
    });
    await test('five wrong passwords lock the account; the owner can unlock it', async () => {
        for (let i = 0; i < 5; i++) ok(await api('POST', '/api/auth/staff-login', { body: { business_code: code, username: 'manager', password: 'wrong-pass' } }), 401);
        ok(await api('POST', '/api/auth/staff-login', { body: { business_code: code, username: 'manager', password: 'fresh-pass-1' } }), 429);
        ok(await api('PUT', `/api/team/accounts/${both.id}`, { token: owner, body: { unlock: true } }));
        ok(await api('POST', '/api/auth/staff-login', { body: { business_code: code, username: 'manager', password: 'fresh-pass-1' } }));
    });

    realLog('\nBusiness plus farm on one account');
    let biz; let combo; let cToken; let bizOnly; let bizToken;
    await test('with a business, one employee can have business AND farm access; business-only stays business-only', async () => {
        biz = (await api('POST', '/api/business', { token: owner, body: { name: 'Farm Shop', type: 'Retail', description: '', registration_number: '', location: 'Juja' } })).body.business;
        const product = (await api('POST', `/api/business/${biz.id}/products`, { token: owner, body: { name: 'Salt', selling_price: 50, cost_price: 30, opening_stock: 20 } })).body.product;
        let r = await api('POST', '/api/team/accounts', { token: owner, body: { display_name: 'Combo', username: 'combo', password: 'secret123', can_business: true, can_farm: true } });
        ok(r, 201); combo = r.body.account;
        assert.strictEqual(combo.business_id, biz.id, 'the only business is picked automatically');
        assert.ok(combo.employee_id, 'a business employee record is created for payroll and sales credit');
        r = await api('POST', '/api/team/accounts', { token: owner, body: { display_name: 'Cashier', username: 'cashier', password: 'secret123', can_business: true } });
        ok(r, 201); bizOnly = r.body.account;

        r = await api('POST', '/api/auth/staff-login', { body: { business_code: code, username: 'combo', password: 'secret123' } });
        ok(r); cToken = r.body.token;
        assert.deepStrictEqual(r.body.user.modules, { business: true, farm: true, livestock: false });
        assert.strictEqual(r.body.user.business_id, biz.id);
        ok(await api('POST', `/api/business/${biz.id}/sales`, { token: cToken, body: { items: [{ product_id: product.id, quantity: 2 }], payment_method: 'cash' } }), 201);
        ok(await api('POST', `/api/agriculture/seasons/${season.id}/inputs`, { token: cToken, body: { input_type: 'seed', total_cost: 2000 } }), 201);
        ok(await api('GET', '/api/dairy/animals', { token: cToken }), 403);

        r = await api('POST', '/api/auth/staff-login', { body: { business_code: code, username: 'cashier', password: 'secret123' } });
        ok(r); bizToken = r.body.token;
        ok(await api('GET', `/api/business/${biz.id}/products`, { token: bizToken }));
        ok(await api('GET', '/api/agriculture/farms', { token: bizToken }), 403);
        ok(await api('POST', `/api/agriculture/seasons/${season.id}/inputs`, { token: bizToken, body: { input_type: 'seed', total_cost: 1 } }), 403);
    });
    await test('the original business URLs still work and list only that business\'s staff', async () => {
        const r = await api('GET', `/api/business/${biz.id}/staff`, { token: owner });
        ok(r); assert.strictEqual(r.body.staff_code, code);
        assert.deepStrictEqual(r.body.accounts.map((a) => a.username).sort(), ['cashier', 'combo']);
        const created = await api('POST', `/api/business/${biz.id}/staff`, { token: owner, body: { display_name: 'Legacy', username: 'legacy', password: 'secret123' } });
        ok(created, 201); assert.deepStrictEqual([created.body.account.can_business, created.body.account.can_farm], [true, false]);
    });
    await test('a business employee cannot be moved to a business the owner does not have', async () => {
        const biz2 = (await api('POST', '/api/business', { token: owner2, body: { name: 'Elsewhere', type: 'Retail', description: '', registration_number: '', location: '' } })).body.business;
        ok(await api('PUT', `/api/team/accounts/${combo.id}`, { token: owner, body: { business_id: biz2.id } }), 404);
        ok(await api('POST', '/api/team/accounts', { token: owner, body: { display_name: 'Spy', username: 'spy', password: 'secret123', can_business: true, business_id: biz2.id } }), 404);
    });
    await test('with two businesses the owner must say which one', async () => {
        await api('POST', '/api/business', { token: owner, body: { name: 'Second Shop', type: 'Retail', description: '', registration_number: '', location: '' } });
        ok(await api('POST', '/api/team/accounts', { token: owner, body: { display_name: 'Pick', username: 'pickone', password: 'secret123', can_business: true } }), 400);
    });
    await test('deleting a business keeps its employees\' farm access but removes their business access', async () => {
        const b3 = (await api('POST', '/api/business', { token: owner2, body: { name: 'Temp Shop', type: 'Retail', description: '', registration_number: '', location: '' } })).body.business;
        const acc = (await api('POST', '/api/team/accounts', { token: owner2, body: { display_name: 'Two', username: 'two', password: 'secret123', can_business: true, can_farm: true, business_id: b3.id } })).body.account;
        const del = await api('DELETE', `/api/business/${b3.id}`, { token: owner2 });
        ok(del);
        const row = db.prepare('SELECT business_id, can_farm FROM staff_accounts WHERE id = ?').get(acc.id);
        assert.strictEqual(row.business_id, null); assert.strictEqual(row.can_farm, 1);
    });

    realLog('\nUpgrading an existing database');
    await test('old business-only accounts and their activity survive the move to owner-level accounts', async () => {
        const { migrateTeam } = require('../../src/db/teamSchema');
        const ownerId = db.prepare("SELECT id FROM users WHERE email = 'jane@example.com'").get().id;
        const bizId = db.prepare('SELECT id FROM businesses WHERE user_id = ? ORDER BY id LIMIT 1').get(ownerId).id;
        const empId = db.prepare('INSERT INTO employees (business_id, name) VALUES (?, ?)').run(bizId, 'Old Timer').lastInsertRowid;
        db.pragma('foreign_keys = OFF');
        db.exec(`
            DROP TABLE staff_activity; DROP TABLE staff_accounts;
            CREATE TABLE staff_accounts (
                id INTEGER PRIMARY KEY AUTOINCREMENT, business_id INTEGER NOT NULL, employee_id INTEGER, display_name TEXT NOT NULL,
                username TEXT NOT NULL COLLATE NOCASE, password_hash TEXT NOT NULL, is_active INTEGER NOT NULL DEFAULT 1,
                session_version INTEGER NOT NULL DEFAULT 1, failed_attempts INTEGER NOT NULL DEFAULT 0, locked_until TEXT, last_login_at TEXT,
                created_at TEXT DEFAULT CURRENT_TIMESTAMP, UNIQUE (business_id, username),
                FOREIGN KEY (business_id) REFERENCES businesses(id) ON DELETE CASCADE, FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE SET NULL);
            CREATE TABLE staff_activity (
                id INTEGER PRIMARY KEY AUTOINCREMENT, business_id INTEGER NOT NULL, staff_id INTEGER, staff_name TEXT, action TEXT NOT NULL,
                ref_type TEXT, ref_id INTEGER, summary TEXT, amount REAL, created_at TEXT DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (business_id) REFERENCES businesses(id) ON DELETE CASCADE, FOREIGN KEY (staff_id) REFERENCES staff_accounts(id) ON DELETE SET NULL);
        `);
        db.pragma('foreign_keys = ON');
        const hash = require('bcrypt').hashSync('oldpass123', 4);
        const accId = db.prepare('INSERT INTO staff_accounts (business_id, employee_id, display_name, username, password_hash) VALUES (?, ?, ?, ?, ?)').run(bizId, empId, 'Old Timer', 'oldtimer', hash).lastInsertRowid;
        db.prepare('INSERT INTO staff_activity (business_id, staff_id, staff_name, action, summary, amount) VALUES (?, ?, ?, ?, ?, ?)').run(bizId, accId, 'Old Timer', 'sale', 'Sale #1', 500);
        db.prepare('UPDATE users SET staff_code = NULL WHERE id = ?').run(ownerId);
        db.prepare("UPDATE businesses SET staff_code = 'OLDC0D' WHERE id = ?").run(bizId);

        migrateTeam(db);
        migrateTeam(db); // running it twice changes nothing

        const row = db.prepare('SELECT * FROM staff_accounts WHERE id = ?').get(accId);
        assert.deepStrictEqual([row.owner_id, row.business_id, row.can_business, row.can_farm, row.can_livestock, row.display_name], [ownerId, bizId, 1, 0, 0, 'Old Timer']);
        const act = db.prepare('SELECT * FROM staff_activity WHERE staff_id = ?').get(accId);
        assert.deepStrictEqual([act.owner_id, act.business_id, act.amount], [ownerId, bizId, 500]);
        assert.strictEqual(db.prepare('SELECT staff_code FROM users WHERE id = ?').get(ownerId).staff_code, 'OLDC0D', 'the owner keeps the code employees already know');
        // and they can still sign in with it and work in their business
        const login = await api('POST', '/api/auth/staff-login', { body: { business_code: 'OLDC0D', username: 'oldtimer', password: 'oldpass123' } });
        ok(login); assert.deepStrictEqual(login.body.user.modules, { business: true, farm: false, livestock: false });
        ok(await api('GET', `/api/business/${bizId}/products`, { token: login.body.token }));
        ok(await api('GET', '/api/agriculture/farms', { token: login.body.token }), 403);
        assert.deepStrictEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    });

    realLog(`\n${passed} passed, ${failures.length} failed`);
    if (failures.length) realLog(`Failed: ${failures.join('; ')}`);
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    process.exit(failures.length ? 1 : 0);
})().catch((err) => { console.error('Test crashed:', err); process.exit(1); });
