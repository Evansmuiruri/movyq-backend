/**
 * Regression test for report generation (real PDFs, expenditure coverage, access control).
 * Run: npm run test:reports   (uses a throwaway database in the OS temp folder)
 */
const os = require('os');
const path = require('path');
const fs = require('fs');
const assert = require('assert');

const B = path.join(__dirname, '..', '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pesamind-reports-'));
process.env.DB_PATH = path.join(tmpDir, 'test.db');

// The router handlers are called directly further down, so express is replaced by a minimal recorder.
const Module = require('module');
const originalLoad = Module._load;
const expressStub = { Router() { const r = { routes: [] }; for (const m of ['get', 'post', 'put', 'delete']) r[m] = (p, h) => r.routes.push({ method: m, p, h }); return r; } };
Module._load = function (request, ...rest) { return request === 'express' ? expressStub : originalLoad.call(this, request, ...rest); };

const { initializeDatabase, getDb } = require(path.join(B, 'src/db'));
initializeDatabase();
const db = getDb();
const run = (s, ...p) => db.prepare(s).run(...p);

// ---- seed ----
run("INSERT INTO users (id, name, email, password_hash) VALUES (1,'Test','t@x.com','x')");
run("INSERT INTO users (id, name, email, password_hash) VALUES (2,'Other','o@x.com','x')");
run("INSERT INTO businesses (id, user_id, name) VALUES (1,1,'Duka Test')");
run("INSERT INTO businesses (id, user_id, name) VALUES (2,2,'Not Mine')");
run("INSERT INTO branches (business_id, name, is_main) SELECT id,'Main Branch',1 FROM businesses WHERE id=1");
const branch = db.prepare('SELECT id FROM branches WHERE business_id=1').get().id;
run("INSERT INTO products (id, business_id, name, cost_price, selling_price) VALUES (1,1,'Sugar 1kg',150,200)");
run("INSERT INTO products (id, business_id, name, cost_price, selling_price) VALUES (2,1,'Flour 2kg',120,160)");
run("INSERT INTO suppliers (id, business_id, name) VALUES (1,1,'Mwanzo Wholesalers')");
// two purchases, one on credit
run("INSERT INTO purchases (id,business_id,branch_id,supplier_id,reference,total,amount_paid,created_at) VALUES (1,1,?,1,'INV-77',9000,9000,'2026-10-05 08:00:00')", branch);
run("INSERT INTO purchase_items (purchase_id,product_id,quantity,unit_cost,line_total) VALUES (1,1,60,150,9000)");
run("INSERT INTO purchases (id,business_id,branch_id,supplier_id,total,amount_paid,created_at) VALUES (2,1,?,1,6000,2000,'2026-11-10 08:00:00')", branch);
run("INSERT INTO purchase_items (purchase_id,product_id,quantity,unit_cost,line_total) VALUES (2,2,50,120,6000)");
// supplier payment later clears 1000 of the credit: must NOT be counted again
run("INSERT INTO pos_payments (business_id,kind,direction,method,amount,supplier_id,created_at) VALUES (1,'supplier_payment','out','mpesa',1000,1,'2026-11-12 09:00:00')");
run("INSERT INTO employees (id,business_id,name,role) VALUES (1,1,'Wanjiku','cashier')");
run("INSERT INTO pos_payments (business_id,kind,direction,method,amount,employee_id,note,created_at) VALUES (1,'salary','out','cash',15000,1,'monthly pay','2026-10-30 12:00:00')");
run("INSERT INTO pos_payments (business_id,kind,direction,method,amount,employee_id,note,created_at) VALUES (1,'salary','out','mpesa',15000,1,'monthly pay','2026-11-15 12:00:00')");
run("INSERT INTO business_transactions (business_id,type,amount,counterparty,category,description,transaction_date) VALUES (1,'expense',2500,'KPLC','utilities','Electricity tokens','2026-11-02')");
run("INSERT INTO business_transactions (business_id,type,amount,counterparty,transaction_date) VALUES (1,'income',500,'X','2026-11-03')");
run("INSERT INTO sales (id,business_id,branch_id,receipt_no,subtotal,total,amount_paid,status) VALUES (1,1,?,'R1',2000,2000,2000,'completed')", branch);
run("INSERT INTO sale_items (sale_id,product_id,name,quantity,unit_price,unit_cost,line_total) VALUES (1,1,'Sugar 1kg',10,200,150,2000)");

// livestock
run("INSERT INTO animals (id,user_id,tag_id,name,species,purpose) VALUES (1,1,'C1','Daisy','cattle','dairy')");
run("INSERT INTO animals (id,user_id,tag_id,name,species,purpose) VALUES (2,1,'C2','Bella','cattle','dairy')");
run("INSERT INTO animals (id,user_id,tag_id,name,species,purpose,quantity,is_flock) VALUES (3,1,'F1','Layers A','poultry','eggs',200,1)");
run("INSERT INTO animals (id,user_id,tag_id,name,species,purpose) VALUES (4,2,'X9','Theirs','cattle','dairy')");
run("INSERT INTO milk_production (animal_id,date,total_yield) VALUES (1,'2026-11-01',30)");
run("INSERT INTO milk_production (animal_id,date,total_yield) VALUES (2,'2026-11-01',10)");
run("INSERT INTO milk_sales (user_id,sale_date,quantity_liters,price_per_liter,total_revenue) VALUES (1,'2026-11-02',40,60,2400)");
run("INSERT INTO feed_costs (animal_id,feed_type,category,quantity,unit,total_cost,supplier,purchase_date) VALUES (1,'Dairy meal','feed',10,'bags',4000,'Agrovet','2026-11-03')");
run("INSERT INTO feed_costs (animal_id,feed_type,category,total_cost,purchase_date) VALUES (1,'Hay','feed',1000,NULL)");
run("INSERT INTO veterinary_records (animal_id,visit_date,diagnosis,cost,vet_name) VALUES (1,'2026-11-05','Mastitis',1500,'Dr Otieno')");
run("INSERT INTO veterinary_records (animal_id,visit_date,cost) VALUES (1,'2026-09-05',NULL)");
run("INSERT INTO acaricide_records (animal_id,application_date,product_name,quantity,unit,total_cost,application_method) VALUES (1,'2026-11-06','Amitraz',1,'L',800,'spray')");
run("INSERT INTO livestock_sales (user_id,animal_id,product_type,sale_date,quantity,unit,unit_price,total_revenue,buyer_name) VALUES (1,1,'live_animal','2026-11-09',1,'head',20000,20000,'Mzee Kamau')");
run("INSERT INTO livestock_sales (user_id,animal_id,product_type,sale_date,quantity,unit,unit_price,total_revenue) VALUES (1,3,'eggs','2026-11-09',90,'trays',450,40500)");
run("INSERT INTO egg_production (animal_id,date,eggs_collected) VALUES (3,'2026-11-01',150)");
// farm
run("INSERT INTO farms (id,user_id,name) VALUES (1,1,'Shamba')");
run("INSERT INTO farm_seasons (id,farm_id,name,crop_type,start_date) VALUES (1,1,'Long rains 2026','Maize','2026-03-01')");
run("INSERT INTO farm_inputs (season_id,input_type,category,description,quantity,unit,total_cost,supplier,purchase_date) VALUES (1,'fertiliser','input','DAP',10,'bags',18000,'Kenya Seed','2026-03-02')");
run("INSERT INTO farm_labour (season_id,worker_name,task_type,days_worked,daily_wage,total_wage,work_date) VALUES (1,'Otieno','weeding',4,500,2000,'2026-04-01')");
run("INSERT INTO farm_outputs (season_id,output_type,category,quantity,total_value) VALUES (1,'maize','harvest',50,60000)");

const { buildProfitLoss, buildExpenditure } = require(path.join(B, 'src/utils/reportData'));
const { renderReport } = require(path.join(B, 'src/utils/pdf'));
const out = path.join(tmpDir, 'pdf'); fs.mkdirSync(out, { recursive: true });
const write = (name, built) => fs.writeFileSync(`${out}/${name}.pdf`, renderReport(built.spec));

// ---- business expenditure ----
let b = buildExpenditure(db, 1, 'business', 1, {});
const kv = (built, label) => built.spec.blocks.filter(x => x.type === 'kv').flatMap(x => x.rows).find(r => r.label.startsWith(label)).value;
assert.strictEqual(kv(b, 'Stock purchases'), 'KES 15,000.00');
assert.strictEqual(kv(b, 'Salaries paid'), 'KES 30,000.00');
assert.strictEqual(kv(b, 'Expenses and M-Pesa'), 'KES 2,500.00');
assert.strictEqual(kv(b, 'Total expenditure'), 'KES 47,500.00');          // 2500 + 15000 + 30000, supplier_payment not double counted
assert.strictEqual(kv(b, 'Of the stock purchases'), 'KES 4,000.00');       // 6000 total - 2000 paid at purchase
assert.strictEqual(b.record_count, 5);
write('business_expenditure', b);
// date range: November only
b = buildExpenditure(db, 1, 'business', 1, { start_date: '2026-11-01', end_date: '2026-11-30' });
assert.strictEqual(kv(b, 'Stock purchases'), 'KES 6,000.00');
assert.strictEqual(kv(b, 'Salaries paid'), 'KES 15,000.00');
assert.strictEqual(kv(b, 'Total expenditure'), 'KES 23,500.00');
write('business_expenditure_nov', b);
// empty range
b = buildExpenditure(db, 1, 'business', 1, { start_date: '2020-01-01', end_date: '2020-01-31' });
assert.strictEqual(kv(b, 'Total expenditure'), 'KES 0.00'); write('business_expenditure_empty', b);

// ---- livestock expenditure ----
let l = buildExpenditure(db, 1, 'dairy', 1, {});
assert.strictEqual(kv(l, 'Feed'), 'KES 5,000.00');
assert.strictEqual(kv(l, 'Veterinary'), 'KES 1,500.00');
assert.strictEqual(kv(l, 'Acaricide'), 'KES 800.00');
assert.strictEqual(kv(l, 'Total expenditure'), 'KES 7,300.00');
// revenue: 20000 live animal + milk share 2400 * 30/40 = 1800
assert.strictEqual(kv(l, 'Livestock sales and milk revenue'), 'KES 21,800.00');
assert.strictEqual(kv(l, 'Profit'), 'KES 14,500.00');
write('livestock_expenditure', l);
// P/L must agree with the expenditure report (same animal, all time)
const pl = buildProfitLoss(db, 1, 'dairy', 1);
assert.strictEqual(kv(pl, 'Total revenue'), kv(l, 'Livestock sales and milk revenue'));
assert.strictEqual(kv(pl, 'Total costs'), kv(l, 'Total expenditure'));
write('livestock_pl', pl);
// date-limited: only Nov 5-9
l = buildExpenditure(db, 1, 'dairy', 1, { start_date: '2026-11-05', end_date: '2026-11-09' });
assert.strictEqual(kv(l, 'Total expenditure'), 'KES 2,300.00');           // vet 1500 + aca 800
assert.strictEqual(kv(l, 'Livestock sales and milk revenue'), 'KES 20,000.00'); // milk sold on 11-02 is outside
// poultry flock
l = buildExpenditure(db, 1, 'dairy', 3, {}); assert.strictEqual(kv(l, 'Livestock sales and milk revenue'), 'KES 40,500.00'); write('flock_expenditure', l);
// someone else's animal / business
for (const [m, id] of [['dairy', 4], ['business', 2]]) {
  assert.throws(() => buildExpenditure(db, 1, m, id, {}), e => e.status === 404);
  assert.throws(() => buildProfitLoss(db, 1, m, id), e => e.status === 404);
}
// bad dates
assert.throws(() => buildExpenditure(db, 1, 'business', 1, { start_date: '2026-13-99x' }), e => e.status === 400);
assert.throws(() => buildExpenditure(db, 1, 'business', 1, { start_date: '2026-12-01', end_date: '2026-11-01' }), e => e.status === 400);
// SQL injection attempt in dates is rejected by validation
assert.throws(() => buildExpenditure(db, 1, 'dairy', 1, { start_date: "2026-01-01' OR 1=1 --" }), e => e.status === 400);

// ---- other P/Ls and agriculture ----
const bpl = buildProfitLoss(db, 1, 'business', 1); write('business_pl', bpl);
// gross 2000-1500=500; +500 income -2500 expenses -30000 salaries = -31500
assert.strictEqual(kv(bpl, 'Net loss'), 'KES -31,500.00');
const apl = buildProfitLoss(db, 1, 'agriculture', 1); write('agri_pl', apl);
assert.strictEqual(kv(apl, 'Profit'), 'KES 40,000.00');
const aex = buildExpenditure(db, 1, 'agriculture', 1, {}); write('agri_expenditure', aex);
assert.strictEqual(kv(aex, 'Total expenditure'), 'KES 20,000.00');

// ---- router handlers (real reports.js with stub express) ----
const router = require(path.join(B, 'src/routes/reports.js'));
const find = (m, p) => router.routes.find(r => r.method === m && r.p === p).h;
const mkRes = () => { const r = { code: 200, headers: {}, body: null,
  status(c) { r.code = c; return r; }, json(b) { r.body = b; return r; }, setHeader(k, v) { r.headers[k] = v; },
  sendFile(f, cb) { r.sent = f; cb && cb(); }, get headersSent() { return false; } }; return r; };
let res = mkRes();
find('post', '/expenditure')({ user: { id: 1 }, body: { module: 'business', id: 1 } }, res);
assert.strictEqual(res.body.success, true); console.log('generated:', res.body);
const rid = res.body.id;
res = mkRes(); find('get', '/download/:id')({ user: { id: 1 }, params: { id: rid } }, res);
assert.strictEqual(res.headers['Content-Type'], 'application/pdf');
res = mkRes(); find('get', '/download/:id')({ user: { id: 2 }, params: { id: rid } }, res);
assert.strictEqual(res.code, 404);                                          // other users cannot download it
// legacy JSON-in-.pdf file
const reportsDir = path.join(B, 'reports'); fs.mkdirSync(reportsDir, { recursive: true });
const legacyFile = path.join(reportsDir, 'legacy-test-report.pdf');
fs.writeFileSync(legacyFile, '{"reportTitle":"x"}');
run("INSERT INTO generated_reports (id,user_id,report_type,module,file_name,file_path) VALUES (900,1,'profit_loss','business','legacy-test-report.pdf','/x/legacy.pdf')");
res = mkRes(); find('get', '/download/:id')({ user: { id: 1 }, params: { id: 900 } }, res);
assert.strictEqual(res.code, 409); console.log('legacy:', res.body.error);
// path traversal in stored name is neutralised
run("INSERT INTO generated_reports (id,user_id,report_type,module,file_name,file_path) VALUES (901,1,'profit_loss','business','../../.env','/x')");
res = mkRes(); find('get', '/download/:id')({ user: { id: 1 }, params: { id: 901 } }, res);
assert.strictEqual(res.code, 404);
// bad inputs
res = mkRes(); find('post', '/profit-loss')({ user: { id: 1 }, body: { module: 'nope', id: 1 } }, res); assert.strictEqual(res.code, 400);
res = mkRes(); find('post', '/profit-loss')({ user: { id: 1 }, body: { module: 'dairy', id: 4 } }, res); assert.strictEqual(res.code, 404);
res = mkRes(); find('post', '/expenditure')({ user: { id: 1 }, body: { module: 'business', id: 1, start_date: 'bad' } }, res); assert.strictEqual(res.code, 400);
// delete
res = mkRes(); find('delete', '/:id')({ user: { id: 2 }, params: { id: rid } }, res); assert.strictEqual(res.code, 404);
res = mkRes(); find('delete', '/:id')({ user: { id: 1 }, params: { id: rid } }, res); assert.strictEqual(res.body.success, true);
assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM generated_reports WHERE id=?').get(rid).c, 0);
res = mkRes(); find('get', '/reports')({ user: { id: 1 } }, res); assert.ok(!('file_path' in res.body.reports[0]));
// clean up only what this test created
try { fs.unlinkSync(legacyFile); } catch (e) {}
db.close();
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('ALL ASSERTIONS PASSED');
