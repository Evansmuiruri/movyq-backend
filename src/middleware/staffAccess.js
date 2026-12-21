/**
 * Access control for employee (staff) tokens.
 *
 * A staff token is signed for the OWNER's user id so everything an employee records lands in the
 * owner's account automatically. That makes the rules below security-critical: without them an
 * employee token would act as the owner everywhere. So this is DENY BY DEFAULT: a staff token may
 * only reach the endpoints in RULES, only for the sections the owner switched on for that person
 * (business, farm, livestock), and responses are scrubbed of cost prices and totals. Hiding screens
 * in the app is cosmetic; this is the real enforcement.
 *
 * Employees may:
 *   business   look up products/branches/customers (no cost prices or balances), add a customer, record sales,
 *              view their own sales for today, record expenses, view their own expenses for today
 *   farm       see the farms and seasons they can record into, and record farm expenses (inputs), labour
 *              and produce sales
 *   livestock  see the active animals and flocks, and record milk, eggs, feed, vet and acaricide costs,
 *              milk sales and other livestock sales
 *   anyone     use the capture (camera/voice) helper and read back what they recorded today
 *
 * They can never edit or delete anything, change stock (animals, products, flock numbers), or see income
 * totals, profit, reports, other employees or settings. Every row they save is stamped with their id and
 * written to the owner's live activity feed.
 */
const { getDb } = require('../db');
const { logStaffActivity } = require('../utils/staffActivity');

const TZ = parseInt(process.env.BUSINESS_TZ_OFFSET || '3', 10);
const localToday = () => new Date(Date.now() + TZ * 3600 * 1000).toISOString().slice(0, 10);

// Keys that must never reach an employee, wherever they appear in a response
const HIDDEN_KEYS = new Set(['cost_price', 'unit_cost', 'credit_limit', 'password_hash', 'purchase_price']);

function redact(value) {
    if (Array.isArray(value)) return value.map(redact);
    if (value && typeof value === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(value)) {
            if (!HIDDEN_KEYS.has(k)) out[k] = redact(v);
        }
        return out;
    }
    return value;
}

const pick = (obj, keys) => Object.fromEntries(keys.filter((k) => k in obj).map((k) => [k, obj[k]]));

// ---------------------------------------------------------------- request shapers (return a string to refuse)
const shapeCustomer = (req) => {
    const b = req.body || {};
    req.body = { name: b.name, phone: b.phone };
};

const shapeSalesList = (req) => {
    const today = localToday();
    const limit = Math.min(parseInt(req.query.limit || '30', 10) || 30, 30);
    req.query = { branch_id: req.query.branch_id, limit: String(limit), startDate: today, endDate: today };
};

// Selling something does not change the owner's stock list; only the owner does that
const shapeLivestockSale = (req) => {
    if (req.body && typeof req.body === 'object') delete req.body.remove_from_stock;
};

// ---------------------------------------------------------------- response scrubbers (employees never see totals)
const scrubFarms = (body) => (body && Array.isArray(body.farms)
    ? { farms: body.farms.map((f) => pick(f, ['id', 'name', 'location', 'crop_type', 'size', 'size_unit'])) }
    : body);

const scrubSeasons = (body) => (body && Array.isArray(body.seasons)
    ? { seasons: body.seasons.map((s) => pick(s, ['id', 'farm_id', 'name', 'season_type', 'crop_type', 'start_date', 'end_date'])) }
    : body);

const scrubAnimals = (body) => (body && Array.isArray(body.animals)
    ? {
        animals: body.animals
            .filter((a) => a.status === 'active')
            .map((a) => pick(a, ['id', 'tag_id', 'name', 'species', 'breed', 'purpose', 'is_flock', 'quantity', 'status'])),
    }
    : body);

// ---------------------------------------------------------------- what a saved row looks like in the owner's feed
const money = (n) => `KSh ${Number(n || 0).toLocaleString('en-KE', { maximumFractionDigits: 2 })}`;
const label = (...parts) => parts.filter((p) => p !== null && p !== undefined && p !== '').join(', ');

const RECORD = {
    farm_input: { table: 'farm_inputs', key: 'input', action: 'farm_input', summary: (r) => `Farm expense: ${label(r.input_type, r.description)}`, amount: (r) => r.total_cost },
    farm_labour: { table: 'farm_labour', key: 'labour', action: 'farm_labour', summary: (r) => `Farm labour: ${label(r.worker_name, r.task_type)}`, amount: (r) => r.total_wage },
    farm_sale: { table: 'farm_outputs', key: 'output', action: 'farm_sale', summary: (r) => `Farm produce: ${label(r.output_type, r.description, r.quantity && `${r.quantity} ${r.unit || ''}`.trim())}`, amount: (r) => r.total_value },
    milk: { table: 'milk_production', key: 'record', action: 'milk', summary: (r) => `Milk yield ${r.total_yield} L`, amount: () => null },
    eggs: { table: 'egg_production', key: 'record', action: 'eggs', summary: (r) => `Eggs collected ${r.eggs_collected}${r.broken ? ` (${r.broken} broken)` : ''}`, amount: () => null },
    feed: { table: 'feed_costs', key: 'feed_cost', action: 'feed', summary: (r) => `Feed: ${label(r.feed_type, r.description)}`, amount: (r) => r.total_cost },
    vet: { table: 'veterinary_records', key: 'vet_record', action: 'vet', summary: (r) => `Vet: ${label(r.diagnosis, r.treatment)}`, amount: (r) => r.cost },
    acaricide: { table: 'acaricide_records', key: 'acaricide_record', action: 'acaricide', summary: (r) => `Acaricide: ${r.product_name}`, amount: (r) => r.total_cost },
    milk_sale: { table: 'milk_sales', key: 'sale', action: 'milk_sale', summary: (r) => `Milk sale ${r.quantity_liters} L at ${money(r.price_per_liter)}`, amount: (r) => r.total_revenue },
    livestock_sale: { table: 'livestock_sales', key: 'sale', action: 'livestock_sale', summary: (r) => `Livestock sale: ${r.product_type} x ${r.quantity}`, amount: (r) => r.total_revenue },
};

/*
 * [method, path pattern, options]
 *   module  business | farm | livestock | omitted (any employee)
 *   shape   (req) => optional error string; may rewrite req.body / req.query
 *   scrub   (body, req) => body
 *   record  key of RECORD: stamp the saved row with the employee's id and log it to the owner's feed
 * For business rules the first capture group is the business id.
 */
const RULES = [
    ['GET', /^\/staff\/me$/, {}],
    ['GET', /^\/staff\/my-entries$/, {}],
    ['POST', /^\/capture\/extract$/, {}],
    ['GET', /^\/capture\/status$/, {}],

    // ---- business
    ['GET', /^\/business\/(\d+)\/branches$/, { module: 'business' }],
    ['GET', /^\/business\/(\d+)\/products$/, { module: 'business' }],
    ['GET', /^\/business\/(\d+)\/customers$/, { module: 'business' }],
    ['POST', /^\/business\/(\d+)\/customers$/, { module: 'business', shape: shapeCustomer }],
    ['POST', /^\/business\/(\d+)\/sales$/, { module: 'business' }],
    ['GET', /^\/business\/(\d+)\/sales$/, { module: 'business', shape: shapeSalesList }],
    ['GET', /^\/business\/(\d+)\/sales\/(\d+)$/, { module: 'business' }],
    ['GET', /^\/business\/(\d+)\/transactions$/, { module: 'business' }],
    ['POST', /^\/business\/(\d+)\/transactions$/, { module: 'business' }],

    // ---- farm
    ['GET', /^\/agriculture\/farms$/, { module: 'farm', scrub: scrubFarms }],
    ['GET', /^\/agriculture\/farms\/\d+\/seasons$/, { module: 'farm', scrub: scrubSeasons }],
    ['POST', /^\/agriculture\/seasons\/\d+\/inputs$/, { module: 'farm', record: 'farm_input' }],
    ['POST', /^\/agriculture\/seasons\/\d+\/labour$/, { module: 'farm', record: 'farm_labour' }],
    ['POST', /^\/agriculture\/seasons\/\d+\/outputs$/, { module: 'farm', record: 'farm_sale' }],

    // ---- livestock (the same router answers under /dairy and /livestock)
    ['GET', /^\/(?:dairy|livestock)\/animals$/, { module: 'livestock', scrub: scrubAnimals }],
    ['POST', /^\/(?:dairy|livestock)\/animals\/\d+\/milk$/, { module: 'livestock', record: 'milk' }],
    ['POST', /^\/(?:dairy|livestock)\/animals\/\d+\/eggs$/, { module: 'livestock', record: 'eggs' }],
    ['POST', /^\/(?:dairy|livestock)\/animals\/\d+\/feed$/, { module: 'livestock', record: 'feed' }],
    ['POST', /^\/(?:dairy|livestock)\/animals\/\d+\/vet$/, { module: 'livestock', record: 'vet' }],
    ['POST', /^\/(?:dairy|livestock)\/animals\/\d+\/acaricides$/, { module: 'livestock', record: 'acaricide' }],
    ['POST', /^\/(?:dairy|livestock)\/milk-sales$/, { module: 'livestock', record: 'milk_sale' }],
    ['POST', /^\/(?:dairy|livestock)\/livestock-sales$/, { module: 'livestock', shape: shapeLivestockSale, record: 'livestock_sale' }],
];

const deny = (status, error, code) => ({ ok: false, status, body: { error, code } });

function normalisePath(req) {
    let p = String(req.originalUrl || req.url || '').split('?')[0];
    p = p.replace(/^\/api(?=\/)/, '');
    if (p.length > 1) p = p.replace(/\/+$/, '');
    return p;
}

const MODULE_NAME = { business: 'Business', farm: 'Farm', livestock: 'Livestock' };

/** Which sections of the owner's account this employee has been given. */
function modulesOf(staff, business) {
    return {
        business: !!(staff.can_business && staff.business_id && business),
        farm: !!staff.can_farm,
        livestock: !!staff.can_livestock,
    };
}

/** Stamp a saved row with the employee who recorded it and add it to the owner's activity feed. */
function attribute(db, staff, spec, row) {
    db.prepare(`UPDATE ${spec.table} SET recorded_by_staff_id = ? WHERE id = ?`).run(staff.id, row.id);
    logStaffActivity(db, {
        owner_id: staff.owner_id, business_id: null, staff_id: staff.id, staff_name: staff.name,
        action: spec.action, ref_type: spec.table, ref_id: row.id, summary: spec.summary(row), amount: spec.amount(row),
    });
}

/**
 * Validates a decoded staff token for this request. Returns { ok: true } and sets req.staff,
 * or { ok: false, status, body }.
 */
function checkStaffAccess(req, res, decoded) {
    const db = getDb();
    const staff = db.prepare('SELECT * FROM staff_accounts WHERE id = ?').get(decoded.staff_id);
    if (!staff || !staff.is_active || staff.session_version !== decoded.sv || staff.owner_id !== decoded.id) {
        return deny(401, 'Your account was disabled or its password changed. Please sign in again.', 'staff_revoked');
    }
    const business = staff.business_id
        ? db.prepare('SELECT id, user_id, staff_can_discount FROM businesses WHERE id = ? AND user_id = ?').get(staff.business_id, staff.owner_id)
        : null;
    const modules = modulesOf(staff, business);
    if (!modules.business && !modules.farm && !modules.livestock) {
        return deny(401, 'This account no longer has access to anything. Please contact the owner.', 'staff_revoked');
    }

    const method = req.method.toUpperCase();
    const path = normalisePath(req);
    const rule = RULES.find(([m, re]) => m === method && re.test(path));
    if (!rule) {
        return deny(403, 'Your employee account is not allowed to do that.', 'staff_forbidden');
    }
    const [, re, opts] = rule;
    if (opts.module && !modules[opts.module]) {
        return deny(403, `Your account does not have ${MODULE_NAME[opts.module]} access. Ask the owner to switch it on.`, 'staff_forbidden');
    }
    const match = path.match(re);
    if (opts.module === 'business' && Number(match[1]) !== business.id) {
        return deny(403, 'You can only work in your own business.', 'staff_forbidden');
    }

    req.staff = {
        id: staff.id,
        owner_id: staff.owner_id,
        name: staff.display_name,
        employee_id: staff.employee_id || null,
        business_id: modules.business ? business.id : null,
        modules,
        can_discount: !!(business && business.staff_can_discount),
    };
    if (opts.shape) {
        const refusal = opts.shape(req);
        if (typeof refusal === 'string') return deny(403, refusal, 'staff_forbidden');
    }

    const spec = opts.record ? RECORD[opts.record] : null;
    const original = res.json.bind(res);
    res.json = (body) => {
        try {
            if (spec && res.statusCode === 201 && body && body.success && body[spec.key] && body[spec.key].id) {
                attribute(db, req.staff, spec, body[spec.key]);
            }
        } catch (err) {
            console.error('Could not attribute staff entry:', err.message);
        }
        const shaped = opts.scrub ? opts.scrub(body, req) : body;
        return original(redact(shaped));
    };
    return { ok: true };
}

module.exports = { checkStaffAccess, redact, localToday, modulesOf, RECORD };
