/**
 * Employee (staff) accounts for the owner's whole account: business, farm and livestock.
 *
 *   publicRouter  -> mounted at /api/auth   POST /staff-login
 *   meRouter      -> mounted at /api/staff  GET  /me, /my-entries      (employee token)
 *   teamRouter    -> mounted at /api/team   accounts, code, activity   (OWNER only)
 *   router        -> mounted at /api/business  /:businessId/staff...   (OWNER only, the original business-scoped URLs)
 *
 * Employees sign in with: team code + username + password. The owner chooses which sections each
 * person may work in. Their token acts on the owner's account (see middleware/staffAccess.js), so
 * everything they record is the owner's data and is also written to the staff_activity feed.
 */
const express = require('express');
const bcrypt = require('bcrypt');
const { getDb } = require('../db');
const { generateStaffToken } = require('../middleware/auth');
const { newUniqueCode, STAFF_ENTRY_TABLES } = require('../db/teamSchema');
const { logStaffActivity } = require('../utils/staffActivity');
const { modulesOf } = require('../middleware/staffAccess');

const TZ = parseInt(process.env.BUSINESS_TZ_OFFSET || '3', 10);
const LOCAL = `'${TZ >= 0 ? '+' : ''}${TZ} hours'`;
const localToday = () => new Date(Date.now() + TZ * 3600 * 1000).toISOString().slice(0, 10);

const MAX_FAILED_ATTEMPTS = 5;
const LOCK_MINUTES = 15;
const MIN_PASSWORD = 6;
const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{2,29}$/i;

function fail(status, message) {
    const err = new Error(message);
    err.status = status;
    throw err;
}

const handle = (fn) => async (req, res) => {
    try {
        await fn(req, res, getDb());
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        console.error('Staff error:', err);
        res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }
};

// ============================================
// SHARED HELPERS
// ============================================

/** The owner's team code (created the first time it is needed). */
function ensureOwnerCode(db, ownerId) {
    const row = db.prepare('SELECT staff_code FROM users WHERE id = ?').get(ownerId);
    if (row && row.staff_code) return row.staff_code;
    const code = newUniqueCode(db);
    db.prepare('UPDATE users SET staff_code = ? WHERE id = ?').run(code, ownerId);
    return code;
}

/**
 * New team code. Codes older than this one stop working everywhere, including the per-business
 * codes from before employees could work outside the business section.
 */
function rotateOwnerCode(db, ownerId) {
    return db.transaction(() => {
        const code = newUniqueCode(db);
        db.prepare('UPDATE users SET staff_code = ? WHERE id = ?').run(code, ownerId);
        for (const b of db.prepare('SELECT id FROM businesses WHERE user_id = ?').all(ownerId)) {
            db.prepare('UPDATE businesses SET staff_code = ? WHERE id = ?').run(newUniqueCode(db), b.id);
        }
        return code;
    })();
}

function accountRows(db, ownerId, { businessId = null } = {}) {
    const today = localToday();
    const fieldToday = STAFF_ENTRY_TABLES
        .map((t) => `SELECT 1 FROM ${t} WHERE recorded_by_staff_id = sa.id AND date(created_at, ${LOCAL}) = '${today}'`)
        .join(' UNION ALL ');
    const params = [today, today, today, ownerId];
    let where = 'sa.owner_id = ?';
    if (businessId) { where += ' AND sa.business_id = ?'; params.push(businessId); }
    return db.prepare(`
        SELECT sa.id, sa.display_name, sa.username, sa.is_active, sa.employee_id, sa.business_id, sa.last_login_at, sa.created_at, sa.locked_until,
               sa.can_business, sa.can_farm, sa.can_livestock,
               b.name AS business_name,
               e.role AS employee_role, e.phone AS employee_phone, br.name AS branch_name,
               (SELECT COUNT(*) FROM sales s WHERE s.recorded_by_staff_id = sa.id AND s.status = 'completed') AS sales_count,
               (SELECT COALESCE(SUM(total), 0) FROM sales s WHERE s.recorded_by_staff_id = sa.id AND s.status = 'completed') AS sales_total,
               (SELECT COUNT(*) FROM sales s WHERE s.recorded_by_staff_id = sa.id AND s.status = 'completed' AND date(s.created_at, ${LOCAL}) = ?) AS today_sales_count,
               (SELECT COALESCE(SUM(total), 0) FROM sales s WHERE s.recorded_by_staff_id = sa.id AND s.status = 'completed' AND date(s.created_at, ${LOCAL}) = ?) AS today_sales_total,
               (SELECT COALESCE(SUM(amount), 0) FROM business_transactions t WHERE t.recorded_by_staff_id = sa.id AND date(t.transaction_date) = ?) AS today_expenses_total,
               (SELECT COUNT(*) FROM (${fieldToday})) AS today_field_entries
        FROM staff_accounts sa
        LEFT JOIN businesses b ON b.id = sa.business_id
        LEFT JOIN employees e ON e.id = sa.employee_id
        LEFT JOIN branches br ON br.id = e.branch_id
        WHERE ${where} ORDER BY sa.is_active DESC, sa.display_name ASC
    `).all(...params).map((r) => ({
        ...r,
        can_business: !!r.can_business,
        can_farm: !!r.can_farm,
        can_livestock: !!r.can_livestock,
        is_locked: !!(r.locked_until && new Date(r.locked_until) > new Date()),
    }));
}

function validatePassword(password, username) {
    if (typeof password !== 'string' || password.length < MIN_PASSWORD) fail(400, `Password must be at least ${MIN_PASSWORD} characters`);
    if (username && password.toLowerCase() === String(username).toLowerCase()) fail(400, 'Password cannot be the same as the username');
}

function ownedAccount(db, id, ownerId) {
    const row = db.prepare('SELECT * FROM staff_accounts WHERE id = ? AND owner_id = ?').get(id, ownerId);
    if (!row) fail(404, 'Employee account not found');
    return row;
}

const flag = (value, fallback) => (value === undefined ? fallback : (value ? 1 : 0));

/** Which business a business-access account belongs to: the one named, or the owner's only one. */
function resolveBusiness(db, ownerId, requestedId) {
    if (requestedId) {
        const b = db.prepare('SELECT * FROM businesses WHERE id = ? AND user_id = ?').get(requestedId, ownerId);
        if (!b) fail(404, 'Business not found');
        return b;
    }
    const all = db.prepare('SELECT * FROM businesses WHERE user_id = ? ORDER BY id').all(ownerId);
    if (all.length === 0) fail(400, 'Add a business first, or untick Business for this employee');
    if (all.length > 1) fail(400, 'Choose which business this employee works in');
    return all[0];
}

function createAccount(db, ownerId, b, defaults = {}) {
    const displayName = String(b.display_name || '').trim();
    const username = String(b.username || '').trim();
    if (!displayName) fail(400, 'Employee name is required');
    if (!USERNAME_RE.test(username)) fail(400, 'Username must be 3-30 letters, numbers, dots, dashes or underscores');
    validatePassword(b.password, username);
    if (db.prepare('SELECT 1 FROM staff_accounts WHERE owner_id = ? AND username = ?').get(ownerId, username)) {
        fail(409, 'That username is already taken');
    }

    const canBusiness = flag(b.can_business, defaults.can_business === undefined ? 0 : defaults.can_business);
    const canFarm = flag(b.can_farm, 0);
    const canLivestock = flag(b.can_livestock, 0);
    if (!canBusiness && !canFarm && !canLivestock) fail(400, 'Choose at least one section this employee can work in');

    const business = canBusiness ? resolveBusiness(db, ownerId, b.business_id || defaults.business_id) : null;

    let employeeId = null;
    if (business) {
        if (b.employee_id) {
            const emp = db.prepare('SELECT id FROM employees WHERE id = ? AND business_id = ?').get(b.employee_id, business.id);
            if (!emp) fail(404, 'Employee record not found');
            if (db.prepare('SELECT 1 FROM staff_accounts WHERE employee_id = ?').get(emp.id)) fail(409, 'That employee already has a login');
            employeeId = emp.id;
        }
        if (b.branch_id && !db.prepare('SELECT 1 FROM branches WHERE id = ? AND business_id = ?').get(b.branch_id, business.id)) {
            fail(400, 'Branch not found for this business');
        }
    }

    const hash = bcrypt.hashSync(b.password, 10);
    const accountId = db.transaction(() => {
        // Business staff are linked to an employee record so sales per cashier and payroll keep working
        if (business && !employeeId) {
            employeeId = db.prepare('INSERT INTO employees (business_id, branch_id, name, phone, role) VALUES (?, ?, ?, ?, ?)')
                .run(business.id, b.branch_id || null, displayName, b.phone || null, b.role || 'cashier').lastInsertRowid;
        }
        return db.prepare(`
            INSERT INTO staff_accounts (owner_id, business_id, employee_id, display_name, username, password_hash, can_business, can_farm, can_livestock)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(ownerId, business ? business.id : null, employeeId, displayName, username, hash, canBusiness, canFarm, canLivestock).lastInsertRowid;
    })();
    return Number(accountId);
}

function updateAccount(db, ownerId, accountId, b) {
    const acc = ownedAccount(db, accountId, ownerId);
    const name = b.display_name === undefined ? acc.display_name : String(b.display_name).trim();
    if (!name) fail(400, 'Employee name is required');
    const active = flag(b.is_active, acc.is_active);
    const unlock = b.unlock ? { failed_attempts: 0, locked_until: null } : { failed_attempts: acc.failed_attempts, locked_until: acc.locked_until };

    const canBusiness = flag(b.can_business, acc.can_business);
    const canFarm = flag(b.can_farm, acc.can_farm);
    const canLivestock = flag(b.can_livestock, acc.can_livestock);
    if (!canBusiness && !canFarm && !canLivestock) fail(400, 'Choose at least one section this employee can work in. To stop them working, disable the login instead.');

    let businessId = acc.business_id;
    let employeeId = acc.employee_id;
    if (canBusiness) {
        const business = resolveBusiness(db, ownerId, b.business_id || acc.business_id);
        businessId = business.id;
        if (businessId !== acc.business_id) employeeId = null; // the old employee record belonged to another business
        if (!employeeId) {
            employeeId = db.prepare('INSERT INTO employees (business_id, name, role) VALUES (?, ?, ?)').run(business.id, name, 'cashier').lastInsertRowid;
        }
    }

    // Different access means different screens, so the employee signs in again to pick them up
    const accessChanged = canBusiness !== acc.can_business || canFarm !== acc.can_farm || canLivestock !== acc.can_livestock || businessId !== acc.business_id;
    db.prepare(`
        UPDATE staff_accounts SET display_name = ?, is_active = ?, failed_attempts = ?, locked_until = ?,
               can_business = ?, can_farm = ?, can_livestock = ?, business_id = ?, employee_id = ?,
               session_version = session_version + ?
        WHERE id = ?
    `).run(name, active, unlock.failed_attempts, unlock.locked_until, canBusiness, canFarm, canLivestock, businessId, employeeId, accessChanged ? 1 : 0, acc.id);
    return acc.id;
}

async function setPassword(db, ownerId, accountId, password) {
    const acc = ownedAccount(db, accountId, ownerId);
    validatePassword(password, acc.username);
    const hash = await bcrypt.hash(password, 10);
    // Bumping session_version signs the employee out everywhere
    db.prepare('UPDATE staff_accounts SET password_hash = ?, session_version = session_version + 1, failed_attempts = 0, locked_until = NULL WHERE id = ?')
        .run(hash, acc.id);
}

function hasEntries(db, accountId) {
    const tables = ['sales', 'business_transactions', ...STAFF_ENTRY_TABLES];
    return tables.some((t) => db.prepare(`SELECT 1 FROM ${t} WHERE recorded_by_staff_id = ? LIMIT 1`).get(accountId));
}

function removeAccount(db, ownerId, accountId) {
    const acc = ownedAccount(db, accountId, ownerId);
    if (hasEntries(db, acc.id)) {
        // Keep the account row so past entries still show who recorded them
        db.prepare('UPDATE staff_accounts SET is_active = 0, session_version = session_version + 1 WHERE id = ?').run(acc.id);
        return { success: true, deactivated: true };
    }
    db.prepare('DELETE FROM staff_accounts WHERE id = ?').run(acc.id);
    return { success: true };
}

function activityFeed(db, ownerId, query, businessId = null) {
    const limit = Math.min(parseInt(query.limit || '50', 10) || 50, 200);
    let sql = 'SELECT * FROM staff_activity WHERE owner_id = ?';
    const params = [ownerId];
    if (businessId) { sql += ' AND business_id = ?'; params.push(businessId); }
    if (query.staff_id) { sql += ' AND staff_id = ?'; params.push(query.staff_id); }
    if (query.since_id) { sql += ' AND id > ?'; params.push(query.since_id); }
    sql += ' ORDER BY id DESC LIMIT ?';
    params.push(limit);
    const activity = db.prepare(sql).all(...params);
    let latestSql = 'SELECT COALESCE(MAX(id), 0) AS id FROM staff_activity WHERE owner_id = ?';
    const latestParams = [ownerId];
    if (businessId) { latestSql += ' AND business_id = ?'; latestParams.push(businessId); }
    return { activity, latest_id: db.prepare(latestSql).get(...latestParams).id };
}

// ============================================
// PUBLIC: EMPLOYEE LOGIN
// ============================================

const publicRouter = express.Router();

// Small per-IP limiter for this endpoint only (the global limiter is far too loose for password guessing)
const loginHits = new Map();
function loginLimiter(req, res, next) {
    const key = req.ip || 'unknown';
    const now = Date.now();
    const recent = (loginHits.get(key) || []).filter((t) => now - t < 60000);
    if (recent.length >= 20) return res.status(429).json({ error: 'Too many sign-in attempts. Please wait a minute.' });
    recent.push(now);
    loginHits.set(key, recent);
    next();
}

// Compared against when the account does not exist, so response time does not reveal valid usernames
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 10);
const BAD_LOGIN = 'Wrong team code, username or password';

publicRouter.post('/staff-login', loginLimiter, handle(async (req, res, db) => {
    const code = String(req.body.business_code || req.body.team_code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const username = String(req.body.username || '').trim();
    const password = String(req.body.password || '');
    if (!code || !username || !password) fail(400, 'Team code, username and password are required');

    // The team code belongs to the owner. Codes handed out per business before then still work until the owner makes a new one.
    const owner = db.prepare('SELECT id FROM users WHERE staff_code = ?').get(code)
        || db.prepare('SELECT user_id AS id FROM businesses WHERE staff_code = ?').get(code)
        || null;
    const staff = owner ? db.prepare('SELECT * FROM staff_accounts WHERE owner_id = ? AND username = ?').get(owner.id, username) : null;

    if (staff && staff.locked_until && new Date(staff.locked_until) > new Date()) {
        const mins = Math.max(1, Math.ceil((new Date(staff.locked_until) - new Date()) / 60000));
        fail(429, `Too many wrong attempts. Try again in ${mins} minute${mins === 1 ? '' : 's'}.`);
    }

    const valid = await bcrypt.compare(password, staff ? staff.password_hash : DUMMY_HASH);
    if (!staff || !valid) {
        if (staff) {
            const attempts = staff.failed_attempts + 1;
            if (attempts >= MAX_FAILED_ATTEMPTS) {
                const until = new Date(Date.now() + LOCK_MINUTES * 60000).toISOString();
                db.prepare('UPDATE staff_accounts SET failed_attempts = 0, locked_until = ? WHERE id = ?').run(until, staff.id);
            } else {
                db.prepare('UPDATE staff_accounts SET failed_attempts = ? WHERE id = ?').run(attempts, staff.id);
            }
            logStaffActivity(db, {
                owner_id: staff.owner_id, business_id: staff.business_id, staff_id: staff.id, staff_name: staff.display_name, action: 'login_failed',
                summary: attempts >= MAX_FAILED_ATTEMPTS ? `Account locked for ${LOCK_MINUTES} minutes after wrong passwords` : 'Wrong password',
            });
        }
        fail(401, BAD_LOGIN);
    }
    if (!staff.is_active) fail(403, 'This account has been disabled. Please contact the owner.');

    // Same rule as the owner's login: an expired subscription blocks the owner's accounts
    const sub = db.prepare("SELECT id, end_date FROM user_subscriptions WHERE user_id = ? AND status = 'active' ORDER BY start_date DESC LIMIT 1").get(staff.owner_id);
    if (sub && sub.end_date && new Date(sub.end_date) < new Date()) {
        fail(403, 'This subscription has expired. Please contact the owner.');
    }

    const business = staff.business_id ? db.prepare('SELECT * FROM businesses WHERE id = ? AND user_id = ?').get(staff.business_id, staff.owner_id) : null;
    const modules = modulesOf(staff, business);
    if (!modules.business && !modules.farm && !modules.livestock) {
        fail(403, 'This account has no access to anything yet. Please contact the owner.');
    }

    db.prepare('UPDATE staff_accounts SET failed_attempts = 0, locked_until = NULL, last_login_at = CURRENT_TIMESTAMP WHERE id = ?').run(staff.id);
    logStaffActivity(db, { owner_id: staff.owner_id, business_id: staff.business_id, staff_id: staff.id, staff_name: staff.display_name, action: 'login', summary: 'Signed in' });

    res.json({
        message: 'Login successful',
        token: generateStaffToken(staff, business),
        user: {
            id: staff.id, name: staff.display_name, role: 'staff',
            business_id: modules.business ? business.id : null,
            business_name: modules.business ? business.name : null,
            employee_id: staff.employee_id || null,
            modules,
        },
    });
}));

// ============================================
// EMPLOYEE: WHO AM I, WHAT DID I RECORD TODAY
// ============================================

const meRouter = express.Router();

meRouter.get('/me', handle((req, res, db) => {
    if (!req.staff) fail(403, 'This is only for employee accounts');
    const business = req.staff.business_id
        ? db.prepare('SELECT id, name, type, location FROM businesses WHERE id = ?').get(req.staff.business_id)
        : null;
    res.json({
        staff: { id: req.staff.id, name: req.staff.name, employee_id: req.staff.employee_id },
        business,
        modules: req.staff.modules,
        policy: { can_discount: req.staff.can_discount },
    });
}));

// What this employee saved on the farm and livestock screens today (their own entries only)
const ENTRY_QUERIES = {
    farm: [
        { kind: 'farm_input', direction: 'out', sql: `SELECT t.id, t.created_at, t.input_type || COALESCE(' - ' || t.description, '') AS title, fs.name || ' - ' || f.name AS detail, t.total_cost AS amount FROM farm_inputs t JOIN farm_seasons fs ON fs.id = t.season_id JOIN farms f ON f.id = fs.farm_id` },
        { kind: 'farm_labour', direction: 'out', sql: `SELECT t.id, t.created_at, t.worker_name || ' - ' || t.task_type AS title, fs.name || ' - ' || f.name AS detail, t.total_wage AS amount FROM farm_labour t JOIN farm_seasons fs ON fs.id = t.season_id JOIN farms f ON f.id = fs.farm_id` },
        { kind: 'farm_sale', direction: 'in', sql: `SELECT t.id, t.created_at, t.output_type || COALESCE(' - ' || t.description, '') AS title, fs.name || ' - ' || f.name AS detail, t.total_value AS amount FROM farm_outputs t JOIN farm_seasons fs ON fs.id = t.season_id JOIN farms f ON f.id = fs.farm_id` },
    ],
    livestock: [
        { kind: 'milk', direction: null, sql: `SELECT t.id, t.created_at, 'Milk ' || t.total_yield || ' L' AS title, COALESCE(a.name, a.tag_id) AS detail, NULL AS amount FROM milk_production t JOIN animals a ON a.id = t.animal_id` },
        { kind: 'eggs', direction: null, sql: `SELECT t.id, t.created_at, 'Eggs ' || t.eggs_collected AS title, COALESCE(a.name, a.tag_id) AS detail, NULL AS amount FROM egg_production t JOIN animals a ON a.id = t.animal_id` },
        { kind: 'feed', direction: 'out', sql: `SELECT t.id, t.created_at, 'Feed - ' || t.feed_type AS title, COALESCE(a.name, a.tag_id) AS detail, t.total_cost AS amount FROM feed_costs t LEFT JOIN animals a ON a.id = t.animal_id` },
        { kind: 'vet', direction: 'out', sql: `SELECT t.id, t.created_at, 'Vet - ' || COALESCE(t.diagnosis, t.treatment, 'visit') AS title, COALESCE(a.name, a.tag_id) AS detail, t.cost AS amount FROM veterinary_records t JOIN animals a ON a.id = t.animal_id` },
        { kind: 'acaricide', direction: 'out', sql: `SELECT t.id, t.created_at, 'Acaricide - ' || t.product_name AS title, COALESCE(a.name, a.tag_id) AS detail, t.total_cost AS amount FROM acaricide_records t LEFT JOIN animals a ON a.id = t.animal_id` },
        { kind: 'milk_sale', direction: 'in', sql: `SELECT t.id, t.created_at, 'Milk sale ' || t.quantity_liters || ' L' AS title, t.buyer_name AS detail, t.total_revenue AS amount FROM milk_sales t` },
        { kind: 'livestock_sale', direction: 'in', sql: `SELECT t.id, t.created_at, 'Sold ' || t.product_type || ' x ' || t.quantity AS title, t.buyer_name AS detail, t.total_revenue AS amount FROM livestock_sales t` },
    ],
};

meRouter.get('/my-entries', handle((req, res, db) => {
    if (!req.staff) fail(403, 'This is only for employee accounts');
    const today = localToday();
    const wanted = ['farm', 'livestock'].filter((m) => req.staff.modules[m] && (!req.query.module || req.query.module === m));
    const entries = [];
    for (const module of wanted) {
        for (const q of ENTRY_QUERIES[module]) {
            const rows = db.prepare(`${q.sql} WHERE t.recorded_by_staff_id = ? AND date(t.created_at, ${LOCAL}) = ? ORDER BY t.id DESC LIMIT 50`).all(req.staff.id, today);
            for (const r of rows) entries.push({ id: r.id, module, kind: q.kind, direction: q.direction, title: r.title, detail: r.detail || '', amount: r.amount, created_at: r.created_at });
        }
    }
    entries.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)) || b.id - a.id);
    res.json({ entries: entries.slice(0, 60) });
}));

// ============================================
// OWNER: TEAM (all sections)
// ============================================

// Employee tokens are already refused by the allowlist; this is a second lock on the same door
const ownerHandle = (fn) => handle((req, res, db) => {
    if (req.user.role === 'staff') fail(403, 'Only the owner can manage employee accounts.');
    return fn(req, res, db);
});

const teamRouter = express.Router();

teamRouter.get('/', ownerHandle((req, res, db) => {
    const ownerId = req.user.id;
    const businesses = db.prepare('SELECT id, name, staff_can_discount FROM businesses WHERE user_id = ? ORDER BY name').all(ownerId).map((b) => ({
        id: b.id, name: b.name, staff_can_discount: !!b.staff_can_discount,
        branches: db.prepare('SELECT id, name, is_active FROM branches WHERE business_id = ? ORDER BY is_main DESC, name').all(b.id),
    }));
    res.json({ staff_code: ensureOwnerCode(db, ownerId), businesses, accounts: accountRows(db, ownerId) });
}));

teamRouter.post('/accounts', ownerHandle((req, res, db) => {
    const id = createAccount(db, req.user.id, req.body || {});
    res.status(201).json({ success: true, staff_code: ensureOwnerCode(db, req.user.id), account: accountRows(db, req.user.id).find((a) => a.id === id) });
}));

teamRouter.put('/accounts/:id', ownerHandle((req, res, db) => {
    const id = updateAccount(db, req.user.id, req.params.id, req.body || {});
    res.json({ success: true, account: accountRows(db, req.user.id).find((a) => a.id === id) });
}));

teamRouter.post('/accounts/:id/password', ownerHandle(async (req, res, db) => {
    await setPassword(db, req.user.id, req.params.id, (req.body || {}).password);
    res.json({ success: true });
}));

teamRouter.delete('/accounts/:id', ownerHandle((req, res, db) => {
    res.json(removeAccount(db, req.user.id, req.params.id));
}));

teamRouter.post('/code/regenerate', ownerHandle((req, res, db) => {
    res.json({ success: true, staff_code: rotateOwnerCode(db, req.user.id) });
}));

teamRouter.get('/activity', ownerHandle((req, res, db) => {
    res.json(activityFeed(db, req.user.id, req.query));
}));

// ============================================
// OWNER: THE ORIGINAL BUSINESS-SCOPED URLS (still served; they now work on the same team)
// ============================================

const router = express.Router();

router.param('businessId', (req, res, next, id) => {
    try {
        if (req.user.role === 'staff') return res.status(403).json({ error: 'Only the business owner can manage employee accounts.' });
        const business = getDb().prepare('SELECT * FROM businesses WHERE id = ?').get(id);
        if (!business) return res.status(404).json({ error: 'Business not found' });
        if (business.user_id !== req.user.id) return res.status(403).json({ error: 'Access denied' });
        req.business = business;
        next();
    } catch (err) {
        console.error('Staff param error:', err);
        res.status(500).json({ error: 'Failed to load business' });
    }
});

router.get('/:businessId/staff', handle((req, res, db) => {
    res.json({
        staff_code: ensureOwnerCode(db, req.user.id),
        staff_can_discount: !!req.business.staff_can_discount,
        accounts: accountRows(db, req.user.id, { businessId: req.business.id }),
    });
}));

router.post('/:businessId/staff', handle((req, res, db) => {
    const id = createAccount(db, req.user.id, { ...(req.body || {}), business_id: req.business.id }, { can_business: 1 });
    res.status(201).json({ success: true, staff_code: ensureOwnerCode(db, req.user.id), account: accountRows(db, req.user.id).find((a) => a.id === id) });
}));

router.put('/:businessId/staff/:id', handle((req, res, db) => {
    const acc = ownedAccount(db, req.params.id, req.user.id);
    if (acc.business_id !== req.business.id) fail(404, 'Employee account not found');
    const id = updateAccount(db, req.user.id, acc.id, req.body || {});
    res.json({ success: true, account: accountRows(db, req.user.id).find((a) => a.id === id) });
}));

router.post('/:businessId/staff/:id/password', handle(async (req, res, db) => {
    const acc = ownedAccount(db, req.params.id, req.user.id);
    if (acc.business_id !== req.business.id) fail(404, 'Employee account not found');
    await setPassword(db, req.user.id, acc.id, (req.body || {}).password);
    res.json({ success: true });
}));

router.delete('/:businessId/staff/:id', handle((req, res, db) => {
    const acc = ownedAccount(db, req.params.id, req.user.id);
    if (acc.business_id !== req.business.id) fail(404, 'Employee account not found');
    res.json(removeAccount(db, req.user.id, acc.id));
}));

router.put('/:businessId/staff-settings', handle((req, res, db) => {
    const canDiscount = req.body.staff_can_discount ? 1 : 0;
    db.prepare('UPDATE businesses SET staff_can_discount = ? WHERE id = ?').run(canDiscount, req.business.id);
    res.json({ success: true, staff_can_discount: !!canDiscount });
}));

router.post('/:businessId/staff-code/regenerate', handle((req, res, db) => {
    res.json({ success: true, staff_code: rotateOwnerCode(db, req.user.id) });
}));

// Live activity feed. Poll with ?since_id=<latest_id> to fetch only what is new.
router.get('/:businessId/staff-activity', handle((req, res, db) => {
    res.json(activityFeed(db, req.user.id, req.query, req.business.id));
}));

module.exports = { router, publicRouter, meRouter, teamRouter };
