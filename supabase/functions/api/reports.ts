import { PDFDocument, rgb, StandardFonts } from "npm:pdf-lib@1.17.1";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Cache-Control": "no-store",
};

const REPORT_BUCKET = "movyq-reports";
const MODULES = ["agriculture", "business", "dairy"];

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });

async function readJson(request: Request): Promise<Record<string, unknown>> {
  try {
    const value = await request.json();
    return value && typeof value === "object" && !Array.isArray(value)
      ? value as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

const number = (value: unknown) => Number(value) || 0;
const round2 = (value: number) => Math.round((Number(value) || 0) * 100) / 100;
const sum = (rows: any[], key: string) =>
  round2(rows.reduce((total, row) => total + number(row[key]), 0));
const money = (value: unknown) =>
  `KES ${
    round2(number(value)).toLocaleString("en-US", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })
  }`;
const qty = (value: unknown) => {
  const n = number(value);
  return Number.isInteger(n) ? String(n) : String(round2(n));
};
const text = (value: unknown) =>
  value === null || value === undefined ? "" : String(value);
const cap = (value: unknown) => {
  const s = text(value).replace(/_/g, " ").trim();
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : "";
};
const dateOnly = (value: unknown) => text(value).slice(0, 10) || "-";
const validDate = (value: unknown) =>
  typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);

type Section = {
  title?: string;
  lines?: string[];
};

async function renderPdf(title: string, subtitle: string, sections: Section[]) {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const pages: any[] = [];
  let page = pdf.addPage([595.28, 841.89]);
  pages.push(page);
  let y = 790;

  const safe = (value: string) =>
    value.replace(/[^\x20-\xFF]/g, "?").replace(/\r?\n/g, " ");

  const ensureSpace = (height = 16) => {
    if (y - height < 50) {
      page = pdf.addPage([595.28, 841.89]);
      pages.push(page);
      y = 790;
    }
  };

  const drawWrapped = (value: string, size: number, isBold = false) => {
    const clean = safe(value);
    const width = isBold ? 500 : 500;
    const chars = Math.max(20, Math.floor(width / (size * 0.52)));
    for (let i = 0; i < clean.length; i += chars) {
      ensureSpace(size + 4);
      const line = clean.slice(i, i + chars);
      page.drawText(line, {
        x: 48,
        y,
        size,
        font: isBold ? bold : font,
        color: rgb(0.12, 0.16, 0.22),
      });
      y -= size + 4;
    }
  };

  drawWrapped(title, 18, true);
  y -= 4;
  if (subtitle) drawWrapped(subtitle, 10);
  y -= 10;

  for (const section of sections) {
    ensureSpace(28);
    if (section.title) {
      y -= 4;
      drawWrapped(section.title, 12, true);
      y -= 3;
    }
    for (const line of section.lines || []) {
      drawWrapped(`• ${line}`, 9);
    }
    y -= 8;
  }

  pdf.setTitle(title);
  pdf.setProducer("MovyQ");
  pdf.setCreationDate(new Date());
  return await pdf.save();
}

function inRange(value: unknown, start: string, end: string) {
  const date = dateOnly(value);
  if (date === "-") return false;
  if (start && date < start) return false;
  if (end && date > end) return false;
  return true;
}

async function getAgriculturePL(
  client: any,
  userId: number,
  seasonId: number,
) {
  const season = await client.from("farm_seasons").select(
    "id,name,crop_type,start_date,end_date,farm_id",
  ).eq("id", seasonId).maybeSingle();
  if (season.error) throw new Error("Failed to load agriculture report");
  if (!season.data) return null;
  const farm = await client.from("farms").select("id,name").eq(
    "id",
    season.data.farm_id,
  ).eq("user_id", userId).maybeSingle();
  if (farm.error) throw new Error("Failed to load agriculture report");
  if (!farm.data) return null;

  const [inputs, labour, outputs] = await Promise.all([
    client.from("farm_inputs").select("total_cost").eq(
      "season_id",
      seasonId,
    ),
    client.from("farm_labour").select("total_wage").eq(
      "season_id",
      seasonId,
    ),
    client.from("farm_outputs").select("total_value").eq(
      "season_id",
      seasonId,
    ),
  ]);
  if (inputs.error || labour.error || outputs.error) {
    throw new Error("Failed to load agriculture report");
  }
  const inputCost = sum(inputs.data || [], "total_cost");
  const labourCost = sum(labour.data || [], "total_wage");
  const outputValue = sum(outputs.data || [], "total_value");
  const totalCost = round2(inputCost + labourCost);
  const profit = round2(outputValue - totalCost);
  const title = `Farm Profit/Loss Report - ${farm.data.name}`;
  return {
    title,
    recordCount: 1,
    sections: [
      {
        title: "Season",
        lines: [
          `Season: ${season.data.name}`,
          `Crop: ${season.data.crop_type || "-"}`,
          `Dates: ${season.data.start_date || "-"} to ${
            season.data.end_date || "ongoing"
          }`,
        ],
      },
      {
        title: "Income",
        lines: [`Harvest and sales value: ${money(outputValue)}`],
      },
      {
        title: "Costs",
        lines: [
          `Inputs: ${money(inputCost)}`,
          `Labour: ${money(labourCost)}`,
          `Total costs: ${money(totalCost)}`,
        ],
      },
      {
        title: "Result",
        lines: [`${profit >= 0 ? "Profit" : "Loss"}: ${money(profit)}`],
      },
    ],
  };
}

async function getBusinessPL(client: any, userId: number, businessId: number) {
  const business = await client.from("businesses").select("id,name").eq(
    "id",
    businessId,
  ).eq("user_id", userId).maybeSingle();
  if (business.error) throw new Error("Failed to load business report");
  if (!business.data) return null;

  const [ledger, sales, items, salaries] = await Promise.all([
    client.from("business_transactions").select("type,amount").eq(
      "business_id",
      businessId,
    ),
    client.from("sales").select("id,total,status").eq(
      "business_id",
      businessId,
    ).eq("status", "completed"),
    client.from("sale_items").select("sale_id,quantity,unit_cost"),
    client.from("pos_payments").select("amount").eq(
      "business_id",
      businessId,
    ).eq("kind", "salary"),
  ]);
  if (ledger.error || sales.error || items.error || salaries.error) {
    throw new Error("Failed to load business report");
  }

  const incomeTypes = ["income", "received", "deposit"];
  const expenseTypes = ["expense", "sent", "airtime", "till", "withdraw"];
  const income = sum(
    (ledger.data || []).filter((row: any) => incomeTypes.includes(row.type)),
    "amount",
  );
  const expenses = sum(
    (ledger.data || []).filter((row: any) => expenseTypes.includes(row.type)),
    "amount",
  );
  const completedIds = new Set((sales.data || []).map((row: any) => row.id));
  const cogs = round2(
    (items.data || [])
      .filter((row: any) => completedIds.has(row.sale_id))
      .reduce(
        (total: number, row: any) =>
          total + number(row.quantity) * number(row.unit_cost),
        0,
      ),
  );
  const revenue = sum(sales.data || [], "total");
  const salaryTotal = sum(salaries.data || [], "amount");
  const gross = round2(revenue - cogs);
  const net = round2(gross + income - expenses - salaryTotal);
  const title = `Business Profit/Loss Report - ${business.data.name}`;
  return {
    title,
    recordCount: (sales.data || []).length,
    sections: [
      {
        title: "Point of sale",
        lines: [
          `Completed sales (${(sales.data || []).length}): ${money(revenue)}`,
          `Cost of goods sold: ${money(cogs)}`,
          `Gross profit: ${money(gross)}`,
        ],
      },
      {
        title: "Other income and expenses",
        lines: [
          `Other income: ${money(income)}`,
          `Other expenses: ${money(expenses)}`,
          `Salaries paid: ${money(salaryTotal)}`,
        ],
      },
      {
        title: "Result",
        lines: [`${net >= 0 ? "Net profit" : "Net loss"}: ${money(net)}`],
      },
      {
        title: "Note",
        lines: [
          "Net profit = gross profit + other income - other expenses - salaries.",
        ],
      },
    ],
  };
}

async function getLivestockPL(
  client: any,
  userId: number,
  animalId: number,
) {
  const animal = await client.from("animals").select(
    "id,name,tag_id,species,quantity",
  ).eq("id", animalId).eq("user_id", userId).maybeSingle();
  if (animal.error) throw new Error("Failed to load livestock report");
  if (!animal.data) return null;
  const [milk, eggs, livestockSales, feed, vet, acaricide, milkSales] =
    await Promise.all([
      client.from("milk_production").select("total_yield").eq(
        "animal_id",
        animalId,
      ),
      client.from("egg_production").select("eggs_collected").eq(
        "animal_id",
        animalId,
      ),
      client.from("livestock_sales").select("total_revenue").eq(
        "user_id",
        userId,
      ).eq("animal_id", animalId),
      client.from("feed_costs").select("total_cost").eq("animal_id", animalId),
      client.from("veterinary_records").select("cost").eq(
        "animal_id",
        animalId,
      ),
      client.from("acaricide_records").select("total_cost").eq(
        "animal_id",
        animalId,
      ),
      client.from("milk_sales").select("total_revenue").eq("user_id", userId),
    ]);
  if (
    milk.error || eggs.error || livestockSales.error || feed.error ||
    vet.error || acaricide.error || milkSales.error
  ) {
    throw new Error("Failed to load livestock report");
  }
  const animalMilk = sum(milk.data || [], "total_yield");
  const allAnimalMilk = await client.from("milk_production").select(
    "total_yield",
  ).in(
    "animal_id",
    (await client.from("animals").select("id").eq("user_id", userId)).data
      ?.map((row: any) => row.id) || [],
  );
  if (allAnimalMilk.error) throw new Error("Failed to load livestock report");
  const farmMilk = sum(allAnimalMilk.data || [], "total_yield");
  const farmMilkSales = sum(milkSales.data || [], "total_revenue");
  const milkRevenue = farmMilk > 0
    ? round2(farmMilkSales * (animalMilk / farmMilk))
    : 0;
  const otherRevenue = sum(livestockSales.data || [], "total_revenue");
  const revenue = round2(milkRevenue + otherRevenue);
  const feedCost = sum(feed.data || [], "total_cost");
  const vetCost = sum(vet.data || [], "cost");
  const acaricideCost = sum(acaricide.data || [], "total_cost");
  const cost = round2(feedCost + vetCost + acaricideCost);
  const profit = round2(revenue - cost);
  const kind = animal.data.species === "poultry" ? "Flock" : "Animal";
  const label = animal.data.name || animal.data.tag_id || "";
  const title = `Livestock Profit/Loss Report - ${kind} ${label}`.trim();
  return {
    title,
    recordCount: 1,
    sections: [
      {
        title: "Animal",
        lines: [
          `Species: ${cap(animal.data.species)}`,
          `Tag: ${animal.data.tag_id || "-"}`,
          ...(animal.data.species === "poultry"
            ? [`Birds in flock: ${animal.data.quantity || 0}`]
            : []),
        ],
      },
      {
        title: "Production",
        lines: [
          `Milk produced (litres): ${qty(animalMilk)}`,
          `Eggs collected: ${qty(sum(eggs.data || [], "eggs_collected"))}`,
        ],
      },
      {
        title: "Revenue",
        lines: [
          `Milk sales share: ${money(milkRevenue)}`,
          `Other livestock sales: ${money(otherRevenue)}`,
          `Total revenue: ${money(revenue)}`,
        ],
      },
      {
        title: "Costs",
        lines: [
          `Feed: ${money(feedCost)}`,
          `Veterinary: ${money(vetCost)}`,
          `Acaricide: ${money(acaricideCost)}`,
          `Total costs: ${money(cost)}`,
        ],
      },
      {
        title: "Result",
        lines: [`${profit >= 0 ? "Profit" : "Loss"}: ${money(profit)}`],
      },
    ],
  };
}

async function getAgricultureExpenditure(
  client: any,
  userId: number,
  seasonId: number,
  start: string,
  end: string,
) {
  const season = await client.from("farm_seasons").select(
    "id,name,farm_id",
  ).eq("id", seasonId).maybeSingle();
  if (season.error) throw new Error("Failed to load expenditure report");
  if (!season.data) return null;
  const farm = await client.from("farms").select("id,name").eq(
    "id",
    season.data.farm_id,
  ).eq("user_id", userId).maybeSingle();
  if (farm.error) throw new Error("Failed to load expenditure report");
  if (!farm.data) return null;
  const [inputs, labour] = await Promise.all([
    client.from("farm_inputs").select(
      "purchase_date,created_at,input_type,description,supplier,quantity,unit,total_cost",
    ).eq("season_id", seasonId),
    client.from("farm_labour").select(
      "work_date,worker_name,task_type,days_worked,payment_status,total_wage",
    ).eq("season_id", seasonId),
  ]);
  if (inputs.error || labour.error) {
    throw new Error("Failed to load expenditure report");
  }
  const inputRows = (inputs.data || []).filter((row: any) =>
    inRange(row.purchase_date || row.created_at, start, end)
  );
  const labourRows = (labour.data || []).filter((row: any) =>
    inRange(row.work_date, start, end)
  );
  const inputTotal = sum(inputRows, "total_cost");
  const labourTotal = sum(labourRows, "total_wage");
  const total = round2(inputTotal + labourTotal);
  const title = `Farm Expenditure Report - ${farm.data.name}`;
  const inputLines = inputRows.slice(0, 80).map((row: any) =>
    `${dateOnly(row.purchase_date || row.created_at)} | ${cap(row.input_type)}${
      row.description ? ` - ${row.description}` : ""
    } | ${row.supplier || "-"} | ${money(row.total_cost)}`
  );
  const labourLines = labourRows.slice(0, 80).map((row: any) =>
    `${dateOnly(row.work_date)} | ${row.worker_name} | ${
      cap(row.task_type)
    } | ${qty(row.days_worked)} days | ${money(row.total_wage)}`
  );
  return {
    title,
    recordCount: inputRows.length + labourRows.length,
    sections: [
      {
        title: "Summary",
        lines: [
          `Inputs: ${money(inputTotal)}`,
          `Labour: ${money(labourTotal)}`,
          `Total expenditure: ${money(total)}`,
          `Period: ${start || "all"} to ${end || "all"}`,
        ],
      },
      {
        title: "Inputs",
        lines: inputLines.length ? inputLines : ["No inputs recorded."],
      },
      {
        title: "Labour",
        lines: labourLines.length ? labourLines : ["No labour recorded."],
      },
    ],
  };
}

async function getBusinessExpenditure(
  client: any,
  userId: number,
  businessId: number,
  start: string,
  end: string,
) {
  const business = await client.from("businesses").select("id,name").eq(
    "id",
    businessId,
  ).eq("user_id", userId).maybeSingle();
  if (business.error) throw new Error("Failed to load expenditure report");
  if (!business.data) return null;
  const [ledger, purchases, salaries] = await Promise.all([
    client.from("business_transactions").select(
      "transaction_date,type,counterparty,category,description,amount",
    ).eq("business_id", businessId),
    client.from("purchases").select(
      "id,created_at,supplier_id,reference,total,amount_paid",
    ).eq("business_id", businessId),
    client.from("pos_payments").select(
      "created_at,employee_id,method,note,amount",
    ).eq("business_id", businessId).eq("kind", "salary"),
  ]);
  if (ledger.error || purchases.error || salaries.error) {
    throw new Error("Failed to load expenditure report");
  }
  const expenseTypes = ["expense", "sent", "airtime", "till", "withdraw"];
  const ledgerRows = (ledger.data || []).filter((row: any) =>
    expenseTypes.includes(row.type) &&
    inRange(row.transaction_date, start, end)
  );
  const purchaseRows = (purchases.data || []).filter((row: any) =>
    inRange(row.created_at, start, end)
  );
  const salaryRows = (salaries.data || []).filter((row: any) =>
    inRange(row.created_at, start, end)
  );

  const [suppliers, employees, purchaseItems] = await Promise.all([
    client.from("suppliers").select("id,name").eq("business_id", businessId),
    client.from("employees").select("id,name,role").eq(
      "business_id",
      businessId,
    ),
    client.from("purchase_items").select(
      "purchase_id,quantity,product_id,line_total",
    ),
  ]);
  if (suppliers.error || employees.error || purchaseItems.error) {
    throw new Error("Failed to load expenditure report");
  }
  const supplierMap = new Map(
    (suppliers.data || []).map((row: any) => [row.id, row.name]),
  );
  const employeeMap = new Map<any, any>(
    (employees.data || []).map((row: any) => [row.id, row]),
  );
  const productIds = [
    ...new Set(
      (purchaseItems.data || []).map((row: any) => row.product_id).filter(
        Boolean,
      ),
    ),
  ];
  let productMap = new Map<number, string>();
  if (productIds.length) {
    const products = await client.from("products").select("id,name").in(
      "id",
      productIds,
    ).eq("business_id", businessId);
    if (products.error) throw new Error("Failed to load expenditure report");
    productMap = new Map(
      (products.data || []).map((row: any) => [row.id, row.name]),
    );
  }

  const ledgerTotal = sum(ledgerRows, "amount");
  const purchaseTotal = sum(purchaseRows, "total");
  const purchasePaid = sum(purchaseRows, "amount_paid");
  const purchaseOwing = round2(purchaseTotal - purchasePaid);
  const salaryTotal = sum(salaryRows, "amount");
  const grand = round2(ledgerTotal + purchaseTotal + salaryTotal);
  const title = `Business Expenditure Report - ${business.data.name}`;
  const ledgerLines = ledgerRows.slice(0, 80).map((row: any) =>
    `${dateOnly(row.transaction_date)} | ${cap(row.type)} | ${
      row.counterparty || "-"
    } | ${
      [row.category, row.description].filter(Boolean).join(" - ") || "-"
    } | ${money(row.amount)}`
  );
  const purchaseLines = purchaseRows.slice(0, 80).map((row: any) => {
    const items = (purchaseItems.data || [])
      .filter((item: any) => item.purchase_id === row.id)
      .map((item: any) =>
        `${productMap.get(item.product_id) || "Item"} x${qty(item.quantity)}`
      ).join(", ");
    return `${dateOnly(row.created_at)} | ${
      supplierMap.get(row.supplier_id) || "No supplier"
    }${row.reference ? ` | Ref ${row.reference}` : ""}${
      items ? ` | ${items}` : ""
    } | ${money(row.total)}`;
  });
  const salaryLines = salaryRows.slice(0, 80).map((row: any) => {
    const employee = employeeMap.get(row.employee_id);
    return `${dateOnly(row.created_at)} | ${
      employee
        ? `${employee.name}${employee.role ? ` (${employee.role})` : ""}`
        : "Unknown"
    } | ${cap(row.method)} | ${row.note || "-"} | ${money(row.amount)}`;
  });
  return {
    title,
    recordCount: ledgerRows.length + purchaseRows.length + salaryRows.length,
    sections: [
      {
        title: "Summary",
        lines: [
          `Expenses and M-Pesa payments: ${money(ledgerTotal)}`,
          `Stock purchases: ${money(purchaseTotal)}`,
          `Salaries: ${money(salaryTotal)}`,
          `Total expenditure: ${money(grand)}`,
          `Stock purchases still owed: ${money(purchaseOwing)}`,
          `Period: ${start || "all"} to ${end || "all"}`,
        ],
      },
      {
        title: "Expenses and M-Pesa payments",
        lines: ledgerLines.length ? ledgerLines : ["No expenses recorded."],
      },
      {
        title: "Stock purchases",
        lines: purchaseLines.length
          ? purchaseLines
          : ["No stock purchases recorded."],
      },
      {
        title: "Salaries",
        lines: salaryLines.length ? salaryLines : ["No salaries recorded."],
      },
      {
        title: "Note",
        lines: [
          "Stock purchases are counted when bought. Supplier payments later are not counted again.",
        ],
      },
    ],
  };
}

async function getLivestockExpenditure(
  client: any,
  userId: number,
  animalId: number,
  start: string,
  end: string,
) {
  const animal = await client.from("animals").select(
    "id,name,tag_id,species",
  ).eq("id", animalId).eq("user_id", userId).maybeSingle();
  if (animal.error) throw new Error("Failed to load expenditure report");
  if (!animal.data) return null;
  const [feed, vet, aca, sales, milk, allAnimals, milkSales] = await Promise
    .all([
      client.from("feed_costs").select(
        "purchase_date,created_at,feed_type,quantity,unit,supplier,total_cost",
      ).eq("animal_id", animalId),
      client.from("veterinary_records").select(
        "visit_date,diagnosis,treatment,vet_name,cost",
      ).eq("animal_id", animalId),
      client.from("acaricide_records").select(
        "application_date,product_name,quantity,unit,application_method,total_cost",
      ).eq("animal_id", animalId),
      client.from("livestock_sales").select(
        "sale_date,product_type,quantity,unit,unit_price,buyer_name,total_revenue",
      ).eq("user_id", userId).eq("animal_id", animalId),
      client.from("milk_production").select("date,total_yield").eq(
        "animal_id",
        animalId,
      ),
      client.from("milk_production").select("animal_id,date,total_yield").in(
        "animal_id",
        (await client.from("animals").select("id").eq("user_id", userId)).data
          ?.map((row: any) => row.id) || [],
      ),
      client.from("milk_sales").select("sale_date,total_revenue").eq(
        "user_id",
        userId,
      ),
    ]);
  if (
    feed.error || vet.error || aca.error || sales.error || milk.error ||
    allAnimals.error || milkSales.error
  ) {
    throw new Error("Failed to load expenditure report");
  }
  const feedRows = (feed.data || []).filter((row: any) =>
    inRange(row.purchase_date || row.created_at, start, end)
  );
  const vetRows = (vet.data || []).filter((row: any) =>
    inRange(row.visit_date, start, end)
  );
  const acaRows = (aca.data || []).filter((row: any) =>
    inRange(row.application_date, start, end)
  );
  const salesRows = (sales.data || []).filter((row: any) =>
    inRange(row.sale_date, start, end)
  );
  const animalMilkRows = (milk.data || []).filter((row: any) =>
    inRange(row.date, start, end)
  );
  const allMilkRows = (allAnimals.data || []).filter((row: any) =>
    inRange(row.date, start, end)
  );
  const milkSaleRows = (milkSales.data || []).filter((row: any) =>
    inRange(row.sale_date, start, end)
  );
  const animalMilk = sum(animalMilkRows, "total_yield");
  const farmMilk = sum(allMilkRows, "total_yield");
  const milkRevenue = farmMilk > 0
    ? round2(
      sum(milkSaleRows, "total_revenue") * (animalMilk / farmMilk),
    )
    : 0;
  const feedTotal = sum(feedRows, "total_cost");
  const vetTotal = sum(vetRows, "cost");
  const acaTotal = sum(acaRows, "total_cost");
  const costTotal = round2(feedTotal + vetTotal + acaTotal);
  const salesTotal = round2(
    sum(salesRows, "total_revenue") + milkRevenue,
  );
  const net = round2(salesTotal - costTotal);
  const kind = animal.data.species === "poultry" ? "Flock" : "Animal";
  const label = animal.data.name || animal.data.tag_id || "";
  const title = `Livestock Expenditure Report - ${kind} ${label}`.trim();
  const costLines = [
    ...feedRows.map((row: any) =>
      `${
        dateOnly(row.purchase_date || row.created_at)
      } | Feed | ${row.feed_type} | ${qty(row.quantity)} ${row.unit || ""} | ${
        row.supplier || "-"
      } | ${money(row.total_cost)}`
    ),
    ...vetRows.map((row: any) =>
      `${dateOnly(row.visit_date)} | Vet | ${
        row.diagnosis || row.treatment || "Vet visit"
      } | ${row.vet_name || "-"} | ${money(row.cost)}`
    ),
    ...acaRows.map((row: any) =>
      `${dateOnly(row.application_date)} | Acaricide | ${row.product_name} | ${
        qty(row.quantity)
      } ${row.unit || ""} | ${money(row.total_cost)}`
    ),
  ].sort((a, b) => b.localeCompare(a)).slice(0, 100);
  const salesLines = salesRows.slice(0, 80).map((row: any) =>
    `${dateOnly(row.sale_date)} | ${cap(row.product_type)} | ${
      qty(row.quantity)
    } ${row.unit || ""} @ ${money(row.unit_price)} | ${
      row.buyer_name || "-"
    } | ${money(row.total_revenue)}`
  );
  if (milkRevenue > 0) {
    salesLines.push(
      `- | Milk | Share of farm milk sales (${qty(animalMilk)} of ${
        qty(farmMilk)
      } L) | ${money(milkRevenue)}`,
    );
  }
  return {
    title,
    recordCount: feedRows.length + vetRows.length + acaRows.length +
      salesRows.length,
    sections: [
      {
        title: "Summary",
        lines: [
          `Feed: ${money(feedTotal)}`,
          `Veterinary: ${money(vetTotal)}`,
          `Acaricide: ${money(acaTotal)}`,
          `Total expenditure: ${money(costTotal)}`,
          `Livestock sales and milk revenue: ${money(salesTotal)}`,
          `${net >= 0 ? "Profit" : "Loss"} for period: ${money(net)}`,
          `Period: ${start || "all"} to ${end || "all"}`,
        ],
      },
      {
        title: "Expenditure",
        lines: costLines.length ? costLines : ["No expenditure recorded."],
      },
      {
        title: "Livestock sales",
        lines: salesLines.length
          ? salesLines
          : ["No sales recorded for this period."],
      },
      {
        title: "Note",
        lines: [
          "Milk revenue is allocated by the animal's share of farm milk production.",
        ],
      },
    ],
  };
}

export async function handleReportsRequest(
  request: Request,
  path: string,
  serviceClient: any,
  profile: any,
): Promise<Response | null> {
  const normalized = path.replace(/\/+$/, "") || "/";
  if (normalized !== "/reports" && !normalized.startsWith("/reports/")) {
    return null;
  }
  if (!profile?.id) return json({ error: "Authentication required." }, 401);

  const method = request.method.toUpperCase();
  const userId = Number(profile.id);
  const route = normalized.slice("/reports".length) || "/";

  if (
    ["/profit-loss", "/expenditure"].includes(route) && method === "POST"
  ) {
    const body = await readJson(request);
    const module = typeof body.module === "string" ? body.module : "";
    const id = typeof body.id === "number" ? body.id : Number(body.id);
    if (!module || !body.id) {
      return json({ error: "Module and ID are required" }, 400);
    }
    if (!MODULES.includes(module)) {
      return json({ error: "Invalid module" }, 400);
    }
    if (!Number.isSafeInteger(id) || id <= 0) {
      return json({ error: "Invalid ID" }, 400);
    }

    let start = "";
    let end = "";
    if (route === "/expenditure") {
      start = typeof body.start_date === "string" ? body.start_date : "";
      end = typeof body.end_date === "string" ? body.end_date : "";
      if (start && !validDate(start)) {
        return json({
          error: "Start date must be in YYYY-MM-DD format",
        }, 400);
      }
      if (end && !validDate(end)) {
        return json({ error: "End date must be in YYYY-MM-DD format" }, 400);
      }
      if (start && end && start > end) {
        return json({ error: "Start date cannot be after end date" }, 400);
      }
    }

    let report: {
      title: string;
      recordCount: number;
      sections: Section[];
    } | null;
    try {
      if (route === "/profit-loss") {
        if (module === "agriculture") {
          report = await getAgriculturePL(serviceClient, userId, id);
        } else if (module === "business") {
          report = await getBusinessPL(serviceClient, userId, id);
        } else {
          report = await getLivestockPL(serviceClient, userId, id);
        }
      } else if (module === "agriculture") {
        report = await getAgricultureExpenditure(
          serviceClient,
          userId,
          id,
          start,
          end,
        );
      } else if (module === "business") {
        report = await getBusinessExpenditure(
          serviceClient,
          userId,
          id,
          start,
          end,
        );
      } else {
        report = await getLivestockExpenditure(
          serviceClient,
          userId,
          id,
          start,
          end,
        );
      }
    } catch (error) {
      console.error("Report calculation failed:", error);
      return json({ error: "Failed to generate report" }, 500);
    }
    if (!report) {
      return json({ error: "Data not found or access denied" }, 404);
    }

    let pdfBytes: Uint8Array;
    try {
      const subtitle = `${module.charAt(0).toUpperCase()}${
        module.slice(1)
      } report`;
      pdfBytes = await renderPdf(
        report.title,
        `${subtitle}${
          start || end ? ` | Period: ${start || "all"} to ${end || "all"}` : ""
        }`,
        report.sections,
      );
    } catch (error) {
      console.error("PDF rendering failed:", error);
      return json({ error: "Failed to generate PDF report" }, 500);
    }

    const reportType = route === "/profit-loss" ? "profit_loss" : "expenditure";
    const fileName = `${reportType}_${module}_${id}_${Date.now()}.pdf`.replace(
      /[^a-zA-Z0-9_.-]/g,
      "_",
    );
    const storagePath = `${userId}/${fileName}`;
    const upload = await serviceClient.storage.from(REPORT_BUCKET).upload(
      storagePath,
      pdfBytes,
      { contentType: "application/pdf", upsert: false },
    );
    if (upload.error) {
      console.error("Report upload failed:", upload.error);
      return json({ error: "Failed to store generated report" }, 500);
    }

    const insert = await serviceClient.from("generated_reports").insert({
      user_id: userId,
      report_type: reportType,
      module,
      file_name: fileName,
      file_path: storagePath,
    }).select("id").single();
    if (insert.error) {
      await serviceClient.storage.from(REPORT_BUCKET).remove([storagePath]);
      return json({ error: "Failed to persist generated report" }, 500);
    }
    return json({
      success: true,
      message: "Report generated successfully",
      id: insert.data.id,
      file_name: fileName,
      report_title: report.title,
      record_count: report.recordCount,
      size_bytes: pdfBytes.byteLength,
    });
  }

  if (route === "/reports" && method === "GET") {
    const { data, error } = await serviceClient.from("generated_reports")
      .select("id,user_id,report_type,module,file_name,created_at")
      .eq("user_id", userId).order("created_at", { ascending: false }).order(
        "id",
        { ascending: false },
      );
    if (error) return json({ error: "Failed to fetch reports" }, 500);
    return json({ reports: data ?? [] });
  }

  if (/^\/download\/\d+$/.test(route) && method === "GET") {
    const id = Number(route.split("/").pop());
    const report = await serviceClient.from("generated_reports").select(
      "id,user_id,file_name,file_path",
    ).eq("id", id).eq("user_id", userId).maybeSingle();
    if (report.error) return json({ error: "Failed to load report" }, 500);
    if (!report.data) return json({ error: "Report not found" }, 404);
    if (
      !report.data.file_path ||
      !report.data.file_path.startsWith(`${userId}/`)
    ) {
      return json({ error: "Report file not found" }, 404);
    }
    const downloaded = await serviceClient.storage.from(REPORT_BUCKET)
      .download(report.data.file_path);
    if (downloaded.error || !downloaded.data) {
      return json({ error: "Report file not found" }, 404);
    }
    const bytes = await downloaded.data.arrayBuffer();
    const safeName = text(report.data.file_name).replace(
      /[\r\n"]/g,
      "_",
    ) || `movyq-report-${id}.pdf`;
    return new Response(bytes, {
      status: 200,
      headers: {
        ...CORS_HEADERS,
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="${safeName}"`,
        "Cache-Control": "private, no-store",
      },
    });
  }

  if (/^\/\d+$/.test(route) && method === "DELETE") {
    const id = Number(route.slice(1));
    const report = await serviceClient.from("generated_reports").select(
      "id,user_id,file_name,file_path",
    ).eq("id", id).eq("user_id", userId).maybeSingle();
    if (report.error) return json({ error: "Failed to load report" }, 500);
    if (!report.data) return json({ error: "Report not found" }, 404);
    if (
      report.data.file_path &&
      report.data.file_path.startsWith(`${userId}/`)
    ) {
      const removed = await serviceClient.storage.from(REPORT_BUCKET).remove([
        report.data.file_path,
      ]);
      if (removed.error) {
        return json({ error: "Failed to delete report file" }, 500);
      }
    }
    const deleted = await serviceClient.from("generated_reports").delete()
      .eq("id", id).eq("user_id", userId);
    if (deleted.error) {
      return json({ error: "Failed to delete report" }, 500);
    }
    return json({ success: true });
  }

  return null;
}
