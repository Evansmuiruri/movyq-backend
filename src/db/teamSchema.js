/**
 * Migration: employee accounts move from "one business" to "the owner's whole account".
 *
 *  - staff_accounts gets owner_id plus can_business / can_farm / can_livestock; business_id becomes optional
 *  - staff_activity gets owner_id; business_id becomes optional
 *  - users get their own team code (copied from their first business code so nobody has to relearn it)
 *  - farm and livestock tables get recorded_by_staff_id so every employee entry is attributed
 *
 * SQLite cannot drop NOT NULL, so the two staff tables are rebuilt (the documented 12-step method,
 * with foreign keys off while it runs). Existing accounts keep working: they become business-only
 * accounts, exactly as before.
 */
const { generateStaffCode } = require('../utils/staffCode');

const STAFF_ENTRY_TABLES = [
    'farm_inputs', 'farm_outputs', 'farm_labour',
    'milk_production', 'egg_production', 'feed_costs', 'veterinary_records', 'acaricide_records',
    'milk_sales', 'livestock_sales',
];

const hasColumn = (db, table, name) => db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === name);

function rebuildStaffTables(db) {
    // Free up usernames that would collide once they are unique per owner instead of per business
    const old = db.prepare(`
        SELECT sa.*, b.user_id AS owner_id FROM staff_accounts sa JOIN businesses b ON b.id = sa.business_id ORDER BY sa.id
    `).all();
    const seen = new Set();
    const usernames = new Map();
    for (const row of old) {
        let name = row.username;
        const key = (o, n) => `${o}:${String(n).toLowerCase()}`;
        if (seen.has(key(row.owner_id, name))) name = `${row.username}.${row.id}`;
        seen.add(key(row.owner_id, name));
        usernames.set(row.id, name);
    }

    db.pragma('foreign_keys = OFF');
    try {
        db.transaction(() => {
            db.exec(`
                CREATE TABLE staff_accounts_v2 (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    owner_id INTEGER NOT NULL,
                    business_id INTEGER,
                    employee_id INTEGER,
                    display_name TEXT NOT NULL,
                    username TEXT NOT NULL COLLATE NOCASE,
                    password_hash TEXT NOT NULL,
                    can_business INTEGER NOT NULL DEFAULT 1,
                    can_farm INTEGER NOT NULL DEFAULT 0,
                    can_livestock INTEGER NOT NULL DEFAULT 0,
                    is_active INTEGER NOT NULL DEFAULT 1,
                    session_version INTEGER NOT NULL DEFAULT 1,
                    failed_attempts INTEGER NOT NULL DEFAULT 0,
                    locked_until TEXT,
                    last_login_at TEXT,
                    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
                    UNIQUE (owner_id, username),
                    FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE,
                    FOREIGN KEY (business_id) REFERENCES businesses(id) ON DELETE SET NULL,
                    FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE SET NULL
                );
            `);
            const insert = db.prepare(`
                INSERT INTO staff_accounts_v2 (id, owner_id, business_id, employee_id, display_name, username, password_hash,
                    can_business, can_farm, can_livestock, is_active, session_version, failed_attempts, locked_until, last_login_at, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, 0, ?, ?, ?, ?, ?, ?)
            `);
            for (const r of old) {
                insert.run(r.id, r.owner_id, r.business_id, r.employee_id, r.display_name, usernames.get(r.id), r.password_hash,
                    r.is_active, r.session_version, r.failed_attempts, r.locked_until, r.last_login_at, r.created_at);
            }

            db.exec(`
                CREATE TABLE staff_activity_v2 (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    owner_id INTEGER NOT NULL,
                    business_id INTEGER,
                    staff_id INTEGER,
                    staff_name TEXT,
                    action TEXT NOT NULL,
                    ref_type TEXT,
                    ref_id INTEGER,
                    summary TEXT,
                    amount REAL,
                    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE,
                    FOREIGN KEY (business_id) REFERENCES businesses(id) ON DELETE CASCADE,
                    FOREIGN KEY (staff_id) REFERENCES staff_accounts(id) ON DELETE SET NULL
                );
                INSERT INTO staff_activity_v2 (id, owner_id, business_id, staff_id, staff_name, action, ref_type, ref_id, summary, amount, created_at)
                    SELECT a.id, b.user_id, a.business_id, a.staff_id, a.staff_name, a.action, a.ref_type, a.ref_id, a.summary, a.amount, a.created_at
                    FROM staff_activity a JOIN businesses b ON b.id = a.business_id;
                DROP TABLE staff_activity;
                DROP TABLE staff_accounts;
                ALTER TABLE staff_accounts_v2 RENAME TO staff_accounts;
                ALTER TABLE staff_activity_v2 RENAME TO staff_activity;
                CREATE INDEX IF NOT EXISTS idx_staff_activity_business ON staff_activity(business_id, id DESC);
                CREATE INDEX IF NOT EXISTS idx_staff_accounts_business ON staff_accounts(business_id);
            `);
            const bad = db.prepare('PRAGMA foreign_key_check').all();
            if (bad.length) throw new Error(`foreign key check failed after rebuilding staff tables (${bad.length} rows)`);
        })();
    } finally {
        db.pragma('foreign_keys = ON');
    }
    console.log(`Migrated staff accounts to owner level (${old.length} account${old.length === 1 ? '' : 's'} kept)`);
}

function migrateTeam(db) {
    if (!hasColumn(db, 'staff_accounts', 'owner_id')) rebuildStaffTables(db);

    db.exec('CREATE INDEX IF NOT EXISTS idx_staff_activity_owner ON staff_activity(owner_id, id DESC)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_staff_accounts_owner ON staff_accounts(owner_id)');

    // Each entry table records who (which employee) saved the row
    for (const table of STAFF_ENTRY_TABLES) {
        if (!hasColumn(db, table, 'recorded_by_staff_id')) {
            db.exec(`ALTER TABLE ${table} ADD COLUMN recorded_by_staff_id INTEGER`);
            console.log(`Migrated ${table}: added recorded_by_staff_id column`);
        }
        db.exec(`CREATE INDEX IF NOT EXISTS idx_${table}_staff ON ${table}(recorded_by_staff_id)`);
    }

    // One team code per owner. Owners who already had a business code keep that same code.
    if (!hasColumn(db, 'users', 'staff_code')) db.exec('ALTER TABLE users ADD COLUMN staff_code TEXT');
    const owners = db.prepare(`
        SELECT b.user_id AS id, MIN(b.id) AS first_business FROM businesses b
        JOIN users u ON u.id = b.user_id WHERE u.staff_code IS NULL AND b.staff_code IS NOT NULL GROUP BY b.user_id
    `).all();
    const copyCode = db.prepare('UPDATE users SET staff_code = (SELECT staff_code FROM businesses WHERE id = ?) WHERE id = ?');
    for (const o of owners) copyCode.run(o.first_business, o.id);
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_staff_code ON users(staff_code)');
}

/** A code no user and no business is using yet (login accepts either kind, so they must never overlap). */
function newUniqueCode(db) {
    let code;
    do {
        code = generateStaffCode();
    } while (db.prepare('SELECT 1 FROM users WHERE staff_code = ? UNION SELECT 1 FROM businesses WHERE staff_code = ?').get(code, code));
    return code;
}

module.exports = { migrateTeam, newUniqueCode, STAFF_ENTRY_TABLES };
