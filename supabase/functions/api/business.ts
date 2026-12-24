type Json = Record<string, unknown>;

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

const id = (value: string | undefined) => {
  if (!value || !/^\d+$/.test(value)) return null;
  return Number(value);
};

async function body(request: Request): Promise<Json> {
  try {
    return await request.json() as Json;
  } catch {
    return {};
  }
}

function parseSMS(message: string) {
  const patterns: Array<{ type: string; re: RegExp; party?: string }> = [
    {
      type: "sent",
      re:
        /Confirmed\.\s*Ksh\s*([\d,]+(?:\.\d{2})?)\s*sent to\s*([^\d]+?)\s*on\s*(\d{1,2}\/\d{1,2}\/\d{4}\s*\d{1,2}:\d{2}\s*[AP]M)?/i,
    },
    {
      type: "received",
      re:
        /Confirmed\.\s*You have received Ksh\s*([\d,]+(?:\.\d{2})?)\s*from\s*([^\d]+?)\s*on\s*(\d{1,2}\/\d{1,2}\/\d{4}\s*\d{1,2}:\d{2}\s*[AP]M)?/i,
    },
    {
      type: "airtime",
      re:
        /Confirmed\.\s*Ksh\s*([\d,]+(?:\.\d{2})?)\s*airtime\s*(?:purchased|bought)/i,
      party: "Airtime Purchase",
    },
    {
      type: "till",
      re:
        /Confirmed\.\s*Ksh\s*([\d,]+(?:\.\d{2})?)\s*paid to\s*([^\d]+?)\s*till\s*number/i,
    },
    {
      type: "withdraw",
      re:
        /Confirmed\.\s*Ksh\s*([\d,]+(?:\.\d{2})?)\s*withdrawn from\s*([^\d]+?)\s*agent/i,
    },
    {
      type: "deposit",
      re:
        /Confirmed\.\s*Ksh\s*([\d,]+(?:\.\d{2})?)\s*deposited to your account/i,
      party: "Account Deposit",
    },
  ];
  for (const p of patterns) {
    const m = message.trim().match(p.re);
    if (!m) continue;
    const amount = Number(String(m[1]).replace(/,/g, ""));
    if (!Number.isFinite(amount)) return { error: "Failed to extract data" };
    return {
      success: true,
      type: p.type,
      amount,
      counterparty: p.party || (m[2]?.trim() || null),
      transaction_date: new Date().toISOString(),
      raw_message: message.trim(),
    };
  }
  return { error: "Unrecognized M-Pesa message format" };
}

async function getOwnedBusiness(
  serviceClient: any,
  profileId: number,
  businessId: number,
) {
  const { data, error } = await serviceClient
    .from("businesses").select("*").eq("id", businessId).maybeSingle();
  if (error) throw error;
  if (!data) {
    return { status: 404 as const, body: { error: "Business not found" } };
  }
  if (Number(data.user_id) !== profileId) {
    return { status: 403 as const, body: { error: "Access denied" } };
  }
  return { status: 200 as const, data };
}

export async function handleBusinessRequest(
  request: Request,
  path: string,
  serviceClient: any,
  profile: any,
): Promise<Response | null> {
  if (!profile) {
    if (/^\/business(?:\/|$)/.test(path)) {
      return json({ error: "Authentication required." }, 401);
    }
    return null;
  }
  const profileId = Number(profile.id);
  if (!/^\/business(?:\/|$)/.test(path)) return null;
  const parts = path.split("?")[0].split("/").filter(Boolean);
  // parts: business, optional id/resource

  // Transaction routes without a businessId:
  // /business/transactions/:id/category and /business/transactions/:id
  if (parts.length >= 3 && parts[1] === "transactions") {
    const transactionId = id(parts[2]);
    if (!transactionId) return json({ error: "Transaction not found" }, 404);
    const tx = await serviceClient.from("business_transactions").select(
      "*, businesses!inner(user_id)",
    )
      .eq("id", transactionId).maybeSingle();
    if (tx.error) return json({ error: "Failed to load transaction" }, 500);
    if (!tx.data) return json({ error: "Transaction not found" }, 404);
    if (Number(tx.data.businesses.user_id) !== profileId) {
      return json({ error: "Access denied" }, 403);
    }
    if (
      request.method === "PUT" && parts.length === 4 && parts[3] === "category"
    ) {
      const b = await body(request);
      if (!b.category) return json({ error: "Category is required" }, 400);
      const result = await serviceClient.from("business_transactions").update({
        category: b.category,
      }).eq("id", transactionId);
      if (result.error) {
        return json({ error: "Failed to update category" }, 500);
      }
      return json({ success: true, category: b.category });
    }
    if (request.method === "DELETE" && parts.length === 3) {
      const result = await serviceClient.from("business_transactions").delete()
        .eq("id", transactionId);
      if (result.error) {
        return json({ error: "Failed to delete transaction" }, 500);
      }
      return json({ success: true });
    }
  }

  if (parts.length === 1 && request.method === "GET") {
    const { data, error } = await serviceClient
      .from("businesses").select("*").eq("user_id", profileId).order("name");
    if (error) return json({ error: "Failed to fetch businesses" }, 500);
    const businesses = [];
    for (const business of data || []) {
      const count = await serviceClient.from("business_transactions")
        .select("id", { count: "exact", head: true }).eq(
          "business_id",
          business.id,
        );
      businesses.push({ ...business, transaction_count: count.count || 0 });
    }
    return json({ businesses });
  }

  if (parts.length === 1 && request.method === "POST") {
    const b = await body(request);
    if (!b.name || !String(b.name).trim()) {
      return json({ error: "Business name is required" }, 400);
    }
    const insert = await serviceClient.from("businesses").insert({
      user_id: profileId,
      name: String(b.name).trim(),
      description: b.description ?? null,
      type: b.type ?? null,
      registration_number: b.registration_number ?? null,
      location: b.location ?? null,
    }).select("*").single();
    if (insert.error) return json({ error: "Failed to create business" }, 500);
    await serviceClient.from("branches").insert({
      business_id: insert.data.id,
      name: "Main Branch",
      location: b.location || null,
      is_main: 1,
    });
    return json({ success: true, business: insert.data }, 201);
  }

  if (parts.length === 2 && ["GET", "PUT", "DELETE"].includes(request.method)) {
    const businessId = id(parts[1]);
    if (!businessId) return json({ error: "Business not found" }, 404);
    const owned = await getOwnedBusiness(serviceClient, profileId, businessId);
    if (owned.status !== 200) return json(owned.body, owned.status);
    if (request.method === "PUT") {
      const b = await body(request);
      const updates: Json = {};
      for (
        const key of [
          "name",
          "description",
          "type",
          "registration_number",
          "location",
          "is_active",
        ]
      ) {
        if (b[key] !== undefined) updates[key] = b[key];
      }
      updates.updated_at = new Date().toISOString();
      const result = await serviceClient.from("businesses").update(updates).eq(
        "id",
        businessId,
      )
        .eq("user_id", profileId).select("*").single();
      if (result.error) {
        return json({ error: "Failed to update business" }, 500);
      }
      return json({ success: true, business: result.data });
    }
    if (request.method === "DELETE") {
      const result = await serviceClient.from("businesses").delete().eq(
        "id",
        businessId,
      ).eq("user_id", profileId);
      if (result.error) {
        return json({ error: "Failed to delete business" }, 500);
      }
      return json({ success: true });
    }
  }

  if (parts.length >= 3 && parts[2] === "transactions") {
    const businessId = id(parts[1]);
    if (!businessId) return json({ error: "Business not found" }, 404);
    const owned = await getOwnedBusiness(serviceClient, profileId, businessId);
    if (owned.status !== 200) return json(owned.body, owned.status);

    if (parts.length === 3 && request.method === "GET") {
      const u = new URL(request.url);
      let q = serviceClient.from("business_transactions").select("*").eq(
        "business_id",
        businessId,
      );
      const start = u.searchParams.get("startDate");
      const end = u.searchParams.get("endDate");
      const category = u.searchParams.get("category");
      const type = u.searchParams.get("type");
      if (start) q = q.gte("transaction_date", start);
      if (end) q = q.lte("transaction_date", end);
      if (category) q = q.eq("category", category);
      if (type) q = q.eq("type", type);
      const { data, error } = await q.order("transaction_date", {
        ascending: false,
      });
      if (error) {
        return json({ error: "Failed to fetch business transactions" }, 500);
      }
      return json({ transactions: data || [] });
    }
    if (
      parts.length === 4 && parts[3] === "parse" && request.method === "POST"
    ) {
      const b = await body(request);
      if (!b.message || typeof b.message !== "string") {
        return json({ error: "SMS message is required" }, 400);
      }
      const result = parseSMS(b.message);
      if (!result.success) return json({ error: result.error }, 400);
      const insert = await serviceClient.from("business_transactions").insert({
        business_id: businessId,
        type: result.type,
        amount: result.amount,
        counterparty: result.counterparty,
        category: "Uncategorized",
        raw_message: result.raw_message,
        transaction_date: result.transaction_date,
      }).select("*").single();
      if (insert.error) {
        return json({ error: "Failed to parse SMS for business" }, 500);
      }
      return json({ success: true, transaction: insert.data }, 201);
    }
    if (parts.length === 3 && request.method === "POST") {
      const b = await body(request);
      if (!b.type || b.amount === undefined || b.amount === null) {
        return json({ error: "Type and amount are required" }, 400);
      }
      const amount = Number(b.amount);
      if (!Number.isFinite(amount) || amount <= 0) {
        return json({ error: "Enter an amount greater than zero" }, 400);
      }
      const insert = await serviceClient.from("business_transactions").insert({
        business_id: businessId,
        type: b.type,
        amount,
        counterparty: b.counterparty ?? null,
        category: b.category ?? "Uncategorized",
        description: b.description ?? null,
        transaction_date: b.transaction_date ?? new Date().toISOString(),
      }).select("*").single();
      if (insert.error) {
        return json({ error: "Failed to add transaction" }, 500);
      }
      return json({ success: true, transaction: insert.data }, 201);
    }
  }

  if (
    parts.length === 3 && parts[2] === "profit-loss" && request.method === "GET"
  ) {
    const businessId = id(parts[1]);
    if (!businessId) return json({ error: "Business not found" }, 404);
    const owned = await getOwnedBusiness(serviceClient, profileId, businessId);
    if (owned.status !== 200) return json(owned.body, owned.status);
    const u = new URL(request.url);
    const period = u.searchParams.get("period") || "month";
    const now = new Date();
    const start = new Date(now);
    if (period === "week") start.setDate(now.getDate() - 7);
    else if (period === "quarter") start.setMonth(now.getMonth() - 3);
    else if (period === "year") start.setFullYear(now.getFullYear() - 1);
    else start.setMonth(now.getMonth() - 1);
    const result = await serviceClient.from("business_transactions").select(
      "type,amount,category",
    )
      .eq("business_id", businessId).gte(
        "transaction_date",
        start.toISOString(),
      );
    if (result.error) {
      return json({ error: "Failed to calculate profit and loss" }, 500);
    }
    const incomeTypes = new Set(["income", "received", "deposit"]);
    const expenseTypes = new Set([
      "expense",
      "sent",
      "airtime",
      "till",
      "withdraw",
    ]);
    let totalIncome = 0, totalExpenses = 0;
    const categories: Record<
      string,
      { category: string; income: number; expenses: number }
    > = {};
    for (const tx of result.data || []) {
      const amount = Number(tx.amount) || 0;
      if (incomeTypes.has(tx.type)) totalIncome += amount;
      if (expenseTypes.has(tx.type)) totalExpenses += amount;
      const name = String(tx.category || "Uncategorized");
      categories[name] ||= { category: name, income: 0, expenses: 0 };
      if (incomeTypes.has(tx.type)) categories[name].income += amount;
      if (expenseTypes.has(tx.type)) categories[name].expenses += amount;
    }
    const net = totalIncome - totalExpenses;
    return json({
      period,
      start_date: start.toISOString(),
      end_date: now.toISOString(),
      business: { id: owned.data.id, name: owned.data.name },
      profit_loss: {
        total_income: totalIncome,
        total_expenses: totalExpenses,
        net_profit: net,
        profit_margin: totalIncome > 0 ? net / totalIncome * 100 : 0,
        total_transactions: (result.data || []).length,
        income_count: (result.data || []).filter((tx: any) =>
          incomeTypes.has(tx.type)
        ).length,
        expense_count: (result.data || []).filter((tx: any) =>
          expenseTypes.has(tx.type)
        ).length,
      },
      categories: Object.values(categories).sort((a, b) =>
        (b.income + b.expenses) - (a.income + a.expenses)
      ),
    });
  }

  return null;
}
