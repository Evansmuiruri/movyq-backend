const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

let dbInstance = null;

function initializeDatabase() {
    if (dbInstance) return dbInstance;

    const dbPath = process.env.DB_PATH || './data/pesamind.db';
    
    // Ensure directory exists
    const dir = path.dirname(dbPath);
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
    
    const db = new Database(dbPath);
    db.pragma('foreign_keys = ON');
    
    // Read and execute schema
    const schemaPath = path.join(__dirname, 'schema.sql');
    const schema = fs.readFileSync(schemaPath, 'utf8');
    db.exec(schema);

    // Lightweight migrations for columns added after initial release
    // (CREATE TABLE IF NOT EXISTS above won't add columns to tables that
    // already exist on a user's device, so patch them in here).
    try {
        const labourColumns = db.prepare("PRAGMA table_info(farm_labour)").all();
        const hasWageType = labourColumns.some((col) => col.name === 'wage_type');
        if (!hasWageType) {
            db.exec("ALTER TABLE farm_labour ADD COLUMN wage_type TEXT NOT NULL DEFAULT 'daily'");
            console.log('✅ Migrated farm_labour: added wage_type column');
        }
    } catch (migrationError) {
        console.error('Migration warning (farm_labour.wage_type):', migrationError.message);
    }

    // Livestock: widen the dairy `animals` table to cover cattle, goats and poultry flocks.
    try {
        const animalCols = db.prepare("PRAGMA table_info(animals)").all().map((c) => c.name);
        const addCol = (name, ddl) => {
            if (!animalCols.includes(name)) {
                db.exec(`ALTER TABLE animals ADD COLUMN ${ddl}`);
                console.log(`Migrated animals: added ${name} column`);
            }
        };
        addCol('species', "species TEXT NOT NULL DEFAULT 'cattle'");
        addCol('purpose', "purpose TEXT NOT NULL DEFAULT 'dairy'");
        addCol('quantity', 'quantity INTEGER NOT NULL DEFAULT 1');
        addCol('is_flock', 'is_flock INTEGER NOT NULL DEFAULT 0');
        db.exec('CREATE INDEX IF NOT EXISTS idx_animals_user_species ON animals(user_id, species)');
        db.exec('CREATE INDEX IF NOT EXISTS idx_livestock_sales_user ON livestock_sales(user_id, sale_date)');
        db.exec('CREATE INDEX IF NOT EXISTS idx_egg_production_animal ON egg_production(animal_id, date)');
    } catch (migrationError) {
        console.error('Migration warning (animals livestock columns):', migrationError.message);
    }

    // Business POS: make sure every existing business has a main branch.
    try {
        db.exec(`
            INSERT INTO branches (business_id, name, location, is_main)
            SELECT b.id, 'Main Branch', b.location, 1 FROM businesses b
            WHERE NOT EXISTS (SELECT 1 FROM branches br WHERE br.business_id = b.id)
        `);
    } catch (migrationError) {
        console.error('Migration warning (main branches):', migrationError.message);
    }

    // Business staff accounts: owner/employee roles, attribution columns and the staff login code.
    try {
        const addColumn = (table, name, ddl) => {
            const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
            if (!cols.includes(name)) {
                db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
                console.log(`Migrated ${table}: added ${name} column`);
            }
        };
        addColumn('businesses', 'staff_code', 'staff_code TEXT');
        addColumn('businesses', 'staff_can_discount', 'staff_can_discount INTEGER NOT NULL DEFAULT 0');
        addColumn('sales', 'recorded_by_staff_id', 'recorded_by_staff_id INTEGER');
        addColumn('business_transactions', 'recorded_by_staff_id', 'recorded_by_staff_id INTEGER');
        db.exec('CREATE INDEX IF NOT EXISTS idx_sales_staff ON sales(recorded_by_staff_id, created_at)');
        db.exec('CREATE INDEX IF NOT EXISTS idx_bt_staff ON business_transactions(recorded_by_staff_id, transaction_date)');

        // Give every business a short, unique code that employees type at login
        const { generateStaffCode } = require('../utils/staffCode');
        const missing = db.prepare('SELECT id FROM businesses WHERE staff_code IS NULL').all();
        const setCode = db.prepare('UPDATE businesses SET staff_code = ? WHERE id = ?');
        const taken = db.prepare('SELECT 1 FROM businesses WHERE staff_code = ?');
        for (const b of missing) {
            let code;
            do { code = generateStaffCode(); } while (taken.get(code));
            setCode.run(code, b.id);
        }
        db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_businesses_staff_code ON businesses(staff_code)');
    } catch (migrationError) {
        console.error('Migration warning (staff accounts):', migrationError.message);
    }

    // Employee accounts for the whole account (business, farm and livestock), not one business only.
    try {
        require('./teamSchema').migrateTeam(db);
    } catch (migrationError) {
        console.error('Migration warning (team accounts):', migrationError.message);
    }

    // Admin dashboard tables (installs, daily activity, remote app settings). Additive only.
    try {
        require('./securitySchema').migrateSecurity(db);
    } catch (migrationError) {
        console.error('Migration warning (session revocation):', migrationError.message);
    }
    try {
        require('./emailVerificationSchema').migrateEmailVerification(db);
    } catch (migrationError) {
        console.error('Migration warning (email verification):', migrationError.message);
    }
    try {
        require('./adminSchema').migrateAdminTables(db);
    } catch (migrationError) {
        console.error('Migration warning (admin tables):', migrationError.message);
    }

    console.log('✅ Database initialized with complete schema (all 4 modules)');
    
    dbInstance = db;
    return db;
}

function getDb() {
    if (!dbInstance) {
        throw new Error('Database not initialized. Call initializeDatabase() first.');
    }
    return dbInstance;
}

module.exports = {
    initializeDatabase,
    getDb
};