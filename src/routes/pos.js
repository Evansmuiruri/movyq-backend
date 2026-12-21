/**
 * Business POS / management system.
 *
 * Mounted at /api/business next to the original business routes, so every path here
 * is /api/business/:businessId/<resource>. The original income/expense ledger
 * (business_transactions) is untouched and is folded into the reports.
 *
 * Resources: branches, products (inventory), stock, customers, suppliers + purchases,
 * employees, sales (checkout), payments, reports.
 */
const express = require('express');
const { getDb } = require('../db');
const { logStaffActivity } = require('../utils/staffActivity');

const router = express.Router();

// Kenya is UTC+3. Timestamps are stored in UTC; day grouping shifts by this offset.
const TZ = parseInt(process.env.BUSINESS_TZ_OFFSET || '3', 10);
const LOCAL = `'${TZ >= 0 ? '+' : ''}${TZ} hours'`;

const PAYMENT_METHODS = ['cash', 'mpesa', 'card', 'bank', 'other'];

// ---------- helpers ----------

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const num = (v, d = 0) => (v === undefined || v === null || v === '' || isNaN(Number(v)) ? d : Number(v));

function fail(status, message) {
  const err = new Error(message);
  err.status = status;
  throw err;
}

const handle = (fn) => (req, res) => {
  try {
    fn(req, res, getDb());
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('POS error:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
};

function localToday() {
  return new Date(Date.now() + TZ * 3600 * 1000).toISOString().slice(0, 10);
}

function periodStart(period) {
  const d = new Date(Date.now() + TZ * 3600 * 1000);
  switch (period) {
    case 'today': break;
    case 'week': d.setUTCDate(d.getUTCDate() - 6); break;
    case 'quarter': d.setUTCMonth(d.getUTCMonth() - 3); break;
    case 'year': d.setUTCFullYear(d.getUTCFullYear() - 1); break;
    case 'all': return '1970-01-01';
    case 'month':
    default: d.setUTCMonth(d.getUTCMonth() - 1);
  }
  return d.toISOString().slice(0, 10);
}

// Verify the business belongs to the signed-in user for every route with :businessId.
router.param('businessId', (req, res, next, id) => {
  try {
    const db = getDb();
    const business = db.prepare('SELECT * FROM businesses WHERE id = ?').get(id);
    if (!business) return res.status(404).json({ error: 'Business not found' });
    if (business.user_id !== req.user.id) return res.status(403).json({ error: 'Access denied' });
    if (req.user.role === 'staff' && req.user.business_id !== business.id) return res.status(403).json({ error: 'Access denied' });
    req.business = business;
    if (!db.prepare('SELECT 1 FROM branches WHERE business_id = ? LIMIT 1').get(business.id)) {
      db.prepare("INSERT INTO branches (business_id, name, location, is_main) VALUES (?, 'Main Branch', ?, 1)")
        .run(business.id, business.location || null);
    }
    next();
  } catch (err) {
    console.error('POS param error:', err);
    res.status(500).json({ error: 'Failed to load business' });
  }
});

function getBranch(db, businessId, branchId) {
  if (branchId) {
    const b = db.prepare('SELECT * FROM branches WHERE id = ? AND business_id = ?').get(branchId, businessId);
    if (!b) fail(400, 'Branch not found for this business');
    return b;
  }
  return db.prepare('SELECT * FROM branches WHERE business_id = ? AND is_active = 1 ORDER BY is_main DESC, id ASC LIMIT 1').get(businessId)
    || fail(400, 'This business has no active branch');
}

function ownedRow(db, table, id, businessId, label) {
  const row = db.prepare(`SELECT * FROM ${table} WHERE id = ? AND business_id = ?`).get(id, businessId);
  if (!row) fail(404, `${label} not found`);
  return row;
}

function changeStock(db, { businessId, productId, branchId, delta, type, unitCost = null, refType = null, refId = null, note = null }) {
  db.prepare(`
    INSERT INTO stock_levels (product_id, branch_id, quantity) VALUES (?, ?, ?)
    ON CONFLICT(product_id, branch_id) DO UPDATE SET quantity = quantity + excluded.quantity
  `).run(productId, branchId, delta);
  db.prepare(`
    INSERT INTO stock_movements (business_id, product_id, branch_id, type, quantity, unit_cost, reference_type, reference_id, note)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(businessId, productId, branchId, type, delta, unitCost, refType, refId, note);
}

function stockAt(db, productId, branchId) {
  return db.prepare('SELECT quantity FROM stock_levels WHERE product_id = ? AND branch_id = ?').get(productId, branchId)?.quantity || 0;
}

function recordPayment(db, p) {
  return db.prepare(`
    INSERT INTO pos_payments (business_id, branch_id, kind, direction, method, amount, reference, sale_id, purchase_id, customer_id, supplier_id, employee_id, note)
    VALUES (@business_id, @branch_id, @kind, @direction, @method, @amount, @reference, @sale_id, @purchase_id, @customer_id, @supplier_id, @employee_id, @note)
  `).run({
    branch_id: null, reference: null, sale_id: null, purchase_id: null,
    customer_id: null, supplier_id: null, employee_id: null, note: null, ...p,
  });
}

function cleanMethod(m) {
  const method = String(m || 'cash').toLowerCase();
  return PAYMENT_METHODS.includes(method) ? method : 'other';
}

// ============================================
// BRANCHES
// ============================================

router.get('/:businessId/branches', handle((req, res, db) => {
  const branches = db.prepare(`
    SELECT br.*,
      (SELECT COUNT(*) FROM sales s WHERE s.branch_id = br.id AND s.status = 'completed') AS sales_count,
      (SELECT COALESCE(SUM(total), 0) FROM sales s WHERE s.branch_id = br.id AND s.status = 'completed') AS sales_total,
      (SELECT COUNT(*) FROM employees e WHERE e.branch_id = br.id AND e.is_active = 1) AS employee_count
    FROM branches br WHERE br.business_id = ? ORDER BY br.is_main DESC, br.name ASC
  `).all(req.business.id);
  res.json({ branches });
}));

router.post('/:businessId/branches', handle((req, res, db) => {
  const { name, location, phone } = req.body;
  if (!name || !String(name).trim()) fail(400, 'Branch name is required');
  const r = db.prepare('INSERT INTO branches (business_id, name, location, phone) VALUES (?, ?, ?, ?)')
    .run(req.business.id, String(name).trim(), location || null, phone || null);
  res.status(201).json({ success: true, branch: db.prepare('SELECT * FROM branches WHERE id = ?').get(r.lastInsertRowid) });
}));

router.put('/:businessId/branches/:id', handle((req, res, db) => {
  const branch = ownedRow(db, 'branches', req.params.id, req.business.id, 'Branch');
  const { name, location, phone, is_active } = req.body;
  if (branch.is_main && is_active === 0) fail(400, 'The main branch cannot be deactivated');
  db.prepare(`UPDATE branches SET name = COALESCE(?, name), location = COALESCE(?, location),
    phone = COALESCE(?, phone), is_active = COALESCE(?, is_active) WHERE id = ?`)
    .run(name ?? null, location ?? null, phone ?? null, is_active ?? null, branch.id);
  res.json({ success: true, branch: db.prepare('SELECT * FROM branches WHERE id = ?').get(branch.id) });
}));

router.delete('/:businessId/branches/:id', handle((req, res, db) => {
  const branch = ownedRow(db, 'branches', req.params.id, req.business.id, 'Branch');
  if (branch.is_main) fail(400, 'The main branch cannot be deleted');
  const used = db.prepare('SELECT 1 FROM sales WHERE branch_id = ? UNION SELECT 1 FROM purchases WHERE branch_id = ? LIMIT 1').get(branch.id, branch.id);
  if (used) {
    db.prepare('UPDATE branches SET is_active = 0 WHERE id = ?').run(branch.id);
    return res.json({ success: true, deactivated: true, message: 'Branch has history, so it was deactivated instead of deleted' });
  }
  db.prepare('DELETE FROM branches WHERE id = ?').run(branch.id);
  res.json({ success: true });
}));

// ============================================
// PRODUCTS / INVENTORY
// ============================================

router.get('/:businessId/products', handle((req, res, db) => {
  const { branch_id, search, low_stock, include_inactive } = req.query;
  const businessId = req.business.id;
  const branch = branch_id ? getBranch(db, businessId, branch_id) : null;

  let sql = `
    SELECT p.*,
      ${branch
        ? '(SELECT COALESCE(quantity, 0) FROM stock_levels sl WHERE sl.product_id = p.id AND sl.branch_id = ?)'
        : '(SELECT COALESCE(SUM(quantity), 0) FROM stock_levels sl WHERE sl.product_id = p.id)'} AS stock
    FROM products p WHERE p.business_id = ?`;
  const params = branch ? [branch.id, businessId] : [businessId];
  if (!include_inactive) sql += ' AND p.is_active = 1';
  if (search) {
    sql += ' AND (p.name LIKE ? OR p.sku LIKE ? OR p.barcode LIKE ? OR p.category LIKE ?)';
    const q = `%${search}%`;
    params.push(q, q, q, q);
  }
  sql += ' ORDER BY p.name ASC';

  let products = db.prepare(sql).all(...params);
  products = products.map((p) => ({ ...p, low_stock: !!p.track_stock && p.stock <= (p.reorder_level || 0) }));
  if (low_stock === '1' || low_stock === 'true') products = products.filter((p) => p.low_stock);
  res.json({ products });
}));

router.post('/:businessId/products', handle((req, res, db) => {
  const b = req.body;
  const businessId = req.business.id;
  if (!b.name || !String(b.name).trim()) fail(400, 'Product name is required');
  if (num(b.selling_price, -1) < 0) fail(400, 'Selling price is required');
  if (b.sku && db.prepare('SELECT 1 FROM products WHERE business_id = ? AND sku = ?').get(businessId, b.sku)) {
    fail(409, 'A product with this SKU already exists');
  }

  const create = db.transaction(() => {
    const r = db.prepare(`
      INSERT INTO products (business_id, name, sku, barcode, category, unit, cost_price, selling_price, reorder_level, track_stock)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(businessId, String(b.name).trim(), b.sku || null, b.barcode || null, b.category || null,
      b.unit || 'pcs', num(b.cost_price), num(b.selling_price), num(b.reorder_level), b.track_stock === 0 || b.track_stock === false ? 0 : 1);
    const opening = num(b.opening_stock);
    if (opening > 0) {
      const branch = getBranch(db, businessId, b.branch_id);
      changeStock(db, { businessId, productId: r.lastInsertRowid, branchId: branch.id, delta: opening, type: 'opening', unitCost: num(b.cost_price), note: 'Opening stock' });
    }
    return r.lastInsertRowid;
  });
  const id = create();
  res.status(201).json({ success: true, product: db.prepare('SELECT * FROM products WHERE id = ?').get(id) });
}));

router.put('/:businessId/products/:id', handle((req, res, db) => {
  const product = ownedRow(db, 'products', req.params.id, req.business.id, 'Product');
  const b = req.body;
  if (b.sku && b.sku !== product.sku && db.prepare('SELECT 1 FROM products WHERE business_id = ? AND sku = ? AND id != ?').get(req.business.id, b.sku, product.id)) {
    fail(409, 'A product with this SKU already exists');
  }
  db.prepare(`
    UPDATE products SET name = COALESCE(?, name), sku = COALESCE(?, sku), barcode = COALESCE(?, barcode),
      category = COALESCE(?, category), unit = COALESCE(?, unit), cost_price = COALESCE(?, cost_price),
      selling_price = COALESCE(?, selling_price), reorder_level = COALESCE(?, reorder_level),
      track_stock = COALESCE(?, track_stock), is_active = COALESCE(?, is_active), updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(b.name ?? null, b.sku ?? null, b.barcode ?? null, b.category ?? null, b.unit ?? null,
    b.cost_price === undefined ? null : num(b.cost_price), b.selling_price === undefined ? null : num(b.selling_price),
    b.reorder_level === undefined ? null : num(b.reorder_level),
    b.track_stock === undefined ? null : (b.track_stock ? 1 : 0), b.is_active ?? null, product.id);
  res.json({ success: true, product: db.prepare('SELECT * FROM products WHERE id = ?').get(product.id) });
}));

router.delete('/:businessId/products/:id', handle((req, res, db) => {
  const product = ownedRow(db, 'products', req.params.id, req.business.id, 'Product');
  const used = db.prepare('SELECT 1 FROM sale_items WHERE product_id = ? LIMIT 1').get(product.id);
  if (used) {
    db.prepare('UPDATE products SET is_active = 0 WHERE id = ?').run(product.id);
    return res.json({ success: true, deactivated: true, message: 'Product has sales history, so it was hidden instead of deleted' });
  }
  db.prepare('DELETE FROM products WHERE id = ?').run(product.id);
  res.json({ success: true });
}));

// Stock adjustment: send either `quantity` (a +/- change) or `new_quantity` (a count).
router.post('/:businessId/stock/adjust', handle((req, res, db) => {
  const { product_id, branch_id, quantity, new_quantity, note } = req.body;
  const businessId = req.business.id;
  const product = ownedRow(db, 'products', product_id, businessId, 'Product');
  const branch = getBranch(db, businessId, branch_id);
  const current = stockAt(db, product.id, branch.id);

  let delta;
  if (new_quantity !== undefined && new_quantity !== '' && new_quantity !== null) {
    if (num(new_quantity, -1) < 0) fail(400, 'Counted quantity cannot be negative');
    delta = num(new_quantity) - current;
  } else {
    delta = num(quantity);
  }
  if (!delta) fail(400, 'No change in stock to record');
  if (current + delta < 0) fail(400, `Stock cannot go below zero (currently ${current})`);

  db.transaction(() => {
    changeStock(db, { businessId, productId: product.id, branchId: branch.id, delta, type: 'adjustment', note: note || 'Manual adjustment' });
  })();
  res.json({ success: true, stock: stockAt(db, product.id, branch.id) });
}));

router.post('/:businessId/stock/transfer', handle((req, res, db) => {
  const { product_id, from_branch_id, to_branch_id, quantity, note } = req.body;
  const businessId = req.business.id;
  const product = ownedRow(db, 'products', product_id, businessId, 'Product');
  const from = getBranch(db, businessId, from_branch_id);
  const to = getBranch(db, businessId, to_branch_id);
  const qty = num(quantity);
  if (from.id === to.id) fail(400, 'Choose two different branches');
  if (qty <= 0) fail(400, 'Quantity must be greater than zero');
  if (stockAt(db, product.id, from.id) < qty) fail(400, `${from.name} only has ${stockAt(db, product.id, from.id)} in stock`);

  db.transaction(() => {
    changeStock(db, { businessId, productId: product.id, branchId: from.id, delta: -qty, type: 'transfer_out', note: note || `Transfer to ${to.name}` });
    changeStock(db, { businessId, productId: product.id, branchId: to.id, delta: qty, type: 'transfer_in', note: note || `Transfer from ${from.name}` });
  })();
  res.json({ success: true });
}));

router.get('/:businessId/stock/movements', handle((req, res, db) => {
  const { product_id, branch_id } = req.query;
  let sql = `SELECT sm.*, p.name AS product_name, br.name AS branch_name FROM stock_movements sm
    JOIN products p ON p.id = sm.product_id JOIN branches br ON br.id = sm.branch_id WHERE sm.business_id = ?`;
  const params = [req.business.id];
  if (product_id) { sql += ' AND sm.product_id = ?'; params.push(product_id); }
  if (branch_id) { sql += ' AND sm.branch_id = ?'; params.push(branch_id); }
  sql += ' ORDER BY sm.id DESC LIMIT 200';
  res.json({ movements: db.prepare(sql).all(...params) });
}));

// ============================================
// CUSTOMERS
// ============================================

const CUSTOMER_SELECT = `
  SELECT c.*,
    (SELECT COALESCE(SUM(total - amount_paid), 0) FROM sales s WHERE s.customer_id = c.id AND s.status = 'completed') AS balance,
    (SELECT COALESCE(SUM(total), 0) FROM sales s WHERE s.customer_id = c.id AND s.status = 'completed') AS total_spent,
    (SELECT COUNT(*) FROM sales s WHERE s.customer_id = c.id AND s.status = 'completed') AS sales_count
  FROM customers c`;

router.get('/:businessId/customers', handle((req, res, db) => {
  const { search } = req.query;
  let sql = `${CUSTOMER_SELECT} WHERE c.business_id = ? AND c.is_active = 1`;
  const params = [req.business.id];
  if (search) { sql += ' AND (c.name LIKE ? OR c.phone LIKE ?)'; params.push(`%${search}%`, `%${search}%`); }
  sql += ' ORDER BY c.name ASC';
  let customers = db.prepare(sql).all(...params);
  // Employees can pick a customer but never see balances or credit limits
  if (req.staff) customers = customers.map((c) => ({ id: c.id, name: c.name, phone: c.phone }));
  res.json({ customers });
}));

router.get('/:businessId/customers/:id', handle((req, res, db) => {
  ownedRow(db, 'customers', req.params.id, req.business.id, 'Customer');
  const customer = db.prepare(`${CUSTOMER_SELECT} WHERE c.id = ?`).get(req.params.id);
  const sales = db.prepare("SELECT id, receipt_no, total, amount_paid, created_at FROM sales WHERE customer_id = ? AND status = 'completed' ORDER BY id DESC LIMIT 50").all(customer.id);
  const payments = db.prepare("SELECT * FROM pos_payments WHERE customer_id = ? AND kind = 'customer_payment' ORDER BY id DESC LIMIT 50").all(customer.id);
  res.json({ customer, sales, payments });
}));

router.post('/:businessId/customers', handle((req, res, db) => {
  const { name, phone, email, address, credit_limit, notes } = req.body;
  if (!name || !String(name).trim()) fail(400, 'Customer name is required');
  const r = db.prepare('INSERT INTO customers (business_id, name, phone, email, address, credit_limit, notes) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(req.business.id, String(name).trim(), phone || null, email || null, address || null, num(credit_limit), notes || null);
  const created = db.prepare(`${CUSTOMER_SELECT} WHERE c.id = ?`).get(r.lastInsertRowid);
  res.status(201).json({ success: true, customer: req.staff ? { id: created.id, name: created.name, phone: created.phone } : created });
}));

router.put('/:businessId/customers/:id', handle((req, res, db) => {
  const c = ownedRow(db, 'customers', req.params.id, req.business.id, 'Customer');
  const b = req.body;
  db.prepare(`UPDATE customers SET name = COALESCE(?, name), phone = COALESCE(?, phone), email = COALESCE(?, email),
    address = COALESCE(?, address), credit_limit = COALESCE(?, credit_limit), notes = COALESCE(?, notes) WHERE id = ?`)
    .run(b.name ?? null, b.phone ?? null, b.email ?? null, b.address ?? null,
      b.credit_limit === undefined ? null : num(b.credit_limit), b.notes ?? null, c.id);
  res.json({ success: true, customer: db.prepare(`${CUSTOMER_SELECT} WHERE c.id = ?`).get(c.id) });
}));

router.delete('/:businessId/customers/:id', handle((req, res, db) => {
  const c = ownedRow(db, 'customers', req.params.id, req.business.id, 'Customer');
  const owed = db.prepare("SELECT COALESCE(SUM(total - amount_paid), 0) AS b FROM sales WHERE customer_id = ? AND status = 'completed'").get(c.id).b;
  if (owed > 0.009) fail(400, `This customer still owes KSh ${round2(owed).toLocaleString()}. Settle the balance first.`);
  const used = db.prepare('SELECT 1 FROM sales WHERE customer_id = ? LIMIT 1').get(c.id);
  if (used) {
    db.prepare('UPDATE customers SET is_active = 0 WHERE id = ?').run(c.id);
    return res.json({ success: true, deactivated: true });
  }
  db.prepare('DELETE FROM customers WHERE id = ?').run(c.id);
  res.json({ success: true });
}));

// ============================================
// SUPPLIERS + PURCHASES (stock in)
// ============================================

const SUPPLIER_SELECT = `
  SELECT s.*,
    (SELECT COALESCE(SUM(total - amount_paid), 0) FROM purchases p WHERE p.supplier_id = s.id) AS balance,
    (SELECT COALESCE(SUM(total), 0) FROM purchases p WHERE p.supplier_id = s.id) AS total_purchased,
    (SELECT COUNT(*) FROM purchases p WHERE p.supplier_id = s.id) AS purchase_count
  FROM suppliers s`;

router.get('/:businessId/suppliers', handle((req, res, db) => {
  res.json({ suppliers: db.prepare(`${SUPPLIER_SELECT} WHERE s.business_id = ? AND s.is_active = 1 ORDER BY s.name ASC`).all(req.business.id) });
}));

router.post('/:businessId/suppliers', handle((req, res, db) => {
  const { name, phone, email, address, notes } = req.body;
  if (!name || !String(name).trim()) fail(400, 'Supplier name is required');
  const r = db.prepare('INSERT INTO suppliers (business_id, name, phone, email, address, notes) VALUES (?, ?, ?, ?, ?, ?)')
    .run(req.business.id, String(name).trim(), phone || null, email || null, address || null, notes || null);
  res.status(201).json({ success: true, supplier: db.prepare(`${SUPPLIER_SELECT} WHERE s.id = ?`).get(r.lastInsertRowid) });
}));

router.put('/:businessId/suppliers/:id', handle((req, res, db) => {
  const s = ownedRow(db, 'suppliers', req.params.id, req.business.id, 'Supplier');
  const b = req.body;
  db.prepare(`UPDATE suppliers SET name = COALESCE(?, name), phone = COALESCE(?, phone), email = COALESCE(?, email),
    address = COALESCE(?, address), notes = COALESCE(?, notes) WHERE id = ?`)
    .run(b.name ?? null, b.phone ?? null, b.email ?? null, b.address ?? null, b.notes ?? null, s.id);
  res.json({ success: true, supplier: db.prepare(`${SUPPLIER_SELECT} WHERE s.id = ?`).get(s.id) });
}));

router.delete('/:businessId/suppliers/:id', handle((req, res, db) => {
  const s = ownedRow(db, 'suppliers', req.params.id, req.business.id, 'Supplier');
  const owed = db.prepare('SELECT COALESCE(SUM(total - amount_paid), 0) AS b FROM purchases WHERE supplier_id = ?').get(s.id).b;
  if (owed > 0.009) fail(400, `You still owe this supplier KSh ${round2(owed).toLocaleString()}. Settle the balance first.`);
  const used = db.prepare('SELECT 1 FROM purchases WHERE supplier_id = ? LIMIT 1').get(s.id);
  if (used) {
    db.prepare('UPDATE suppliers SET is_active = 0 WHERE id = ?').run(s.id);
    return res.json({ success: true, deactivated: true });
  }
  db.prepare('DELETE FROM suppliers WHERE id = ?').run(s.id);
  res.json({ success: true });
}));

router.get('/:businessId/purchases', handle((req, res, db) => {
  const { supplier_id } = req.query;
  let sql = `SELECT pu.*, s.name AS supplier_name, br.name AS branch_name FROM purchases pu
    LEFT JOIN suppliers s ON s.id = pu.supplier_id JOIN branches br ON br.id = pu.branch_id WHERE pu.business_id = ?`;
  const params = [req.business.id];
  if (supplier_id) { sql += ' AND pu.supplier_id = ?'; params.push(supplier_id); }
  sql += ' ORDER BY pu.id DESC LIMIT 100';
  const purchases = db.prepare(sql).all(...params);
  const itemStmt = db.prepare('SELECT pi.*, p.name AS product_name FROM purchase_items pi JOIN products p ON p.id = pi.product_id WHERE pi.purchase_id = ?');
  res.json({ purchases: purchases.map((p) => ({ ...p, items: itemStmt.all(p.id) })) });
}));

// Receive stock from a supplier. Raises stock at the branch and updates each product's cost price.
router.post('/:businessId/purchases', handle((req, res, db) => {
  const { supplier_id, branch_id, items, amount_paid, method, reference, notes } = req.body;
  const businessId = req.business.id;
  if (!Array.isArray(items) || items.length === 0) fail(400, 'Add at least one item');
  if (supplier_id) ownedRow(db, 'suppliers', supplier_id, businessId, 'Supplier');
  const branch = getBranch(db, businessId, branch_id);

  const lines = items.map((it) => {
    const product = ownedRow(db, 'products', it.product_id, businessId, 'Product');
    const quantity = num(it.quantity);
    const unitCost = num(it.unit_cost, product.cost_price);
    if (quantity <= 0) fail(400, `Enter a quantity for ${product.name}`);
    if (unitCost < 0) fail(400, `Unit cost for ${product.name} is invalid`);
    return { product, quantity, unitCost, lineTotal: round2(quantity * unitCost) };
  });
  const total = round2(lines.reduce((s, l) => s + l.lineTotal, 0));
  const paid = Math.min(round2(num(amount_paid)), total);
  if (paid > 0 && !supplier_id && paid < total) fail(400, 'Choose a supplier to buy on credit');

  const id = db.transaction(() => {
    const r = db.prepare(`INSERT INTO purchases (business_id, branch_id, supplier_id, reference, total, amount_paid, notes)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(businessId, branch.id, supplier_id || null, reference || null, total, paid, notes || null);
    const purchaseId = r.lastInsertRowid;
    for (const l of lines) {
      db.prepare('INSERT INTO purchase_items (purchase_id, product_id, quantity, unit_cost, line_total) VALUES (?, ?, ?, ?, ?)')
        .run(purchaseId, l.product.id, l.quantity, l.unitCost, l.lineTotal);
      changeStock(db, { businessId, productId: l.product.id, branchId: branch.id, delta: l.quantity, type: 'purchase', unitCost: l.unitCost, refType: 'purchase', refId: purchaseId });
      db.prepare('UPDATE products SET cost_price = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(l.unitCost, l.product.id);
    }
    if (paid > 0) {
      recordPayment(db, { business_id: businessId, branch_id: branch.id, kind: 'supplier_payment', direction: 'out',
        method: cleanMethod(method), amount: paid, reference: reference || null, purchase_id: purchaseId, supplier_id: supplier_id || null });
    }
    return purchaseId;
  })();
  res.status(201).json({ success: true, purchase_id: id, total, amount_paid: paid, balance: round2(total - paid) });
}));

// ============================================
// EMPLOYEES
// ============================================

const EMPLOYEE_SELECT = `
  SELECT e.*, br.name AS branch_name,
    (SELECT COUNT(*) FROM sales s WHERE s.employee_id = e.id AND s.status = 'completed') AS sales_count,
    (SELECT COALESCE(SUM(total), 0) FROM sales s WHERE s.employee_id = e.id AND s.status = 'completed') AS sales_total,
    (SELECT COALESCE(SUM(amount), 0) FROM pos_payments pp WHERE pp.employee_id = e.id AND pp.kind = 'salary') AS total_paid
  FROM employees e LEFT JOIN branches br ON br.id = e.branch_id`;

router.get('/:businessId/employees', handle((req, res, db) => {
  const includeInactive = req.query.include_inactive ? '' : ' AND e.is_active = 1';
  res.json({ employees: db.prepare(`${EMPLOYEE_SELECT} WHERE e.business_id = ?${includeInactive} ORDER BY e.name ASC`).all(req.business.id) });
}));

router.post('/:businessId/employees', handle((req, res, db) => {
  const b = req.body;
  if (!b.name || !String(b.name).trim()) fail(400, 'Employee name is required');
  if (b.branch_id) getBranch(db, req.business.id, b.branch_id);
  const r = db.prepare(`INSERT INTO employees (business_id, branch_id, name, phone, role, pay_type, pay_amount, hired_date, notes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(req.business.id, b.branch_id || null, String(b.name).trim(), b.phone || null,
    b.role || 'cashier', b.pay_type || 'monthly', num(b.pay_amount), b.hired_date || null, b.notes || null);
  res.status(201).json({ success: true, employee: db.prepare(`${EMPLOYEE_SELECT} WHERE e.id = ?`).get(r.lastInsertRowid) });
}));

router.put('/:businessId/employees/:id', handle((req, res, db) => {
  const e = ownedRow(db, 'employees', req.params.id, req.business.id, 'Employee');
  const b = req.body;
  if (b.branch_id) getBranch(db, req.business.id, b.branch_id);
  db.prepare(`UPDATE employees SET name = COALESCE(?, name), phone = COALESCE(?, phone), role = COALESCE(?, role),
    branch_id = COALESCE(?, branch_id), pay_type = COALESCE(?, pay_type), pay_amount = COALESCE(?, pay_amount),
    hired_date = COALESCE(?, hired_date), is_active = COALESCE(?, is_active), notes = COALESCE(?, notes) WHERE id = ?`)
    .run(b.name ?? null, b.phone ?? null, b.role ?? null, b.branch_id || null, b.pay_type ?? null,
      b.pay_amount === undefined ? null : num(b.pay_amount), b.hired_date ?? null, b.is_active ?? null, b.notes ?? null, e.id);
  res.json({ success: true, employee: db.prepare(`${EMPLOYEE_SELECT} WHERE e.id = ?`).get(e.id) });
}));

router.delete('/:businessId/employees/:id', handle((req, res, db) => {
  const e = ownedRow(db, 'employees', req.params.id, req.business.id, 'Employee');
  const used = db.prepare('SELECT 1 FROM sales WHERE employee_id = ? UNION SELECT 1 FROM pos_payments WHERE employee_id = ? LIMIT 1').get(e.id, e.id);
  if (used) {
    db.prepare('UPDATE employees SET is_active = 0 WHERE id = ?').run(e.id);
    return res.json({ success: true, deactivated: true });
  }
  db.prepare('DELETE FROM employees WHERE id = ?').run(e.id);
  res.json({ success: true });
}));

router.post('/:businessId/employees/:id/pay', handle((req, res, db) => {
  const e = ownedRow(db, 'employees', req.params.id, req.business.id, 'Employee');
  const amount = round2(num(req.body.amount));
  if (amount <= 0) fail(400, 'Enter an amount greater than zero');
  recordPayment(db, { business_id: req.business.id, branch_id: e.branch_id, kind: 'salary', direction: 'out',
    method: cleanMethod(req.body.method), amount, reference: req.body.reference || null, employee_id: e.id,
    note: req.body.note || `${e.pay_type} pay` });
  res.status(201).json({ success: true });
}));

// ============================================
// SALES / CHECKOUT
// ============================================

router.post('/:businessId/sales', handle((req, res, db) => {
  const b = req.body;
  const businessId = req.business.id;
  const branch = getBranch(db, businessId, b.branch_id);
  if (!Array.isArray(b.items) || b.items.length === 0) fail(400, 'The cart is empty');

  let customer = null;
  if (b.customer_id) customer = ownedRow(db, 'customers', b.customer_id, businessId, 'Customer');

  // Employee accounts: the sale is always credited to them, and prices/discounts follow the owner's policy
  const staff = req.staff || null;
  const flexible = !staff || staff.can_discount;
  if (staff) b.employee_id = staff.employee_id || undefined;
  if (b.employee_id) ownedRow(db, 'employees', b.employee_id, businessId, 'Employee');
  if (!flexible) b.discount = 0;

  // Build lines
  const lines = b.items.map((it) => {
    const quantity = num(it.quantity);
    if (quantity <= 0) fail(400, 'Every item needs a quantity greater than zero');
    if (it.product_id) {
      const p = ownedRow(db, 'products', it.product_id, businessId, 'Product');
      if (!p.is_active) fail(400, `${p.name} is no longer on sale`);
      const unitPrice = flexible ? num(it.unit_price, p.selling_price) : p.selling_price;
      if (unitPrice < 0) fail(400, `Price for ${p.name} is invalid`);
      return { product: p, name: p.name, quantity, unitPrice, unitCost: p.cost_price || 0 };
    }
    if (!flexible) fail(400, 'Employees can only sell items that are in inventory. Ask the owner to add this item.');
    if (!it.name || it.unit_price === undefined) fail(400, 'Custom items need a name and a price');
    return { product: null, name: String(it.name), quantity, unitPrice: num(it.unit_price), unitCost: num(it.unit_cost) };
  });

  const subtotal = round2(lines.reduce((s, l) => s + l.quantity * l.unitPrice, 0));
  const discount = Math.min(round2(num(b.discount)), subtotal);
  const taxable = subtotal - discount;
  const tax = round2(taxable * (num(b.tax_percent) / 100));
  const total = round2(taxable + tax);

  const method = cleanMethod(b.payment_method === 'credit' ? 'other' : b.payment_method);
  let paid = b.payment_method === 'credit' ? 0 : (b.amount_paid === undefined || b.amount_paid === '' ? total : round2(num(b.amount_paid)));
  paid = Math.min(Math.max(paid, 0), total);
  const owed = round2(total - paid);
  if (owed > 0) {
    if (!customer) fail(400, 'Select a customer to sell on credit or part payment');
    if (customer.credit_limit > 0) {
      const existing = db.prepare("SELECT COALESCE(SUM(total - amount_paid), 0) AS b FROM sales WHERE customer_id = ? AND status = 'completed'").get(customer.id).b;
      if (existing + owed > customer.credit_limit + 0.009) {
        fail(400, `This sale would take ${customer.name} over their credit limit of KSh ${customer.credit_limit.toLocaleString()}`);
      }
    }
  }

  const saleId = db.transaction(() => {
    // Stock check, aggregated per product
    const need = new Map();
    for (const l of lines) {
      if (l.product && l.product.track_stock) {
        const prev = need.get(l.product.id);
        need.set(l.product.id, { p: l.product, qty: (prev ? prev.qty : 0) + l.quantity });
      }
    }
    for (const { p, qty } of need.values()) {
      const have = stockAt(db, p.id, branch.id);
      if (have < qty) fail(400, `Not enough ${p.name} at ${branch.name}: ${have} in stock, ${qty} requested`);
    }

    const seq = db.prepare('SELECT COUNT(*) AS c FROM sales WHERE business_id = ?').get(businessId).c + 1;
    const receiptNo = `R${String(seq).padStart(5, '0')}`;
    const r = db.prepare(`
      INSERT INTO sales (business_id, branch_id, receipt_no, customer_id, employee_id, subtotal, discount, tax, total, amount_paid, payment_method, payment_reference, notes, recorded_by_staff_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(businessId, branch.id, receiptNo, customer?.id || null, b.employee_id || null, subtotal, discount, tax, total, paid,
      b.payment_method === 'credit' ? 'credit' : method, b.payment_reference || null, b.notes || null, staff ? staff.id : null);
    const id = r.lastInsertRowid;

    for (const l of lines) {
      db.prepare('INSERT INTO sale_items (sale_id, product_id, name, quantity, unit_price, unit_cost, line_total) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(id, l.product?.id || null, l.name, l.quantity, l.unitPrice, l.unitCost, round2(l.quantity * l.unitPrice));
      if (l.product && l.product.track_stock) {
        changeStock(db, { businessId, productId: l.product.id, branchId: branch.id, delta: -l.quantity, type: 'sale', unitCost: l.unitCost, refType: 'sale', refId: id });
      }
    }
    if (paid > 0) {
      recordPayment(db, { business_id: businessId, branch_id: branch.id, kind: 'sale', direction: 'in', method, amount: paid,
        reference: b.payment_reference || null, sale_id: id, customer_id: customer?.id || null });
    }
    return id;
  })();

  const sale = loadSale(db, saleId);
  if (staff) {
    logStaffActivity(db, {
      business_id: businessId, staff_id: staff.id, staff_name: staff.name, action: 'sale', ref_type: 'sale', ref_id: Number(saleId),
      summary: `Sale ${sale.receipt_no}: ${lines.length} item${lines.length === 1 ? '' : 's'}, ${b.payment_method === 'credit' ? 'on credit' : method}${owed > 0 ? `, KSh ${owed} owed` : ''}`,
      amount: total,
    });
  }
  const tendered = b.payment_method === 'credit' || b.amount_paid === undefined || b.amount_paid === '' ? total : num(b.amount_paid);
  sale.change = round2(Math.max(0, tendered - total));
  res.status(201).json({ success: true, sale });
}));

function loadSale(db, id) {
  const sale = db.prepare(`
    SELECT s.*, br.name AS branch_name, c.name AS customer_name, c.phone AS customer_phone, e.name AS employee_name,
      sa.display_name AS recorded_by
    FROM sales s JOIN branches br ON br.id = s.branch_id
    LEFT JOIN customers c ON c.id = s.customer_id LEFT JOIN employees e ON e.id = s.employee_id
    LEFT JOIN staff_accounts sa ON sa.id = s.recorded_by_staff_id WHERE s.id = ?
  `).get(id);
  if (!sale) return null;
  sale.balance = round2(sale.total - sale.amount_paid);
  sale.items = db.prepare('SELECT * FROM sale_items WHERE sale_id = ?').all(id);
  return sale;
}

router.get('/:businessId/sales', handle((req, res, db) => {
  const { branch_id, customer_id, employee_id, startDate, endDate, status } = req.query;
  const limit = Math.min(parseInt(req.query.limit || '50', 10) || 50, 200);
  // An employee only ever sees their own sales; the owner can filter by account with ?staff_id=
  const staffId = req.staff ? req.staff.id : req.query.staff_id;
  let sql = `SELECT s.*, br.name AS branch_name, c.name AS customer_name, e.name AS employee_name, sa.display_name AS recorded_by,
      (SELECT COUNT(*) FROM sale_items si WHERE si.sale_id = s.id) AS item_count
    FROM sales s JOIN branches br ON br.id = s.branch_id
    LEFT JOIN customers c ON c.id = s.customer_id LEFT JOIN employees e ON e.id = s.employee_id
    LEFT JOIN staff_accounts sa ON sa.id = s.recorded_by_staff_id WHERE s.business_id = ?`;
  const params = [req.business.id];
  if (staffId) { sql += ' AND s.recorded_by_staff_id = ?'; params.push(staffId); }
  if (branch_id) { sql += ' AND s.branch_id = ?'; params.push(branch_id); }
  if (customer_id) { sql += ' AND s.customer_id = ?'; params.push(customer_id); }
  if (employee_id) { sql += ' AND s.employee_id = ?'; params.push(employee_id); }
  if (status) { sql += ' AND s.status = ?'; params.push(status); }
  if (startDate) { sql += ` AND date(s.created_at, ${LOCAL}) >= ?`; params.push(startDate); }
  if (endDate) { sql += ` AND date(s.created_at, ${LOCAL}) <= ?`; params.push(endDate); }
  sql += ' ORDER BY s.id DESC LIMIT ?';
  params.push(limit);
  res.json({ sales: db.prepare(sql).all(...params) });
}));

router.get('/:businessId/sales/:id', handle((req, res, db) => {
  const own = ownedRow(db, 'sales', req.params.id, req.business.id, 'Sale');
  if (req.staff && own.recorded_by_staff_id !== req.staff.id) fail(404, 'Sale not found');
  res.json({ sale: loadSale(db, req.params.id) });
}));

router.post('/:businessId/sales/:id/void', handle((req, res, db) => {
  const sale = ownedRow(db, 'sales', req.params.id, req.business.id, 'Sale');
  if (sale.status === 'voided') fail(400, 'This sale was already voided');
  db.transaction(() => {
    const items = db.prepare('SELECT si.*, p.track_stock FROM sale_items si LEFT JOIN products p ON p.id = si.product_id WHERE si.sale_id = ?').all(sale.id);
    for (const it of items) {
      if (it.product_id && it.track_stock) {
        changeStock(db, { businessId: sale.business_id, productId: it.product_id, branchId: sale.branch_id, delta: it.quantity, type: 'void', unitCost: it.unit_cost, refType: 'sale', refId: sale.id, note: `Void ${sale.receipt_no}` });
      }
    }
    db.prepare("UPDATE sales SET status = 'voided', notes = COALESCE(notes || ' | ', '') || ? WHERE id = ?")
      .run(`Voided: ${req.body.reason || 'no reason given'}`, sale.id);
    if (sale.amount_paid > 0) {
      recordPayment(db, { business_id: sale.business_id, branch_id: sale.branch_id, kind: 'refund', direction: 'out',
        method: cleanMethod(sale.payment_method), amount: sale.amount_paid, sale_id: sale.id, customer_id: sale.customer_id,
        note: `Refund for ${sale.receipt_no}` });
    }
  })();
  res.json({ success: true, sale: loadSale(db, sale.id) });
}));

// ============================================
// PAYMENTS LEDGER
// ============================================

router.get('/:businessId/payments', handle((req, res, db) => {
  const { kind, method, startDate, endDate, branch_id } = req.query;
  const limit = Math.min(parseInt(req.query.limit || '100', 10) || 100, 500);
  let sql = `SELECT pp.*, c.name AS customer_name, s.name AS supplier_name, e.name AS employee_name, sa.receipt_no
    FROM pos_payments pp LEFT JOIN customers c ON c.id = pp.customer_id LEFT JOIN suppliers s ON s.id = pp.supplier_id
    LEFT JOIN employees e ON e.id = pp.employee_id LEFT JOIN sales sa ON sa.id = pp.sale_id WHERE pp.business_id = ?`;
  const params = [req.business.id];
  if (kind) { sql += ' AND pp.kind = ?'; params.push(kind); }
  if (method) { sql += ' AND pp.method = ?'; params.push(method); }
  if (branch_id) { sql += ' AND pp.branch_id = ?'; params.push(branch_id); }
  if (startDate) { sql += ` AND date(pp.created_at, ${LOCAL}) >= ?`; params.push(startDate); }
  if (endDate) { sql += ` AND date(pp.created_at, ${LOCAL}) <= ?`; params.push(endDate); }
  sql += ' ORDER BY pp.id DESC LIMIT ?';
  params.push(limit);
  const payments = db.prepare(sql).all(...params);

  const totals = db.prepare(`
    SELECT method, direction, COALESCE(SUM(amount), 0) AS total FROM pos_payments
    WHERE business_id = ? ${startDate ? `AND date(created_at, ${LOCAL}) >= ?` : ''} ${endDate ? `AND date(created_at, ${LOCAL}) <= ?` : ''}
    GROUP BY method, direction
  `).all(...[req.business.id, startDate, endDate].filter(Boolean));
  res.json({ payments, totals });
}));

// Settle a customer's or supplier's outstanding balance, oldest invoice first.
router.post('/:businessId/payments', handle((req, res, db) => {
  const { kind, customer_id, supplier_id, amount, method, reference, note } = req.body;
  const businessId = req.business.id;
  const value = round2(num(amount));
  if (value <= 0) fail(400, 'Enter an amount greater than zero');
  const payMethod = cleanMethod(method);

  if (kind === 'customer_payment') {
    const customer = ownedRow(db, 'customers', customer_id, businessId, 'Customer');
    db.transaction(() => {
      const open = db.prepare("SELECT id, total, amount_paid FROM sales WHERE customer_id = ? AND status = 'completed' AND total - amount_paid > 0.009 ORDER BY id ASC").all(customer.id);
      const owed = round2(open.reduce((s, r) => s + (r.total - r.amount_paid), 0));
      if (value > owed + 0.009) fail(400, `${customer.name} only owes KSh ${owed.toLocaleString()}`);
      let left = value;
      for (const s of open) {
        if (left <= 0) break;
        const apply = Math.min(left, round2(s.total - s.amount_paid));
        db.prepare('UPDATE sales SET amount_paid = amount_paid + ? WHERE id = ?').run(apply, s.id);
        left = round2(left - apply);
      }
      recordPayment(db, { business_id: businessId, kind: 'customer_payment', direction: 'in', method: payMethod, amount: value,
        reference: reference || null, customer_id: customer.id, note: note || 'Debt payment' });
    })();
    return res.status(201).json({ success: true });
  }

  if (kind === 'supplier_payment') {
    const supplier = ownedRow(db, 'suppliers', supplier_id, businessId, 'Supplier');
    db.transaction(() => {
      const open = db.prepare('SELECT id, total, amount_paid FROM purchases WHERE supplier_id = ? AND total - amount_paid > 0.009 ORDER BY id ASC').all(supplier.id);
      const owed = round2(open.reduce((s, r) => s + (r.total - r.amount_paid), 0));
      if (value > owed + 0.009) fail(400, `You only owe ${supplier.name} KSh ${owed.toLocaleString()}`);
      let left = value;
      for (const p of open) {
        if (left <= 0) break;
        const apply = Math.min(left, round2(p.total - p.amount_paid));
        db.prepare('UPDATE purchases SET amount_paid = amount_paid + ? WHERE id = ?').run(apply, p.id);
        left = round2(left - apply);
      }
      recordPayment(db, { business_id: businessId, kind: 'supplier_payment', direction: 'out', method: payMethod, amount: value,
        reference: reference || null, supplier_id: supplier.id, note: note || 'Supplier payment' });
    })();
    return res.status(201).json({ success: true });
  }

  fail(400, "kind must be 'customer_payment' or 'supplier_payment' (pay staff from the Employees tab)");
}));

// ============================================
// REPORTS
// ============================================

router.get('/:businessId/reports', handle((req, res, db) => {
  const businessId = req.business.id;
  const period = req.query.period || 'month';
  const start = req.query.startDate || periodStart(period);
  const end = req.query.endDate || localToday();
  const branchId = req.query.branch_id ? getBranch(db, businessId, req.query.branch_id).id : null;

  const dateSale = `date(s.created_at, ${LOCAL})`;
  const salesWhere = `s.business_id = ? AND s.status = 'completed' AND ${dateSale} >= ? AND ${dateSale} <= ?${branchId ? ' AND s.branch_id = ?' : ''}`;
  const sp = [businessId, start, end, ...(branchId ? [branchId] : [])];

  const sales = db.prepare(`
    SELECT COUNT(*) AS count, COALESCE(SUM(s.subtotal), 0) AS gross, COALESCE(SUM(s.discount), 0) AS discounts,
      COALESCE(SUM(s.tax), 0) AS tax, COALESCE(SUM(s.total), 0) AS revenue
    FROM sales s WHERE ${salesWhere}`).get(...sp);
  const cogs = db.prepare(`
    SELECT COALESCE(SUM(si.quantity * si.unit_cost), 0) AS cogs FROM sale_items si JOIN sales s ON s.id = si.sale_id WHERE ${salesWhere}`).get(...sp).cogs;

  // Business-level entries from the original income/expense ledger and payroll
  const ledger = db.prepare(`
    SELECT
      COALESCE(SUM(CASE WHEN type IN ('income','received','deposit') THEN amount ELSE 0 END), 0) AS other_income,
      COALESCE(SUM(CASE WHEN type IN ('expense','sent','airtime','till','withdraw') THEN amount ELSE 0 END), 0) AS expenses
    FROM business_transactions WHERE business_id = ? AND date(transaction_date) >= ? AND date(transaction_date) <= ?`).get(businessId, start, end);
  const salaries = db.prepare(`
    SELECT COALESCE(SUM(amount), 0) AS total FROM pos_payments
    WHERE business_id = ? AND kind = 'salary' AND date(created_at, ${LOCAL}) >= ? AND date(created_at, ${LOCAL}) <= ?${branchId ? ' AND branch_id = ?' : ''}`)
    .get(businessId, start, end, ...(branchId ? [branchId] : [])).total;

  const grossProfit = round2(sales.revenue - cogs);
  const netProfit = round2(grossProfit + ledger.other_income - ledger.expenses - salaries);

  const byDay = db.prepare(`
    SELECT ${dateSale} AS date, COUNT(*) AS count, COALESCE(SUM(s.total), 0) AS revenue FROM sales s
    WHERE ${salesWhere} GROUP BY date ORDER BY date ASC`).all(...sp);

  const topProducts = db.prepare(`
    SELECT si.name, COALESCE(SUM(si.quantity), 0) AS quantity, COALESCE(SUM(si.line_total), 0) AS revenue,
      COALESCE(SUM(si.line_total - si.quantity * si.unit_cost), 0) AS profit
    FROM sale_items si JOIN sales s ON s.id = si.sale_id WHERE ${salesWhere}
    GROUP BY COALESCE(si.product_id, si.name) ORDER BY revenue DESC LIMIT 10`).all(...sp);

  const byBranch = db.prepare(`
    SELECT br.id, br.name, COUNT(s.id) AS count, COALESCE(SUM(s.total), 0) AS revenue FROM sales s
    JOIN branches br ON br.id = s.branch_id WHERE ${salesWhere} GROUP BY br.id ORDER BY revenue DESC`).all(...sp);

  const byEmployee = db.prepare(`
    SELECT COALESCE(e.name, 'Unassigned') AS name, COUNT(s.id) AS count, COALESCE(SUM(s.total), 0) AS revenue FROM sales s
    LEFT JOIN employees e ON e.id = s.employee_id WHERE ${salesWhere} GROUP BY e.id ORDER BY revenue DESC`).all(...sp);

  const payDate = `date(pp.created_at, ${LOCAL})`;
  const byMethod = db.prepare(`
    SELECT pp.method,
      COALESCE(SUM(CASE WHEN pp.direction = 'in' THEN pp.amount ELSE 0 END), 0) AS money_in,
      COALESCE(SUM(CASE WHEN pp.direction = 'out' THEN pp.amount ELSE 0 END), 0) AS money_out
    FROM pos_payments pp WHERE pp.business_id = ? AND ${payDate} >= ? AND ${payDate} <= ?${branchId ? ' AND pp.branch_id = ?' : ''}
    GROUP BY pp.method`).all(businessId, start, end, ...(branchId ? [branchId] : []));

  const stockRows = db.prepare(`
    SELECT p.id, p.name, p.unit, p.cost_price, p.selling_price, p.reorder_level, p.track_stock,
      COALESCE(${branchId ? 'sl.quantity' : 'SUM(sl.quantity)'}, 0) AS stock
    FROM products p LEFT JOIN stock_levels sl ON sl.product_id = p.id${branchId ? ' AND sl.branch_id = ?' : ''}
    WHERE p.business_id = ? AND p.is_active = 1 AND p.track_stock = 1 GROUP BY p.id`).all(...(branchId ? [branchId] : []), businessId);
  const inventory = {
    product_count: stockRows.length,
    cost_value: round2(stockRows.reduce((s, r) => s + Math.max(r.stock, 0) * r.cost_price, 0)),
    retail_value: round2(stockRows.reduce((s, r) => s + Math.max(r.stock, 0) * r.selling_price, 0)),
    low_stock: stockRows.filter((r) => r.stock <= (r.reorder_level || 0)).sort((a, b) => a.stock - b.stock).slice(0, 15),
  };

  const receivables = db.prepare("SELECT COALESCE(SUM(total - amount_paid), 0) AS t FROM sales WHERE business_id = ? AND status = 'completed'").get(businessId).t;
  const payables = db.prepare('SELECT COALESCE(SUM(total - amount_paid), 0) AS t FROM purchases WHERE business_id = ?').get(businessId).t;

  res.json({
    period, start_date: start, end_date: end, branch_id: branchId,
    summary: {
      sales_count: sales.count,
      gross_sales: round2(sales.gross), discounts: round2(sales.discounts), tax: round2(sales.tax),
      revenue: round2(sales.revenue),
      average_sale: sales.count ? round2(sales.revenue / sales.count) : 0,
      cogs: round2(cogs), gross_profit: grossProfit,
      gross_margin: sales.revenue > 0 ? round2((grossProfit / sales.revenue) * 100) : 0,
      other_income: round2(ledger.other_income), expenses: round2(ledger.expenses), salaries: round2(salaries),
      net_profit: netProfit,
    },
    by_day: byDay, top_products: topProducts, by_branch: byBranch, by_employee: byEmployee, by_method: byMethod,
    inventory, receivables: round2(receivables), payables: round2(payables),
  });
}));

module.exports = router;
