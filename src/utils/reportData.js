/**
 * Report content builders. Each builder gathers a module's figures and returns
 * { title, spec, record_count } where `spec` is what utils/pdf.js renders.
 * Builders throw an Error with a `.status` (400/404) for bad input.
 *
 * All sums are written as per-table subqueries or single-table queries. Joining several
 * child tables together multiplies rows and inflates totals.
 */

const TZ = parseInt(process.env.BUSINESS_TZ_OFFSET || '3', 10);
const LOCAL = `'${TZ >= 0 ? '+' : ''}${TZ} hours'`;

const LEDGER_EXPENSE_TYPES = ['expense', 'sent', 'airtime', 'till', 'withdraw'];
const LEDGER_INCOME_TYPES = ['income', 'received', 'deposit'];
const typeList = (types) => types.map((t) => `'${t}'`).join(', ');

const LIVESTOCK_SALE_LABELS = {
  eggs: 'Eggs', live_animal: 'Live animal', birds: 'Birds', meat: 'Meat', manure: 'Manure', other: 'Other',
};

// ---------- helpers ----------

function fail(status, message) {
  const err = new Error(message);
  err.status = status;
  throw err;
}

const n = (v) => Number(v) || 0;
const round2 = (v) => Math.round(n(v) * 100) / 100;

function fmtNum(v) {
  const [whole, dec] = round2(v).toFixed(2).split('.');
  return `${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${dec}`;
}
const fmtMoney = (v) => `KES ${fmtNum(v)}`;
const fmtQty = (v) => (Number.isInteger(n(v)) ? String(n(v)) : String(round2(v)));
const cap = (s) => (s ? String(s).charAt(0).toUpperCase() + String(s).slice(1).replace(/_/g, ' ') : '');

/** Validate optional YYYY-MM-DD range. Empty strings count as "not set". */
function parseRange(start, end) {
  const ok = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d));
  const s = start ? String(start) : '';
  const e = end ? String(end) : '';
  if (s && !ok(s)) fail(400, 'Start date must be in YYYY-MM-DD format');
  if (e && !ok(e)) fail(400, 'End date must be in YYYY-MM-DD format');
  if (s && e && s > e) fail(400, 'Start date cannot be after end date');
  return { start: s, end: e };
}

function periodLabel({ start, end }) {
  if (start && end) return `Period: ${start} to ${end}`;
  if (start) return `Period: from ${start}`;
  if (end) return `Period: up to ${end}`;
  return 'Period: all dates';
}

/** Appends " AND <dateExpr> >= ?" style clauses and pushes params. */
function dateWhere(dateExpr, range, params) {
  let sql = '';
  if (range.start) { sql += ` AND ${dateExpr} >= ?`; params.push(range.start); }
  if (range.end) { sql += ` AND ${dateExpr} <= ?`; params.push(range.end); }
  return sql;
}

function generatedStamp() {
  const local = new Date(Date.now() + TZ * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ');
  return `Generated ${local} (UTC${TZ >= 0 ? '+' : ''}${TZ})`;
}

const sum = (rows, key) => round2(rows.reduce((s, r) => s + n(r[key]), 0));

const amountCol = { key: 'amount', label: 'Amount (KES)', width: 1.3, align: 'right' };

function toneFor(v) { return v >= 0 ? 'good' : 'bad'; }

// ============================================
// PROFIT / LOSS
// ============================================

function buildProfitLoss(db, userId, module, id) {
  switch (module) {
    case 'agriculture': return agriculturePL(db, userId, id);
    case 'business': return businessPL(db, userId, id);
    case 'dairy': return livestockPL(db, userId, id);
    default: return fail(400, 'Invalid module');
  }
}

function agriculturePL(db, userId, id) {
  const s = db.prepare(`
    SELECT f.name AS farm_name, fs.name AS season_name, fs.crop_type, fs.start_date, fs.end_date,
           (SELECT COALESCE(SUM(total_cost), 0) FROM farm_inputs WHERE season_id = fs.id) AS input_cost,
           (SELECT COALESCE(SUM(total_wage), 0) FROM farm_labour WHERE season_id = fs.id) AS labour_cost,
           (SELECT COALESCE(SUM(total_value), 0) FROM farm_outputs WHERE season_id = fs.id) AS output_value
    FROM farm_seasons fs JOIN farms f ON fs.farm_id = f.id
    WHERE fs.id = ? AND f.user_id = ?`).get(id, userId);
  if (!s) fail(404, 'Data not found');

  const totalCost = round2(n(s.input_cost) + n(s.labour_cost));
  const profit = round2(n(s.output_value) - totalCost);
  const title = `Farm Profit/Loss Report - ${s.farm_name}`;
  return {
    title,
    record_count: 1,
    spec: {
      title,
      subtitle: `Season: ${s.season_name}${s.crop_type ? ` (${s.crop_type})` : ''}`,
      meta: [generatedStamp(), `Season dates: ${s.start_date || '-'} to ${s.end_date || 'ongoing'}`],
      blocks: [
        { type: 'heading', text: 'Income' },
        { type: 'kv', rows: [{ label: 'Harvest and sales value', value: fmtMoney(s.output_value) }] },
        { type: 'heading', text: 'Costs' },
        {
          type: 'kv',
          rows: [
            { label: 'Inputs (seed, fertiliser, chemicals, etc.)', value: fmtMoney(s.input_cost) },
            { label: 'Labour', value: fmtMoney(s.labour_cost) },
            { label: 'Total costs', value: fmtMoney(totalCost), strong: true },
          ],
        },
        { type: 'heading', text: 'Result' },
        { type: 'kv', rows: [{ label: profit >= 0 ? 'Profit' : 'Loss', value: fmtMoney(profit), strong: true, tone: toneFor(profit) }] },
      ],
    },
  };
}

function businessPL(db, userId, id) {
  const biz = db.prepare('SELECT id, name FROM businesses WHERE id = ? AND user_id = ?').get(id, userId);
  if (!biz) fail(404, 'Data not found');

  const ledger = db.prepare(`
    SELECT COALESCE(SUM(CASE WHEN type IN (${typeList(LEDGER_INCOME_TYPES)}) THEN amount ELSE 0 END), 0) AS income,
           COALESCE(SUM(CASE WHEN type IN (${typeList(LEDGER_EXPENSE_TYPES)}) THEN amount ELSE 0 END), 0) AS expenses
    FROM business_transactions WHERE business_id = ?`).get(id);
  const sales = db.prepare("SELECT COALESCE(SUM(total), 0) AS revenue, COUNT(*) AS count FROM sales WHERE business_id = ? AND status = 'completed'").get(id);
  const cogs = db.prepare(`
    SELECT COALESCE(SUM(si.quantity * si.unit_cost), 0) AS cogs FROM sale_items si
    JOIN sales s ON s.id = si.sale_id WHERE s.business_id = ? AND s.status = 'completed'`).get(id).cogs;
  const salaries = db.prepare("SELECT COALESCE(SUM(amount), 0) AS t FROM pos_payments WHERE business_id = ? AND kind = 'salary'").get(id).t;

  const gross = round2(sales.revenue - cogs);
  const net = round2(gross + ledger.income - ledger.expenses - salaries);
  const title = `Business Profit/Loss Report - ${biz.name}`;
  return {
    title,
    record_count: sales.count,
    spec: {
      title,
      subtitle: 'All time',
      meta: [generatedStamp()],
      blocks: [
        { type: 'heading', text: 'Point of sale' },
        {
          type: 'kv',
          rows: [
            { label: `Sales (${sales.count} completed)`, value: fmtMoney(sales.revenue) },
            { label: 'Cost of goods sold', value: fmtMoney(cogs) },
            { label: 'Gross profit', value: fmtMoney(gross), strong: true },
          ],
        },
        { type: 'heading', text: 'Other income and expenses' },
        {
          type: 'kv',
          rows: [
            { label: 'Other income (ledger and M-Pesa)', value: fmtMoney(ledger.income) },
            { label: 'Other expenses (ledger and M-Pesa)', value: fmtMoney(ledger.expenses) },
            { label: 'Salaries paid', value: fmtMoney(salaries) },
          ],
        },
        { type: 'heading', text: 'Result' },
        { type: 'kv', rows: [{ label: net >= 0 ? 'Net profit' : 'Net loss', value: fmtMoney(net), strong: true, tone: toneFor(net) }] },
        { type: 'note', text: 'Net profit = gross profit + other income - other expenses - salaries. Stock purchases are not deducted here; the cost of the goods you sold is (cost of goods sold).' },
      ],
    },
  };
}

/** Milk sales are farm-wide. Give each animal a share by how much milk it produced (optionally within a range). */
function milkShare(db, userId, animalId, range = { start: '', end: '' }) {
  const mp = [userId];
  const mpWhere = dateWhere('mp.date', range, mp);
  const farmMilk = n(db.prepare(`SELECT COALESCE(SUM(mp.total_yield), 0) AS t FROM milk_production mp JOIN animals a ON a.id = mp.animal_id WHERE a.user_id = ?${mpWhere}`).get(...mp).t);
  const ap = [animalId];
  const apWhere = dateWhere('mp.date', range, ap);
  const animalMilk = n(db.prepare(`SELECT COALESCE(SUM(mp.total_yield), 0) AS t FROM milk_production mp WHERE mp.animal_id = ?${apWhere}`).get(...ap).t);
  const sp = [userId];
  const spWhere = dateWhere('sale_date', range, sp);
  const farmMilkSales = n(db.prepare(`SELECT COALESCE(SUM(total_revenue), 0) AS t FROM milk_sales WHERE user_id = ?${spWhere}`).get(...sp).t);
  const revenue = farmMilk > 0 ? farmMilkSales * (animalMilk / farmMilk) : 0;
  return { revenue: round2(revenue), animalMilk, farmMilk };
}

function livestockPL(db, userId, id) {
  const animal = db.prepare(`
    SELECT a.id, a.name AS animal_name, a.tag_id, a.species, a.quantity,
           (SELECT COALESCE(SUM(total_yield), 0) FROM milk_production WHERE animal_id = a.id) AS total_milk,
           (SELECT COALESCE(SUM(eggs_collected), 0) FROM egg_production WHERE animal_id = a.id) AS total_eggs,
           (SELECT COALESCE(SUM(total_revenue), 0) FROM livestock_sales WHERE animal_id = a.id) AS other_revenue,
           (SELECT COALESCE(SUM(total_cost), 0) FROM feed_costs WHERE animal_id = a.id) AS feed_cost,
           (SELECT COALESCE(SUM(cost), 0) FROM veterinary_records WHERE animal_id = a.id) AS vet_cost,
           (SELECT COALESCE(SUM(total_cost), 0) FROM acaricide_records WHERE animal_id = a.id) AS acaricide_cost
    FROM animals a WHERE a.id = ? AND a.user_id = ?`).get(id, userId);
  if (!animal) fail(404, 'Data not found');

  const milk = milkShare(db, userId, id);
  const revenue = round2(milk.revenue + n(animal.other_revenue));
  const cost = round2(n(animal.feed_cost) + n(animal.vet_cost) + n(animal.acaricide_cost));
  const profit = round2(revenue - cost);
  const kind = animal.species === 'poultry' ? 'Flock' : 'Animal';
  const label = animal.animal_name || animal.tag_id || '';
  const title = `Livestock Profit/Loss Report - ${kind} ${label}`.trim();

  const rows = [
    { label: 'Species', value: cap(animal.species) },
    { label: 'Tag', value: animal.tag_id || '-' },
  ];
  if (animal.species === 'poultry') rows.push({ label: 'Birds in flock', value: String(animal.quantity || 0) });

  return {
    title,
    record_count: 1,
    spec: {
      title,
      subtitle: `${kind}: ${label || '-'}`,
      meta: [generatedStamp(), 'Period: all time'],
      blocks: [
        { type: 'heading', text: 'Animal' },
        { type: 'kv', rows },
        { type: 'heading', text: 'Production (all time)' },
        {
          type: 'kv',
          rows: [
            { label: 'Milk produced (litres)', value: fmtQty(animal.total_milk) },
            { label: 'Eggs collected', value: fmtQty(animal.total_eggs) },
          ],
        },
        { type: 'heading', text: 'Revenue' },
        {
          type: 'kv',
          rows: [
            { label: 'Milk sales (share of farm milk sales)', value: fmtMoney(milk.revenue) },
            { label: 'Eggs, animals, meat, manure and other sales', value: fmtMoney(animal.other_revenue) },
            { label: 'Total revenue', value: fmtMoney(revenue), strong: true },
          ],
        },
        { type: 'heading', text: 'Costs' },
        {
          type: 'kv',
          rows: [
            { label: 'Feed', value: fmtMoney(animal.feed_cost) },
            { label: 'Veterinary', value: fmtMoney(animal.vet_cost) },
            { label: 'Acaricide / parasite control', value: fmtMoney(animal.acaricide_cost) },
            { label: 'Total costs', value: fmtMoney(cost), strong: true },
          ],
        },
        { type: 'heading', text: 'Result' },
        { type: 'kv', rows: [{ label: profit >= 0 ? 'Profit' : 'Loss', value: fmtMoney(profit), strong: true, tone: toneFor(profit) }] },
      ],
    },
  };
}

// ============================================
// EXPENDITURE
// ============================================

function buildExpenditure(db, userId, module, id, { start_date, end_date } = {}) {
  const range = parseRange(start_date, end_date);
  switch (module) {
    case 'agriculture': return agricultureExpenditure(db, userId, id, range);
    case 'business': return businessExpenditure(db, userId, id, range);
    case 'dairy': return livestockExpenditure(db, userId, id, range);
    default: return fail(400, 'Invalid module');
  }
}

function agricultureExpenditure(db, userId, id, range) {
  const season = db.prepare(`
    SELECT fs.id, fs.name AS season_name, f.name AS farm_name FROM farm_seasons fs
    JOIN farms f ON f.id = fs.farm_id WHERE fs.id = ? AND f.user_id = ?`).get(id, userId);
  if (!season) fail(404, 'Data not found');

  const ip = [id];
  const inputs = db.prepare(`
    SELECT COALESCE(purchase_date, date(created_at)) AS date, input_type, category, COALESCE(description, '') AS description,
           COALESCE(supplier, '') AS supplier, quantity, COALESCE(unit, '') AS unit, total_cost AS amount
    FROM farm_inputs WHERE season_id = ?${dateWhere('COALESCE(purchase_date, date(created_at))', range, ip)}
    ORDER BY date DESC`).all(...ip);

  const lp = [id];
  const labour = db.prepare(`
    SELECT work_date AS date, worker_name, task_type, days_worked, payment_status, total_wage AS amount
    FROM farm_labour WHERE season_id = ?${dateWhere('work_date', range, lp)}
    ORDER BY work_date DESC`).all(...lp);

  const inputTotal = sum(inputs, 'amount');
  const labourTotal = sum(labour, 'amount');
  const title = `Farm Expenditure Report - ${season.farm_name}`;
  return {
    title,
    record_count: inputs.length + labour.length,
    spec: {
      title,
      subtitle: `Season: ${season.season_name}`,
      meta: [generatedStamp(), periodLabel(range)],
      blocks: [
        { type: 'heading', text: 'Summary' },
        {
          type: 'kv',
          rows: [
            { label: 'Inputs', value: fmtMoney(inputTotal) },
            { label: 'Labour', value: fmtMoney(labourTotal) },
            { label: 'Total expenditure', value: fmtMoney(inputTotal + labourTotal), strong: true },
          ],
        },
        { type: 'heading', text: 'Inputs' },
        {
          type: 'table',
          columns: [
            { key: 'date', label: 'Date', width: 1.1 },
            { key: 'item', label: 'Item', width: 2.4 },
            { key: 'supplier', label: 'Supplier', width: 1.6 },
            { key: 'qty', label: 'Qty', width: 1, align: 'right' },
            amountCol,
          ],
          rows: inputs.map((r) => ({
            date: r.date || '-',
            item: [cap(r.input_type), r.description].filter(Boolean).join(' - '),
            supplier: r.supplier || '-',
            qty: r.quantity ? `${fmtQty(r.quantity)} ${r.unit}`.trim() : '-',
            amount: fmtNum(r.amount),
          })),
          totals: { date: 'Total', item: '', supplier: '', qty: '', amount: fmtNum(inputTotal) },
        },
        { type: 'heading', text: 'Labour' },
        {
          type: 'table',
          columns: [
            { key: 'date', label: 'Date', width: 1.1 },
            { key: 'worker', label: 'Worker', width: 2 },
            { key: 'task', label: 'Task', width: 1.6 },
            { key: 'days', label: 'Days', width: 0.8, align: 'right' },
            { key: 'status', label: 'Status', width: 1 },
            amountCol,
          ],
          rows: labour.map((r) => ({
            date: r.date || '-', worker: r.worker_name, task: cap(r.task_type), days: fmtQty(r.days_worked),
            status: cap(r.payment_status), amount: fmtNum(r.amount),
          })),
          totals: { date: 'Total', worker: '', task: '', days: '', status: '', amount: fmtNum(labourTotal) },
        },
      ],
    },
  };
}

function businessExpenditure(db, userId, id, range) {
  const biz = db.prepare('SELECT id, name FROM businesses WHERE id = ? AND user_id = ?').get(id, userId);
  if (!biz) fail(404, 'Data not found');

  // 1. Expense side of the original ledger (includes parsed M-Pesa messages)
  const lp = [id];
  const ledger = db.prepare(`
    SELECT date(transaction_date) AS date, type, COALESCE(counterparty, '') AS counterparty,
           COALESCE(category, '') AS category, COALESCE(description, '') AS description, amount
    FROM business_transactions
    WHERE business_id = ? AND type IN (${typeList(LEDGER_EXPENSE_TYPES)})${dateWhere('date(transaction_date)', range, lp)}
    ORDER BY transaction_date DESC`).all(...lp);

  // 2. POS stock purchases from suppliers (what was bought, whether or not it is paid yet)
  const pp = [id];
  const purchases = db.prepare(`
    SELECT date(p.created_at, ${LOCAL}) AS date, COALESCE(s.name, 'No supplier') AS supplier,
           COALESCE(p.reference, '') AS reference, COALESCE(br.name, '') AS branch,
           p.total, p.amount_paid, (p.total - p.amount_paid) AS balance,
           (SELECT group_concat(pr.name || ' x' || printf('%g', pi.quantity), ', ')
              FROM purchase_items pi JOIN products pr ON pr.id = pi.product_id WHERE pi.purchase_id = p.id) AS items
    FROM purchases p
    LEFT JOIN suppliers s ON s.id = p.supplier_id
    LEFT JOIN branches br ON br.id = p.branch_id
    WHERE p.business_id = ?${dateWhere(`date(p.created_at, ${LOCAL})`, range, pp)}
    ORDER BY p.created_at DESC, p.id DESC`).all(...pp);

  // 3. Salaries paid to employees
  const sp = [id];
  const salaries = db.prepare(`
    SELECT date(pp.created_at, ${LOCAL}) AS date, COALESCE(e.name, 'Unknown') AS employee, COALESCE(e.role, '') AS role,
           pp.method, COALESCE(pp.note, '') AS note, pp.amount
    FROM pos_payments pp LEFT JOIN employees e ON e.id = pp.employee_id
    WHERE pp.business_id = ? AND pp.kind = 'salary'${dateWhere(`date(pp.created_at, ${LOCAL})`, range, sp)}
    ORDER BY pp.created_at DESC, pp.id DESC`).all(...sp);

  const ledgerTotal = sum(ledger, 'amount');
  const purchaseTotal = sum(purchases, 'total');
  const purchasePaid = sum(purchases, 'amount_paid');
  const purchaseOwing = round2(purchaseTotal - purchasePaid);
  const salaryTotal = sum(salaries, 'amount');
  const grand = round2(ledgerTotal + purchaseTotal + salaryTotal);
  const title = `Business Expenditure Report - ${biz.name}`;

  return {
    title,
    record_count: ledger.length + purchases.length + salaries.length,
    spec: {
      title,
      subtitle: biz.name,
      meta: [generatedStamp(), periodLabel(range)],
      blocks: [
        { type: 'heading', text: 'Summary' },
        {
          type: 'kv',
          rows: [
            { label: 'Expenses and M-Pesa payments (ledger)', value: fmtMoney(ledgerTotal) },
            { label: 'Stock purchases from suppliers', value: fmtMoney(purchaseTotal) },
            { label: 'Salaries paid', value: fmtMoney(salaryTotal) },
            { label: 'Total expenditure', value: fmtMoney(grand), strong: true },
            { label: 'Of the stock purchases: still owed to suppliers', value: fmtMoney(purchaseOwing) },
          ],
        },
        { type: 'heading', text: 'Expenses and M-Pesa payments' },
        {
          type: 'table',
          columns: [
            { key: 'date', label: 'Date', width: 1.1 },
            { key: 'type', label: 'Type', width: 1 },
            { key: 'who', label: 'Paid to', width: 1.8 },
            { key: 'what', label: 'Category / description', width: 2.4 },
            amountCol,
          ],
          rows: ledger.map((r) => ({
            date: r.date, type: cap(r.type), who: r.counterparty || '-',
            what: [r.category, r.description].filter(Boolean).join(' - ') || '-', amount: fmtNum(r.amount),
          })),
          totals: { date: 'Total', type: '', who: '', what: '', amount: fmtNum(ledgerTotal) },
        },
        { type: 'heading', text: 'Stock purchases' },
        {
          type: 'table',
          columns: [
            { key: 'date', label: 'Date', width: 1.1 },
            { key: 'supplier', label: 'Supplier / items', width: 2.8 },
            { key: 'total', label: 'Total (KES)', width: 1.2, align: 'right' },
            { key: 'paid', label: 'Paid (KES)', width: 1.2, align: 'right' },
            { key: 'balance', label: 'Owing (KES)', width: 1.2, align: 'right' },
          ],
          rows: purchases.map((r) => ({
            date: r.date,
            supplier: [r.supplier, r.reference ? `Ref ${r.reference}` : '', r.items].filter(Boolean).join(' | '),
            total: fmtNum(r.total), paid: fmtNum(r.amount_paid), balance: fmtNum(r.balance),
          })),
          totals: { date: 'Total', supplier: '', total: fmtNum(purchaseTotal), paid: fmtNum(purchasePaid), balance: fmtNum(purchaseOwing) },
        },
        { type: 'heading', text: 'Salaries' },
        {
          type: 'table',
          columns: [
            { key: 'date', label: 'Date', width: 1.1 },
            { key: 'employee', label: 'Employee', width: 2 },
            { key: 'method', label: 'Method', width: 1 },
            { key: 'note', label: 'Note', width: 1.8 },
            amountCol,
          ],
          rows: salaries.map((r) => ({
            date: r.date, employee: [r.employee, r.role ? `(${r.role})` : ''].filter(Boolean).join(' '),
            method: cap(r.method), note: r.note || '-', amount: fmtNum(r.amount),
          })),
          totals: { date: 'Total', employee: '', method: '', note: '', amount: fmtNum(salaryTotal) },
        },
        { type: 'note', text: 'Stock purchases are listed when the goods were bought, whether or not they are fully paid. Payments made later to clear a supplier balance are not counted again. The Profit/Loss report deducts the cost of goods sold instead of purchases.' },
      ],
    },
  };
}

function livestockExpenditure(db, userId, id, range) {
  const animal = db.prepare('SELECT id, name, tag_id, species FROM animals WHERE id = ? AND user_id = ?').get(id, userId);
  if (!animal) fail(404, 'Data not found');
  const kind = animal.species === 'poultry' ? 'Flock' : 'Animal';
  const label = animal.name || animal.tag_id || '';

  // Costs (explicit columns so the three tables line up)
  const fp = [id];
  const feed = db.prepare(`
    SELECT COALESCE(purchase_date, date(created_at)) AS date, feed_type AS item, quantity, COALESCE(unit, '') AS unit,
           COALESCE(supplier, '') AS detail, total_cost AS amount
    FROM feed_costs WHERE animal_id = ?${dateWhere('COALESCE(purchase_date, date(created_at))', range, fp)}`).all(...fp);
  const vp = [id];
  const vet = db.prepare(`
    SELECT visit_date AS date, COALESCE(NULLIF(diagnosis, ''), NULLIF(treatment, ''), 'Vet visit') AS item,
           COALESCE(vet_name, '') AS detail, COALESCE(cost, 0) AS amount
    FROM veterinary_records WHERE animal_id = ?${dateWhere('visit_date', range, vp)}`).all(...vp);
  const ap = [id];
  const aca = db.prepare(`
    SELECT application_date AS date, product_name AS item, quantity, COALESCE(unit, '') AS unit,
           COALESCE(application_method, '') AS detail, total_cost AS amount
    FROM acaricide_records WHERE animal_id = ?${dateWhere('application_date', range, ap)}`).all(...ap);

  const costs = [
    ...feed.map((r) => ({ ...r, type: 'Feed' })),
    ...vet.map((r) => ({ ...r, type: 'Vet' })),
    ...aca.map((r) => ({ ...r, type: 'Acaricide' })),
  ].sort((a, b) => String(b.date).localeCompare(String(a.date)));
  const feedTotal = sum(feed, 'amount');
  const vetTotal = sum(vet, 'amount');
  const acaTotal = sum(aca, 'amount');
  const costTotal = round2(feedTotal + vetTotal + acaTotal);

  // Sales for this animal or flock
  const sp = [userId, id];
  const sales = db.prepare(`
    SELECT sale_date AS date, product_type, quantity, COALESCE(unit, '') AS unit, unit_price,
           COALESCE(buyer_name, '') AS buyer, total_revenue AS amount
    FROM livestock_sales WHERE user_id = ? AND animal_id = ?${dateWhere('sale_date', range, sp)}
    ORDER BY sale_date DESC`).all(...sp);
  const milk = milkShare(db, userId, id, range);
  const salesRows = sales.map((r) => ({
    date: r.date,
    item: LIVESTOCK_SALE_LABELS[r.product_type] || cap(r.product_type),
    detail: [`${fmtQty(r.quantity)} ${r.unit}`.trim() + ` @ ${fmtNum(r.unit_price)}`, r.buyer].filter(Boolean).join(' | '),
    amount: fmtNum(r.amount),
  }));
  if (milk.revenue > 0) {
    salesRows.push({
      date: '-', item: 'Milk',
      detail: `Share of farm milk sales (${fmtQty(milk.animalMilk)} of ${fmtQty(milk.farmMilk)} L produced)`,
      amount: fmtNum(milk.revenue),
    });
  }
  const salesTotal = round2(sum(sales, 'amount') + milk.revenue);
  const net = round2(salesTotal - costTotal);
  const title = `Livestock Expenditure Report - ${kind} ${label}`.trim();

  return {
    title,
    record_count: costs.length + sales.length,
    spec: {
      title,
      subtitle: `${kind}: ${label || '-'} (${cap(animal.species)})`,
      meta: [generatedStamp(), periodLabel(range)],
      blocks: [
        { type: 'heading', text: 'Summary' },
        {
          type: 'kv',
          rows: [
            { label: 'Feed', value: fmtMoney(feedTotal) },
            { label: 'Veterinary', value: fmtMoney(vetTotal) },
            { label: 'Acaricide / parasite control', value: fmtMoney(acaTotal) },
            { label: 'Total expenditure', value: fmtMoney(costTotal), strong: true },
            { label: 'Livestock sales and milk revenue', value: fmtMoney(salesTotal), strong: true },
            { label: net >= 0 ? 'Profit for the period' : 'Loss for the period', value: fmtMoney(net), strong: true, tone: toneFor(net) },
          ],
        },
        { type: 'heading', text: 'Expenditure' },
        {
          type: 'table',
          columns: [
            { key: 'date', label: 'Date', width: 1.1 },
            { key: 'type', label: 'Type', width: 1.1 },
            { key: 'item', label: 'Item', width: 2.2 },
            { key: 'detail', label: 'Details', width: 2 },
            amountCol,
          ],
          rows: costs.map((r) => ({
            date: r.date || '-', type: r.type, item: r.item || '-',
            detail: [r.quantity ? `${fmtQty(r.quantity)} ${r.unit}`.trim() : '', r.detail].filter(Boolean).join(' | ') || '-',
            amount: fmtNum(r.amount),
          })),
          totals: { date: 'Total', type: '', item: '', detail: '', amount: fmtNum(costTotal) },
        },
        { type: 'heading', text: 'Livestock sales' },
        {
          type: 'table',
          columns: [
            { key: 'date', label: 'Date', width: 1.1 },
            { key: 'item', label: 'Product', width: 1.3 },
            { key: 'detail', label: 'Details', width: 3.4 },
            amountCol,
          ],
          rows: salesRows,
          totals: { date: 'Total', item: '', detail: '', amount: fmtNum(salesTotal) },
          emptyText: 'No sales recorded for this animal in this period.',
        },
        { type: 'note', text: 'Sales not linked to a specific animal are not included here. Milk revenue is this animal\'s share of the farm\'s milk sales, based on how much milk it produced.' },
      ],
    },
  };
}

module.exports = { buildProfitLoss, buildExpenditure, parseRange };
