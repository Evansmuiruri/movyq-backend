const express = require('express');
const { getDb } = require('../db');

const router = express.Router();

// ============================================
// ANIMALS CRUD
// ============================================

const SPECIES = ['cattle', 'goat', 'poultry'];
const PURPOSES = ['dairy', 'meat', 'eggs', 'breeding', 'mixed'];
const EVENT_TYPES = ['mortality', 'birth', 'weight', 'breeding', 'vaccination', 'other'];
const SALE_TYPES = ['eggs', 'live_animal', 'birds', 'meat', 'manure', 'other'];

router.get('/animals', (req, res) => {
    try {
        const db = getDb();
        const userId = req.user.id;
        const { species } = req.query;
        let sql = `
            SELECT a.*,
                   (SELECT COUNT(*) FROM milk_production WHERE animal_id = a.id) as milk_record_count,
                   (SELECT MAX(date) FROM milk_production WHERE animal_id = a.id) as last_milk_date,
                   (SELECT COALESCE(SUM(total_yield), 0) FROM milk_production WHERE animal_id = a.id AND date >= date('now', '-30 days')) as milk_30d,
                   (SELECT COUNT(DISTINCT date) FROM milk_production WHERE animal_id = a.id AND date >= date('now', '-30 days')) as milk_days_30d,
                   (SELECT COALESCE(SUM(eggs_collected), 0) FROM egg_production WHERE animal_id = a.id AND date >= date('now', '-30 days')) as eggs_30d,
                   (SELECT COUNT(DISTINCT date) FROM egg_production WHERE animal_id = a.id AND date >= date('now', '-30 days')) as egg_days_30d
            FROM animals a
            WHERE a.user_id = ?`;
        const params = [userId];
        if (species && SPECIES.includes(species)) { sql += ' AND a.species = ?'; params.push(species); }
        sql += ' ORDER BY a.species ASC, a.name ASC';
        const animals = db.prepare(sql).all(...params).map((a) => ({
            ...a,
            stats: {
                total_milk_30d: a.milk_30d,
                avg_daily_yield: a.milk_days_30d ? a.milk_30d / a.milk_days_30d : 0,
                eggs_30d: a.eggs_30d,
                avg_daily_eggs: a.egg_days_30d ? a.eggs_30d / a.egg_days_30d : 0
            }
        }));
        res.json({ animals });
    } catch (error) {
        res.status(500).json({ error: 'Failed to fetch animals' });
    }
});

// Whole-farm snapshot across cattle, goats and poultry
router.get('/overview', (req, res) => {
    try {
        const db = getDb();
        const userId = req.user.id;
        const bySpecies = db.prepare(`
            SELECT species, COUNT(*) AS records, COALESCE(SUM(quantity), 0) AS head
            FROM animals WHERE user_id = ? AND status = 'active' GROUP BY species
        `).all(userId);
        const milk30 = db.prepare(`
            SELECT COALESCE(SUM(mp.total_yield), 0) AS t FROM milk_production mp JOIN animals a ON a.id = mp.animal_id
            WHERE a.user_id = ? AND mp.date >= date('now', '-30 days')`).get(userId).t;
        const eggs30 = db.prepare(`
            SELECT COALESCE(SUM(ep.eggs_collected), 0) AS t FROM egg_production ep JOIN animals a ON a.id = ep.animal_id
            WHERE a.user_id = ? AND ep.date >= date('now', '-30 days')`).get(userId).t;
        const mortality30 = db.prepare(`
            SELECT COALESCE(SUM(COALESCE(le.quantity, 1)), 0) AS t FROM livestock_events le JOIN animals a ON a.id = le.animal_id
            WHERE a.user_id = ? AND le.event_type = 'mortality' AND le.event_date >= date('now', '-30 days')`).get(userId).t;
        res.json({ by_species: bySpecies, milk_30d: milk30, eggs_30d: eggs30, mortality_30d: mortality30 });
    } catch (error) {
        res.status(500).json({ error: 'Failed to load livestock overview' });
    }
});

router.get('/animals/:id', (req, res) => {
    try {
        const db = getDb();
        const userId = req.user.id;
        const { id } = req.params;
        const animal = db.prepare('SELECT * FROM animals WHERE id = ?').get(id);
        if (!animal) return res.status(404).json({ error: 'Animal not found' });
        if (animal.user_id !== userId) return res.status(403).json({ error: 'Access denied' });
        res.json({ animal });
    } catch (error) {
        res.status(500).json({ error: 'Failed to fetch animal' });
    }
});

router.post('/animals', (req, res) => {
    try {
        const db = getDb();
        const userId = req.user.id;
        const { tag_id, name, breed, gender, birth_date, status, purchase_date, purchase_price, notes } = req.body;
        const species = req.body.species || 'cattle';
        if (!tag_id) return res.status(400).json({ error: 'Tag or batch ID is required' });
        if (!SPECIES.includes(species)) return res.status(400).json({ error: 'Species must be cattle, goat or poultry' });

        const isFlock = species === 'poultry' ? 1 : 0;
        const purpose = PURPOSES.includes(req.body.purpose) ? req.body.purpose : (isFlock ? 'eggs' : 'dairy');
        const quantity = isFlock ? Math.floor(Number(req.body.quantity)) : 1;
        if (isFlock && !(quantity >= 1)) return res.status(400).json({ error: 'Enter how many birds are in this flock' });

        const existing = db.prepare('SELECT id FROM animals WHERE tag_id = ?').get(tag_id);
        if (existing) return res.status(409).json({ error: 'An animal or flock with this ID already exists' });

        const stmt = db.prepare(`
            INSERT INTO animals (user_id, tag_id, name, breed, gender, birth_date, status, purchase_date, purchase_price, notes, species, purpose, quantity, is_flock)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        const result = stmt.run(userId, tag_id, name, breed, gender, birth_date, status || 'active', purchase_date, purchase_price, notes, species, purpose, quantity, isFlock);
        const animal = db.prepare('SELECT * FROM animals WHERE id = ?').get(result.lastInsertRowid);
        res.status(201).json({ success: true, animal });
    } catch (error) {
        res.status(500).json({ error: 'Failed to create animal' });
    }
});

router.put('/animals/:id', (req, res) => {
    try {
        const db = getDb();
        const userId = req.user.id;
        const { id } = req.params;
        const { tag_id, name, breed, gender, birth_date, status, purchase_date, purchase_price, notes } = req.body;

        const animal = db.prepare('SELECT user_id, species FROM animals WHERE id = ?').get(id);
        if (!animal) return res.status(404).json({ error: 'Animal not found' });
        if (animal.user_id !== userId) return res.status(403).json({ error: 'Access denied' });

        let species = null;
        if (req.body.species !== undefined && req.body.species !== animal.species) {
            if (!SPECIES.includes(req.body.species)) return res.status(400).json({ error: 'Species must be cattle, goat or poultry' });
            species = req.body.species;
        }
        const effectiveSpecies = species || animal.species;
        const purpose = PURPOSES.includes(req.body.purpose) ? req.body.purpose : null;
        let quantity = null;
        if (effectiveSpecies === 'poultry' && req.body.quantity !== undefined && req.body.quantity !== '') {
            quantity = Math.floor(Number(req.body.quantity));
            if (!(quantity >= 0)) return res.status(400).json({ error: 'Bird count must be zero or more' });
        } else if (species && species !== 'poultry') {
            quantity = 1;
        }

        const stmt = db.prepare(`
            UPDATE animals SET
                tag_id = COALESCE(?, tag_id),
                name = COALESCE(?, name),
                breed = COALESCE(?, breed),
                gender = COALESCE(?, gender),
                birth_date = COALESCE(?, birth_date),
                status = COALESCE(?, status),
                purchase_date = COALESCE(?, purchase_date),
                purchase_price = COALESCE(?, purchase_price),
                notes = COALESCE(?, notes),
                species = COALESCE(?, species),
                purpose = COALESCE(?, purpose),
                quantity = COALESCE(?, quantity),
                is_flock = CASE WHEN COALESCE(?, species) = 'poultry' THEN 1 ELSE 0 END,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
        `);
        stmt.run(tag_id, name, breed, gender, birth_date, status, purchase_date, purchase_price, notes, species, purpose, quantity, species, id);
        const updated = db.prepare('SELECT * FROM animals WHERE id = ?').get(id);
        res.json({ success: true, animal: updated });
    } catch (error) {
        res.status(500).json({ error: 'Failed to update animal' });
    }
});

router.delete('/animals/:id', (req, res) => {
    try {
        const db = getDb();
        const userId = req.user.id;
        const { id } = req.params;
        const checkStmt = db.prepare('SELECT user_id FROM animals WHERE id = ?');
        const animal = checkStmt.get(id);
        if (!animal) return res.status(404).json({ error: 'Animal not found' });
        if (animal.user_id !== userId) return res.status(403).json({ error: 'Access denied' });
        db.prepare('DELETE FROM animals WHERE id = ?').run(id);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ error: 'Failed to delete animal' });
    }
});

// ============================================
// MILK PRODUCTION (Daily Tracking)
// ============================================

router.get('/animals/:animalId/milk', (req, res) => {
    try {
        const db = getDb();
        const userId = req.user.id;
        const { animalId } = req.params;
        const { startDate, endDate } = req.query;
        
        const checkStmt = db.prepare('SELECT user_id FROM animals WHERE id = ?');
        const animal = checkStmt.get(animalId);
        if (!animal) return res.status(404).json({ error: 'Animal not found' });
        if (animal.user_id !== userId) return res.status(403).json({ error: 'Access denied' });
        
        let query = 'SELECT * FROM milk_production WHERE animal_id = ?';
        const params = [animalId];
        if (startDate) { query += ' AND date >= ?'; params.push(startDate); }
        if (endDate) { query += ' AND date <= ?'; params.push(endDate); }
        query += ' ORDER BY date DESC';
        
        const stmt = db.prepare(query);
        const records = stmt.all(...params);
        res.json({ records });
    } catch (error) {
        res.status(500).json({ error: 'Failed to fetch milk records' });
    }
});

router.post('/animals/:animalId/milk', (req, res) => {
    try {
        const db = getDb();
        const userId = req.user.id;
        const { animalId } = req.params;
        const { date, morning_yield, evening_yield, total_yield, fat_content, protein_content, notes } = req.body;
        
        if (!date) return res.status(400).json({ error: 'Date is required' });
        
        const checkStmt = db.prepare('SELECT user_id FROM animals WHERE id = ?');
        const animal = checkStmt.get(animalId);
        if (!animal) return res.status(404).json({ error: 'Animal not found' });
        if (animal.user_id !== userId) return res.status(403).json({ error: 'Access denied' });
        
        let total = total_yield;
        if (total === undefined) {
            total = (morning_yield || 0) + (evening_yield || 0);
        }
        if (total === 0) return res.status(400).json({ error: 'Total yield must be greater than 0' });
        
        const duplicateCheck = db.prepare('SELECT id FROM milk_production WHERE animal_id = ? AND date = ?').get(animalId, date);
        if (duplicateCheck) return res.status(409).json({ error: 'Record for this date already exists' });
        
        const stmt = db.prepare(`
            INSERT INTO milk_production (animal_id, date, morning_yield, evening_yield, total_yield, fat_content, protein_content, notes)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `);
        
        const result = stmt.run(animalId, date, morning_yield, evening_yield, total, fat_content, protein_content, notes);
        const record = db.prepare('SELECT * FROM milk_production WHERE id = ?').get(result.lastInsertRowid);
        res.status(201).json({ success: true, record });
    } catch (error) {
        res.status(500).json({ error: 'Failed to add milk record' });
    }
});

router.put('/milk/:id', (req, res) => {
    try {
        const db = getDb();
        const userId = req.user.id;
        const { id } = req.params;
        const { date, morning_yield, evening_yield, total_yield, fat_content, protein_content, notes } = req.body;
        
        const checkStmt = db.prepare(`SELECT mp.*, a.user_id FROM milk_production mp JOIN animals a ON mp.animal_id = a.id WHERE mp.id = ?`);
        const record = checkStmt.get(id);
        if (!record) return res.status(404).json({ error: 'Record not found' });
        if (record.user_id !== userId) return res.status(403).json({ error: 'Access denied' });
        
        let total = total_yield;
        if (total === undefined) total = (morning_yield || 0) + (evening_yield || 0);
        
        const stmt = db.prepare(`UPDATE milk_production SET date = COALESCE(?, date), morning_yield = COALESCE(?, morning_yield), evening_yield = COALESCE(?, evening_yield), total_yield = COALESCE(?, total_yield), fat_content = COALESCE(?, fat_content), protein_content = COALESCE(?, protein_content), notes = COALESCE(?, notes) WHERE id = ?`);
        stmt.run(date, morning_yield, evening_yield, total, fat_content, protein_content, notes, id);
        const updated = db.prepare('SELECT * FROM milk_production WHERE id = ?').get(id);
        res.json({ success: true, record: updated });
    } catch (error) {
        res.status(500).json({ error: 'Failed to update milk record' });
    }
});

router.delete('/milk/:id', (req, res) => {
    try {
        const db = getDb();
        const userId = req.user.id;
        const { id } = req.params;
        const checkStmt = db.prepare(`SELECT mp.*, a.user_id FROM milk_production mp JOIN animals a ON mp.animal_id = a.id WHERE mp.id = ?`);
        const record = checkStmt.get(id);
        if (!record) return res.status(404).json({ error: 'Record not found' });
        if (record.user_id !== userId) return res.status(403).json({ error: 'Access denied' });
        const stmt = db.prepare('DELETE FROM milk_production WHERE id = ?');
        stmt.run(id);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ error: 'Failed to delete milk record' });
    }
});

// ============================================
// FEED COSTS - DETAILED
// ============================================

const FEED_CATEGORIES = ['hay', 'silage', 'concentrate', 'mineral', 'pasture', 'other'];

router.get('/animals/:animalId/feed', (req, res) => {
    try {
        const db = getDb();
        const userId = req.user.id;
        const { animalId } = req.params;
        const checkStmt = db.prepare('SELECT user_id FROM animals WHERE id = ?');
        const animal = checkStmt.get(animalId);
        if (!animal) return res.status(404).json({ error: 'Animal not found' });
        if (animal.user_id !== userId) return res.status(403).json({ error: 'Access denied' });
        const stmt = db.prepare(`SELECT * FROM feed_costs WHERE animal_id = ? ORDER BY purchase_date DESC`);
        const costs = stmt.all(animalId);
        res.json({ feed_costs: costs });
    } catch (error) {
        res.status(500).json({ error: 'Failed to fetch feed costs' });
    }
});

router.post('/animals/:animalId/feed', (req, res) => {
    try {
        const db = getDb();
        const userId = req.user.id;
        const { animalId } = req.params;
        const { feed_type, category, description, quantity, unit, unit_cost, total_cost, supplier, purchase_date, payment_method, reference_number, raw_message } = req.body;
        
        if (!feed_type || total_cost === undefined) {
            return res.status(400).json({ error: 'Feed type and total cost are required' });
        }
        
        const checkStmt = db.prepare('SELECT user_id FROM animals WHERE id = ?');
        const animal = checkStmt.get(animalId);
        if (!animal) return res.status(404).json({ error: 'Animal not found' });
        if (animal.user_id !== userId) return res.status(403).json({ error: 'Access denied' });
        
        const stmt = db.prepare(`
            INSERT INTO feed_costs (animal_id, feed_type, category, description, quantity, unit, unit_cost, total_cost, supplier, purchase_date, payment_method, reference_number, raw_message)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        
        const result = stmt.run(animalId, feed_type, category || 'other', description, quantity, unit, unit_cost, total_cost, supplier, purchase_date, payment_method, reference_number, raw_message);
        const cost = db.prepare('SELECT * FROM feed_costs WHERE id = ?').get(result.lastInsertRowid);
        res.status(201).json({ success: true, feed_cost: cost });
    } catch (error) {
        res.status(500).json({ error: 'Failed to add feed cost' });
    }
});

router.put('/feed/:id', (req, res) => {
    try {
        const db = getDb();
        const userId = req.user.id;
        const { id } = req.params;
        const { feed_type, category, description, quantity, unit, unit_cost, total_cost, supplier, purchase_date, payment_method, reference_number } = req.body;
        
        const checkStmt = db.prepare(`SELECT fc.*, a.user_id FROM feed_costs fc JOIN animals a ON fc.animal_id = a.id WHERE fc.id = ?`);
        const cost = checkStmt.get(id);
        if (!cost) return res.status(404).json({ error: 'Feed cost not found' });
        if (cost.user_id !== userId) return res.status(403).json({ error: 'Access denied' });
        
        const stmt = db.prepare(`UPDATE feed_costs SET feed_type = COALESCE(?, feed_type), category = COALESCE(?, category), description = COALESCE(?, description), quantity = COALESCE(?, quantity), unit = COALESCE(?, unit), unit_cost = COALESCE(?, unit_cost), total_cost = COALESCE(?, total_cost), supplier = COALESCE(?, supplier), purchase_date = COALESCE(?, purchase_date), payment_method = COALESCE(?, payment_method), reference_number = COALESCE(?, reference_number) WHERE id = ?`);
        stmt.run(feed_type, category, description, quantity, unit, unit_cost, total_cost, supplier, purchase_date, payment_method, reference_number, id);
        const updated = db.prepare('SELECT * FROM feed_costs WHERE id = ?').get(id);
        res.json({ success: true, feed_cost: updated });
    } catch (error) {
        res.status(500).json({ error: 'Failed to update feed cost' });
    }
});

router.delete('/feed/:id', (req, res) => {
    try {
        const db = getDb();
        const userId = req.user.id;
        const { id } = req.params;
        const checkStmt = db.prepare(`SELECT fc.*, a.user_id FROM feed_costs fc JOIN animals a ON fc.animal_id = a.id WHERE fc.id = ?`);
        const cost = checkStmt.get(id);
        if (!cost) return res.status(404).json({ error: 'Feed cost not found' });
        if (cost.user_id !== userId) return res.status(403).json({ error: 'Access denied' });
        const stmt = db.prepare('DELETE FROM feed_costs WHERE id = ?');
        stmt.run(id);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ error: 'Failed to delete feed cost' });
    }
});

// ============================================
// ACARICIDES (Tick Control) - NEW
// ============================================

router.get('/animals/:animalId/acaricides', (req, res) => {
    try {
        const db = getDb();
        const userId = req.user.id;
        const { animalId } = req.params;
        const checkStmt = db.prepare('SELECT user_id FROM animals WHERE id = ?');
        const animal = checkStmt.get(animalId);
        if (!animal) return res.status(404).json({ error: 'Animal not found' });
        if (animal.user_id !== userId) return res.status(403).json({ error: 'Access denied' });
        const stmt = db.prepare(`SELECT * FROM acaricide_records WHERE animal_id = ? OR animal_id IS NULL ORDER BY application_date DESC`);
        const records = stmt.all(animalId);
        res.json({ acaricide_records: records });
    } catch (error) {
        res.status(500).json({ error: 'Failed to fetch acaricide records' });
    }
});

router.post('/animals/:animalId/acaricides', (req, res) => {
    try {
        const db = getDb();
        const userId = req.user.id;
        const { animalId } = req.params;
        const { application_date, product_name, quantity, unit, unit_cost, total_cost, application_method, notes } = req.body;
        
        if (!application_date || !product_name || total_cost === undefined) {
            return res.status(400).json({ error: 'Application date, product name, and total cost are required' });
        }
        
        const checkStmt = db.prepare('SELECT user_id FROM animals WHERE id = ?');
        const animal = checkStmt.get(animalId);
        if (!animal) return res.status(404).json({ error: 'Animal not found' });
        if (animal.user_id !== userId) return res.status(403).json({ error: 'Access denied' });
        
        const stmt = db.prepare(`
            INSERT INTO acaricide_records (animal_id, application_date, product_name, quantity, unit, unit_cost, total_cost, application_method, notes)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        
        const result = stmt.run(animalId, application_date, product_name, quantity, unit, unit_cost, total_cost, application_method, notes);
        const record = db.prepare('SELECT * FROM acaricide_records WHERE id = ?').get(result.lastInsertRowid);
        res.status(201).json({ success: true, acaricide_record: record });
    } catch (error) {
        res.status(500).json({ error: 'Failed to add acaricide record' });
    }
});

router.delete('/acaricides/:id', (req, res) => {
    try {
        const db = getDb();
        const userId = req.user.id;
        const { id } = req.params;
        const checkStmt = db.prepare(`
            SELECT ar.*, a.user_id FROM acaricide_records ar
            LEFT JOIN animals a ON ar.animal_id = a.id
            WHERE ar.id = ?
        `);
        const record = checkStmt.get(id);
        if (!record) return res.status(404).json({ error: 'Acaricide record not found' });
        if (record.user_id && record.user_id !== userId) return res.status(403).json({ error: 'Access denied' });
        const stmt = db.prepare('DELETE FROM acaricide_records WHERE id = ?');
        stmt.run(id);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ error: 'Failed to delete acaricide record' });
    }
});

// ============================================
// VETERINARY RECORDS
// ============================================

router.get('/animals/:animalId/vet', (req, res) => {
    try {
        const db = getDb();
        const userId = req.user.id;
        const { animalId } = req.params;
        const checkStmt = db.prepare('SELECT user_id FROM animals WHERE id = ?');
        const animal = checkStmt.get(animalId);
        if (!animal) return res.status(404).json({ error: 'Animal not found' });
        if (animal.user_id !== userId) return res.status(403).json({ error: 'Access denied' });
        const stmt = db.prepare(`SELECT * FROM veterinary_records WHERE animal_id = ? ORDER BY visit_date DESC`);
        const records = stmt.all(animalId);
        res.json({ vet_records: records });
    } catch (error) {
        res.status(500).json({ error: 'Failed to fetch vet records' });
    }
});

router.post('/animals/:animalId/vet', (req, res) => {
    try {
        const db = getDb();
        const userId = req.user.id;
        const { animalId } = req.params;
        const { visit_date, diagnosis, treatment, medications, cost, vet_name, notes } = req.body;
        
        if (!visit_date) return res.status(400).json({ error: 'Visit date is required' });
        
        const checkStmt = db.prepare('SELECT user_id FROM animals WHERE id = ?');
        const animal = checkStmt.get(animalId);
        if (!animal) return res.status(404).json({ error: 'Animal not found' });
        if (animal.user_id !== userId) return res.status(403).json({ error: 'Access denied' });
        
        const stmt = db.prepare(`
            INSERT INTO veterinary_records (animal_id, visit_date, diagnosis, treatment, medications, cost, vet_name, notes)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `);
        
        const result = stmt.run(animalId, visit_date, diagnosis, treatment, medications, cost, vet_name, notes);
        const record = db.prepare('SELECT * FROM veterinary_records WHERE id = ?').get(result.lastInsertRowid);
        res.status(201).json({ success: true, vet_record: record });
    } catch (error) {
        res.status(500).json({ error: 'Failed to add vet record' });
    }
});

router.delete('/vet/:id', (req, res) => {
    try {
        const db = getDb();
        const userId = req.user.id;
        const { id } = req.params;
        const checkStmt = db.prepare(`SELECT vr.*, a.user_id FROM veterinary_records vr JOIN animals a ON vr.animal_id = a.id WHERE vr.id = ?`);
        const record = checkStmt.get(id);
        if (!record) return res.status(404).json({ error: 'Vet record not found' });
        if (record.user_id !== userId) return res.status(403).json({ error: 'Access denied' });
        const stmt = db.prepare('DELETE FROM veterinary_records WHERE id = ?');
        stmt.run(id);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ error: 'Failed to delete vet record' });
    }
});

// ============================================
// MILK SALES
// ============================================

router.get('/milk-sales', (req, res) => {
    try {
        const db = getDb();
        const userId = req.user.id;
        const { startDate, endDate } = req.query;
        
        let query = 'SELECT * FROM milk_sales WHERE user_id = ?';
        const params = [userId];
        if (startDate) { query += ' AND sale_date >= ?'; params.push(startDate); }
        if (endDate) { query += ' AND sale_date <= ?'; params.push(endDate); }
        query += ' ORDER BY sale_date DESC';
        
        const stmt = db.prepare(query);
        const sales = stmt.all(...params);
        const totalQuantity = sales.reduce((sum, s) => sum + s.quantity_liters, 0);
        const totalRevenue = sales.reduce((sum, s) => sum + s.total_revenue, 0);
        
        res.json({
            sales,
            summary: {
                total_sales: sales.length,
                total_quantity_liters: totalQuantity,
                total_revenue: totalRevenue,
                avg_price_per_liter: totalQuantity > 0 ? totalRevenue / totalQuantity : 0
            }
        });
    } catch (error) {
        res.status(500).json({ error: 'Failed to fetch milk sales' });
    }
});

router.post('/milk-sales', (req, res) => {
    try {
        const db = getDb();
        const userId = req.user.id;
        const { sale_date, quantity_liters, price_per_liter, total_revenue, buyer_name, buyer_phone, payment_method, notes } = req.body;
        
        if (!sale_date || !quantity_liters || !price_per_liter) {
            return res.status(400).json({ error: 'Sale date, quantity, and price are required' });
        }
        
        const total = total_revenue || (quantity_liters * price_per_liter);
        
        const stmt = db.prepare(`
            INSERT INTO milk_sales (user_id, sale_date, quantity_liters, price_per_liter, total_revenue, buyer_name, buyer_phone, payment_method, notes)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        
        const result = stmt.run(userId, sale_date, quantity_liters, price_per_liter, total, buyer_name, buyer_phone, payment_method, notes);
        const sale = db.prepare('SELECT * FROM milk_sales WHERE id = ?').get(result.lastInsertRowid);
        res.status(201).json({ success: true, sale });
    } catch (error) {
        res.status(500).json({ error: 'Failed to add milk sale' });
    }
});

router.put('/milk-sales/:id', (req, res) => {
    try {
        const db = getDb();
        const userId = req.user.id;
        const { id } = req.params;
        const { sale_date, quantity_liters, price_per_liter, total_revenue, buyer_name, buyer_phone, payment_method, status, notes } = req.body;
        
        const checkStmt = db.prepare('SELECT user_id FROM milk_sales WHERE id = ?');
        const sale = checkStmt.get(id);
        if (!sale) return res.status(404).json({ error: 'Sale not found' });
        if (sale.user_id !== userId) return res.status(403).json({ error: 'Access denied' });
        
        const total = total_revenue || (quantity_liters * price_per_liter);
        
        const stmt = db.prepare(`
            UPDATE milk_sales 
            SET sale_date = COALESCE(?, sale_date),
                quantity_liters = COALESCE(?, quantity_liters),
                price_per_liter = COALESCE(?, price_per_liter),
                total_revenue = COALESCE(?, total_revenue),
                buyer_name = COALESCE(?, buyer_name),
                buyer_phone = COALESCE(?, buyer_phone),
                payment_method = COALESCE(?, payment_method),
                status = COALESCE(?, status),
                notes = COALESCE(?, notes)
            WHERE id = ?
        `);
        
        stmt.run(sale_date, quantity_liters, price_per_liter, total, buyer_name, buyer_phone, payment_method, status, notes, id);
        const updated = db.prepare('SELECT * FROM milk_sales WHERE id = ?').get(id);
        res.json({ success: true, sale: updated });
    } catch (error) {
        res.status(500).json({ error: 'Failed to update milk sale' });
    }
});

router.delete('/milk-sales/:id', (req, res) => {
    try {
        const db = getDb();
        const userId = req.user.id;
        const { id } = req.params;
        const checkStmt = db.prepare('SELECT user_id FROM milk_sales WHERE id = ?');
        const sale = checkStmt.get(id);
        if (!sale) return res.status(404).json({ error: 'Sale not found' });
        if (sale.user_id !== userId) return res.status(403).json({ error: 'Access denied' });
        const stmt = db.prepare('DELETE FROM milk_sales WHERE id = ?');
        stmt.run(id);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ error: 'Failed to delete milk sale' });
    }
});

// ============================================
// EGG PRODUCTION (poultry flocks)
// ============================================

function ownedAnimal(db, animalId, userId) {
    const animal = db.prepare('SELECT * FROM animals WHERE id = ?').get(animalId);
    if (!animal) return { status: 404, error: 'Animal not found' };
    if (animal.user_id !== userId) return { status: 403, error: 'Access denied' };
    return { animal };
}

router.get('/animals/:animalId/eggs', (req, res) => {
    try {
        const db = getDb();
        const { animal, status, error } = ownedAnimal(db, req.params.animalId, req.user.id);
        if (error) return res.status(status).json({ error });
        const { startDate, endDate } = req.query;
        let q = 'SELECT * FROM egg_production WHERE animal_id = ?';
        const params = [animal.id];
        if (startDate) { q += ' AND date >= ?'; params.push(startDate); }
        if (endDate) { q += ' AND date <= ?'; params.push(endDate); }
        q += ' ORDER BY date DESC';
        const records = db.prepare(q).all(...params);
        const collected = records.reduce((s, r) => s + r.eggs_collected, 0);
        const broken = records.reduce((s, r) => s + (r.broken || 0), 0);
        res.json({
            records,
            summary: {
                total_collected: collected,
                total_broken: broken,
                days_recorded: records.length,
                avg_per_day: records.length ? collected / records.length : 0,
                lay_rate: records.length && animal.quantity > 0 ? (collected / records.length / animal.quantity) * 100 : 0
            }
        });
    } catch (err) {
        res.status(500).json({ error: 'Failed to fetch egg records' });
    }
});

router.post('/animals/:animalId/eggs', (req, res) => {
    try {
        const db = getDb();
        const { animal, status, error } = ownedAnimal(db, req.params.animalId, req.user.id);
        if (error) return res.status(status).json({ error });
        if (animal.species !== 'poultry') return res.status(400).json({ error: 'Egg records are only for poultry flocks' });
        const { date, eggs_collected, broken, notes } = req.body;
        const collected = Math.floor(Number(eggs_collected));
        if (!date || !(collected >= 0) || eggs_collected === '' || eggs_collected === undefined) {
            return res.status(400).json({ error: 'Date and number of eggs collected are required' });
        }
        const brokenCount = Math.floor(Number(broken) || 0);
        if (brokenCount > collected) return res.status(400).json({ error: 'Broken eggs cannot be more than eggs collected' });
        if (db.prepare('SELECT id FROM egg_production WHERE animal_id = ? AND date = ?').get(animal.id, date)) {
            return res.status(409).json({ error: 'Eggs for this date are already recorded for this flock' });
        }
        const r = db.prepare('INSERT INTO egg_production (animal_id, date, eggs_collected, broken, notes) VALUES (?, ?, ?, ?, ?)')
            .run(animal.id, date, collected, brokenCount, notes || null);
        res.status(201).json({ success: true, record: db.prepare('SELECT * FROM egg_production WHERE id = ?').get(r.lastInsertRowid) });
    } catch (err) {
        res.status(500).json({ error: 'Failed to save egg record' });
    }
});

router.delete('/eggs/:id', (req, res) => {
    try {
        const db = getDb();
        const rec = db.prepare('SELECT ep.id, a.user_id FROM egg_production ep JOIN animals a ON a.id = ep.animal_id WHERE ep.id = ?').get(req.params.id);
        if (!rec) return res.status(404).json({ error: 'Record not found' });
        if (rec.user_id !== req.user.id) return res.status(403).json({ error: 'Access denied' });
        db.prepare('DELETE FROM egg_production WHERE id = ?').run(rec.id);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: 'Failed to delete egg record' });
    }
});

// ============================================
// LIVESTOCK EVENTS (mortality, births, weights, breeding, vaccination)
// ============================================

router.get('/animals/:animalId/events', (req, res) => {
    try {
        const db = getDb();
        const { animal, status, error } = ownedAnimal(db, req.params.animalId, req.user.id);
        if (error) return res.status(status).json({ error });
        res.json({ events: db.prepare('SELECT * FROM livestock_events WHERE animal_id = ? ORDER BY event_date DESC, id DESC').all(animal.id) });
    } catch (err) {
        res.status(500).json({ error: 'Failed to fetch records' });
    }
});

router.post('/animals/:animalId/events', (req, res) => {
    try {
        const db = getDb();
        const { animal, status, error } = ownedAnimal(db, req.params.animalId, req.user.id);
        if (error) return res.status(status).json({ error });
        const { event_type, event_date, notes } = req.body;
        if (!EVENT_TYPES.includes(event_type)) return res.status(400).json({ error: 'Unknown record type' });
        if (!event_date) return res.status(400).json({ error: 'Date is required' });
        let quantity = req.body.quantity === '' || req.body.quantity === undefined ? null : Number(req.body.quantity);
        if (quantity !== null && !(quantity >= 0)) return res.status(400).json({ error: 'Quantity must be zero or more' });

        const save = db.transaction(() => {
            if (event_type === 'mortality') {
                if (animal.is_flock) {
                    quantity = Math.floor(quantity || 0);
                    if (quantity < 1) throw Object.assign(new Error('Enter how many birds died'), { status: 400 });
                    if (quantity > animal.quantity) throw Object.assign(new Error(`This flock only has ${animal.quantity} birds`), { status: 400 });
                    const left = animal.quantity - quantity;
                    db.prepare("UPDATE animals SET quantity = ?, status = CASE WHEN ? = 0 THEN 'deceased' ELSE status END, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
                        .run(left, left, animal.id);
                } else {
                    quantity = 1;
                    db.prepare("UPDATE animals SET status = 'deceased', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(animal.id);
                }
            }
            return db.prepare('INSERT INTO livestock_events (animal_id, event_type, event_date, quantity, notes) VALUES (?, ?, ?, ?, ?)')
                .run(animal.id, event_type, event_date, quantity, notes || null).lastInsertRowid;
        });
        const id = save();
        res.status(201).json({ success: true, event: db.prepare('SELECT * FROM livestock_events WHERE id = ?').get(id) });
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        res.status(500).json({ error: 'Failed to save record' });
    }
});

router.delete('/events/:id', (req, res) => {
    try {
        const db = getDb();
        const ev = db.prepare('SELECT le.*, a.user_id, a.is_flock, a.status AS animal_status FROM livestock_events le JOIN animals a ON a.id = le.animal_id WHERE le.id = ?').get(req.params.id);
        if (!ev) return res.status(404).json({ error: 'Record not found' });
        if (ev.user_id !== req.user.id) return res.status(403).json({ error: 'Access denied' });
        db.transaction(() => {
            if (ev.event_type === 'mortality') {
                if (ev.is_flock) {
                    db.prepare("UPDATE animals SET quantity = quantity + ?, status = CASE WHEN status = 'deceased' THEN 'active' ELSE status END WHERE id = ?").run(ev.quantity || 0, ev.animal_id);
                } else if (ev.animal_status === 'deceased') {
                    db.prepare("UPDATE animals SET status = 'active' WHERE id = ?").run(ev.animal_id);
                }
            }
            db.prepare('DELETE FROM livestock_events WHERE id = ?').run(ev.id);
        })();
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: 'Failed to delete record' });
    }
});

// ============================================
// LIVESTOCK SALES (eggs, birds, live animals, meat, manure). Milk keeps using /milk-sales.
// ============================================

router.get('/livestock-sales', (req, res) => {
    try {
        const db = getDb();
        const { startDate, endDate, product_type } = req.query;
        let q = `SELECT ls.*, a.tag_id, a.name AS animal_name FROM livestock_sales ls LEFT JOIN animals a ON a.id = ls.animal_id WHERE ls.user_id = ?`;
        const params = [req.user.id];
        if (startDate) { q += ' AND ls.sale_date >= ?'; params.push(startDate); }
        if (endDate) { q += ' AND ls.sale_date <= ?'; params.push(endDate); }
        if (product_type) { q += ' AND ls.product_type = ?'; params.push(product_type); }
        q += ' ORDER BY ls.sale_date DESC, ls.id DESC';
        const sales = db.prepare(q).all(...params);
        const byType = {};
        for (const s of sales) {
            byType[s.product_type] = byType[s.product_type] || { quantity: 0, revenue: 0, count: 0 };
            byType[s.product_type].quantity += s.quantity;
            byType[s.product_type].revenue += s.total_revenue;
            byType[s.product_type].count += 1;
        }
        res.json({ sales, summary: { total_sales: sales.length, total_revenue: sales.reduce((s, r) => s + r.total_revenue, 0), by_type: byType } });
    } catch (err) {
        res.status(500).json({ error: 'Failed to fetch sales' });
    }
});

router.post('/livestock-sales', (req, res) => {
    try {
        const db = getDb();
        const userId = req.user.id;
        const { animal_id, product_type, sale_date, unit, buyer_name, buyer_phone, payment_method, notes } = req.body;
        const quantity = Number(req.body.quantity);
        const unitPrice = Number(req.body.unit_price);
        if (!SALE_TYPES.includes(product_type)) return res.status(400).json({ error: 'Choose what was sold' });
        if (!sale_date || !(quantity > 0) || !(unitPrice >= 0) || req.body.unit_price === '' || req.body.unit_price === undefined) {
            return res.status(400).json({ error: 'Sale date, quantity and price are required' });
        }
        let animal = null;
        if (animal_id) {
            const owned = ownedAnimal(db, animal_id, userId);
            if (owned.error) return res.status(owned.status).json({ error: owned.error });
            animal = owned.animal;
        }
        const total = req.body.total_revenue ? Number(req.body.total_revenue) : Math.round(quantity * unitPrice * 100) / 100;

        const save = db.transaction(() => {
            const r = db.prepare(`
                INSERT INTO livestock_sales (user_id, animal_id, product_type, sale_date, quantity, unit, unit_price, total_revenue, buyer_name, buyer_phone, payment_method, notes)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(userId, animal ? animal.id : null, product_type, sale_date, quantity, unit || null, unitPrice, total, buyer_name || null, buyer_phone || null, payment_method || null, notes || null);

            // Optional stock effects: selling birds from a flock, or selling off an individual animal
            if (animal && req.body.remove_from_stock) {
                if (animal.is_flock) {
                    const birds = Math.floor(quantity);
                    if (birds > animal.quantity) throw Object.assign(new Error(`This flock only has ${animal.quantity} birds`), { status: 400 });
                    const left = animal.quantity - birds;
                    db.prepare("UPDATE animals SET quantity = ?, status = CASE WHEN ? = 0 THEN 'sold' ELSE status END, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(left, left, animal.id);
                } else {
                    db.prepare("UPDATE animals SET status = 'sold', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(animal.id);
                }
            }
            return r.lastInsertRowid;
        });
        const id = save();
        res.status(201).json({ success: true, sale: db.prepare('SELECT * FROM livestock_sales WHERE id = ?').get(id) });
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        res.status(500).json({ error: 'Failed to save sale' });
    }
});

router.delete('/livestock-sales/:id', (req, res) => {
    try {
        const db = getDb();
        const sale = db.prepare('SELECT user_id FROM livestock_sales WHERE id = ?').get(req.params.id);
        if (!sale) return res.status(404).json({ error: 'Sale not found' });
        if (sale.user_id !== req.user.id) return res.status(403).json({ error: 'Access denied' });
        db.prepare('DELETE FROM livestock_sales WHERE id = ?').run(req.params.id);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: 'Failed to delete sale' });
    }
});

// ============================================
// LIVESTOCK PROFITABILITY (cattle, goats, poultry)
// ============================================
// Revenue sources: milk sales (shared across milking animals in proportion to the milk
// each produced), and livestock sales tied to a specific animal or flock. Sales that are not
// tied to any animal are reported as unallocated and only count in the all-species total.

router.get('/profitability', (req, res) => {
    try {
        const db = getDb();
        const userId = req.user.id;
        const { period = 'month', species } = req.query;

        const now = new Date();
        const startDate = new Date(now);
        if (period === 'week') startDate.setDate(now.getDate() - 7);
        else if (period === 'quarter') startDate.setMonth(now.getMonth() - 3);
        else if (period === 'year') startDate.setFullYear(now.getFullYear() - 1);
        else startDate.setMonth(now.getMonth() - 1);
        const start = startDate.toISOString().split('T')[0];

        const all = db.prepare('SELECT id, tag_id, name, breed, status, species, purpose, quantity FROM animals WHERE user_id = ?').all(userId);

        const sumBy = (sql) => {
            const map = new Map();
            for (const row of db.prepare(sql).all(userId, start)) map.set(row.animal_id, row.t || 0);
            return map;
        };
        const milkBy = sumBy('SELECT mp.animal_id, SUM(mp.total_yield) AS t FROM milk_production mp JOIN animals a ON a.id = mp.animal_id WHERE a.user_id = ? AND mp.date >= ? GROUP BY mp.animal_id');
        const eggsBy = sumBy('SELECT ep.animal_id, SUM(ep.eggs_collected) AS t FROM egg_production ep JOIN animals a ON a.id = ep.animal_id WHERE a.user_id = ? AND ep.date >= ? GROUP BY ep.animal_id');
        const feedBy = sumBy('SELECT fc.animal_id, SUM(fc.total_cost) AS t FROM feed_costs fc JOIN animals a ON a.id = fc.animal_id WHERE a.user_id = ? AND fc.purchase_date >= ? GROUP BY fc.animal_id');
        const vetBy = sumBy('SELECT vr.animal_id, SUM(vr.cost) AS t FROM veterinary_records vr JOIN animals a ON a.id = vr.animal_id WHERE a.user_id = ? AND vr.visit_date >= ? GROUP BY vr.animal_id');
        const acaBy = sumBy('SELECT ac.animal_id, SUM(ac.total_cost) AS t FROM acaricide_records ac JOIN animals a ON a.id = ac.animal_id WHERE a.user_id = ? AND ac.application_date >= ? GROUP BY ac.animal_id');
        const directBy = sumBy('SELECT ls.animal_id, SUM(ls.total_revenue) AS t FROM livestock_sales ls WHERE ls.user_id = ? AND ls.animal_id IS NOT NULL AND ls.sale_date >= ? GROUP BY ls.animal_id');
        const mortalityBy = sumBy("SELECT le.animal_id, SUM(COALESCE(le.quantity, 1)) AS t FROM livestock_events le JOIN animals a ON a.id = le.animal_id WHERE a.user_id = ? AND le.event_type = 'mortality' AND le.event_date >= ? GROUP BY le.animal_id");

        const milkSalesTotal = db.prepare('SELECT COALESCE(SUM(total_revenue), 0) AS t FROM milk_sales WHERE user_id = ? AND sale_date >= ?').get(userId, start).t;
        const unallocatedSales = db.prepare('SELECT COALESCE(SUM(total_revenue), 0) AS t FROM livestock_sales WHERE user_id = ? AND animal_id IS NULL AND sale_date >= ?').get(userId, start).t;
        const totalMilkProduced = [...milkBy.values()].reduce((a, b) => a + b, 0);

        const rows = all.map((a) => {
            const milk = milkBy.get(a.id) || 0;
            const milkRevenue = totalMilkProduced > 0 ? milkSalesTotal * (milk / totalMilkProduced) : 0;
            const directRevenue = directBy.get(a.id) || 0;
            const feed = feedBy.get(a.id) || 0;
            const vet = vetBy.get(a.id) || 0;
            const aca = acaBy.get(a.id) || 0;
            const revenue = milkRevenue + directRevenue;
            const totalCost = feed + vet + aca;
            const profit = revenue - totalCost;
            return {
                ...a,
                total_milk: milk,
                total_eggs: eggsBy.get(a.id) || 0,
                deaths: mortalityBy.get(a.id) || 0,
                milk_revenue: milkRevenue,
                other_revenue: directRevenue,
                revenue,
                feed_cost: feed,
                vet_cost: vet,
                acaricide_cost: aca,
                total_cost: totalCost,
                profit,
                profit_margin: revenue > 0 ? (profit / revenue) * 100 : 0
            };
        });

        const sum = (list, key) => list.reduce((s, r) => s + (r[key] || 0), 0);
        const bySpecies = SPECIES.map((sp) => {
            const list = rows.filter((r) => r.species === sp);
            const revenue = sum(list, 'revenue');
            const cost = sum(list, 'total_cost');
            return {
                species: sp,
                records: list.length,
                head: list.filter((r) => r.status === 'active').reduce((s, r) => s + (r.quantity || 1), 0),
                revenue, costs: cost, profit: revenue - cost,
                milk: sum(list, 'total_milk'), eggs: sum(list, 'total_eggs'), deaths: sum(list, 'deaths')
            };
        });

        const scoped = species && SPECIES.includes(species) ? rows.filter((r) => r.species === species) : rows;
        const includeUnallocated = scoped === rows;
        const unallocatedRevenue = includeUnallocated ? unallocatedSales + (totalMilkProduced > 0 ? 0 : milkSalesTotal) : 0;
        const totalRevenue = sum(scoped, 'revenue') + unallocatedRevenue;
        const totalCosts = sum(scoped, 'total_cost');
        const totalProfit = totalRevenue - totalCosts;

        res.json({
            period,
            species: includeUnallocated ? 'all' : species,
            start_date: start,
            end_date: now.toISOString().split('T')[0],
            summary: {
                total_animals: scoped.length,
                active_animals: scoped.filter((a) => a.status === 'active').length,
                total_head: scoped.filter((a) => a.status === 'active').reduce((s, a) => s + (a.quantity || 1), 0),
                total_milk_produced: sum(scoped, 'total_milk'),
                total_eggs: sum(scoped, 'total_eggs'),
                total_deaths: sum(scoped, 'deaths'),
                unallocated_revenue: unallocatedRevenue,
                total_revenue: totalRevenue,
                total_costs: totalCosts,
                total_profit: totalProfit,
                profit_margin: totalRevenue > 0 ? (totalProfit / totalRevenue) * 100 : 0
            },
            by_species: bySpecies,
            animals: scoped
        });
    } catch (error) {
        console.error('Livestock profitability error:', error);
        res.status(500).json({ error: 'Failed to calculate livestock profitability' });
    }
});

module.exports = router;
